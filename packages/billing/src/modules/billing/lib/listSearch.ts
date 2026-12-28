import type { EntityManager } from '@mikro-orm/postgresql'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import {
  ACCENTED,
  PLAIN,
  cleanSearchTerm,
  isUuid,
  likePattern,
  matchesLabel,
  parseSearchAmounts,
  parseSearchDays,
  parseSearchMoney,
  searchWords,
} from './searchTerm'

/**
 * The search box of a billing list looks at every column the list shows
 * (Walix iteration 5, item 2): text, the account name, dates, amounts and the
 * translated words of statuses and types.
 *
 * A list describes its columns once (`SearchColumns`); the search becomes a
 * set of conditions joined with OR, rendered either as query-engine filters
 * (`searchFilter`, CRUD lists) or as SQL (`searchSql`, hand-written lists).
 *
 * Labels are matched in every UI language, not only the caller's: the CRUD
 * list cache does not know the language, so a language-dependent result
 * would be served to other users.
 *
 * Plain counters ("3 drafts") are not searched: a digit would match most rows.
 */

/** A uuid no row has: narrows a filter to nothing. */
export const NO_MATCH_ID = '00000000-0000-4000-8000-000000000000'

/** A name can match many accounts; the newest ones win. */
export const SEARCH_ID_LIMIT = 1000

const LABEL_LOCALES = ['en', 'pl', 'de', 'es'] as const

type Scalar = string | number | boolean

export type SearchCondition =
  /** Every word of the value is in the text. Only for hand-written SQL lists: a query-engine list resolves text to `in` first. */
  | { field: string; op: 'words'; value: string }
  | { field: string; op: 'in'; value: readonly Scalar[] }
  | { field: string; op: 'gt' | 'gte' | 'lt' | 'lte'; value: string | number }
  | { field: string; op: 'exists'; value: boolean }
  | { all: readonly SearchCondition[] }

/** `[stored value, i18n key, English label]` */
export type SearchLabel<V extends Scalar = Scalar> = readonly [V, string, string]

export type SearchColumns = {
  /**
   * The table of a query-engine list. The engine matches text through its token
   * index, which misses rows written without indexing and drops terms too short
   * to tokenize ("03"). With a table, text is matched in SQL and the engine
   * filters by the stored values found. Hand-written SQL lists leave it out.
   */
  table?: string
  /** Text columns: a row matches when the text holds every word of the term. */
  text?: readonly string[]
  /** Uuid columns, matched when the term is a whole id. */
  ids?: readonly string[]
  /** The billing account id column: matches accounts by name, unless the list is narrowed to one account. */
  account?: string
  /** Money columns: found by the amount as the list shows it, rounded and without the sign. */
  amounts?: readonly string[]
  /** Numeric columns shown with all their decimals, matched by value. */
  numbers?: readonly string[]
  /** `date` columns. */
  days?: readonly string[]
  /** `timestamptz` columns, matched by UTC day. */
  instants?: readonly string[]
  /** A period shown in one cell: found by any day in it. */
  periods?: ReadonlyArray<{ start: string; end: string }>
  /** Columns shown as a translated word. `when` = the cell is empty otherwise. */
  labels?: ReadonlyArray<{ field: string; options: readonly SearchLabel[]; when?: SearchCondition }>
}

export type SearchScope = { em: EntityManager; tenantId: string | null; organizationIds: readonly string[]; billAccountId?: string }

/**
 * Scope of a CRUD list: the organizations the caller sees; none = no account
 * matches (fail closed). `billAccountId` = the list's own account filter.
 */
export function crudSearchScope(ctx: {
  container: { resolve: <T>(name: string) => T }
  auth?: { tenantId?: string | null } | null
  organizationIds?: string[] | null
  selectedOrganizationId?: string | null
}, billAccountId?: unknown): SearchScope {
  return {
    em: ctx.container.resolve<EntityManager>('em'),
    tenantId: ctx.auth?.tenantId ?? null,
    organizationIds: ctx.organizationIds ?? (ctx.selectedOrganizationId ? [ctx.selectedOrganizationId] : []),
    billAccountId: typeof billAccountId === 'string' && billAccountId ? billAccountId : undefined,
  }
}

/**
 * Every word of the term is somewhere in the column, in any order and without
 * regard to accents or case ("perez carlos" finds "Carlos Pérez"), as the
 * platform's token search does.
 */
function wordsSql(column: string, term: string): { sql: string; params: string[] } {
  const words = searchWords(term)
  if (words.length === 0) return { sql: 'false', params: [] }
  return {
    sql: words.map(() => `lower(translate(${column}, '${ACCENTED}', '${PLAIN}')) LIKE ?`).join(' AND '),
    params: words.map(likePattern),
  }
}

/** Accounts whose name contains the term, deleted ones included: their rows still show the name. */
async function accountIdsByName(term: string, scope: SearchScope): Promise<string[]> {
  if (!scope.tenantId || scope.organizationIds.length === 0) return []
  const match = wordsSql('a.name', term)
  const rows = (await scope.em.execute(
    `SELECT a.id FROM billing_accounts a
      WHERE a.tenant_id = ? AND a.organization_id = ANY(?::uuid[]) AND ${match.sql}
      ORDER BY a.created_at DESC LIMIT ${SEARCH_ID_LIMIT}`,
    [scope.tenantId, `{${scope.organizationIds.join(',')}}`, ...match.params],
  )) as unknown as Array<{ id: string }>
  return (rows ?? []).map((row) => String(row.id))
}

/** Distinct texts one term can match in a column. Far above a real list, below the bind limit of one statement. */
const TEXT_VALUE_LIMIT = 10_000

/**
 * The stored texts of a column that contain the term. Never returned to the
 * caller: they only narrow a list that applies its own organization scope, so
 * a caller without an organization list (all organizations) reads the tenant.
 */
async function storedTexts(
  { table, account }: SearchColumns,
  field: string,
  term: string,
  scope: SearchScope,
): Promise<string[]> {
  if (!scope.tenantId) return []
  const where = ['t.tenant_id = ?']
  const params: unknown[] = [scope.tenantId]
  if (scope.organizationIds.length > 0) {
    where.push('t.organization_id = ANY(?::uuid[])')
    params.push(`{${scope.organizationIds.join(',')}}`)
  }
  // A list narrowed to one account reads only its texts, so the limit is out of reach there.
  if (account && scope.billAccountId) {
    where.push(`t.${account} = ?`)
    params.push(scope.billAccountId)
  }
  const match = wordsSql(`t.${field}`, term)
  const rows = (await scope.em.execute(
    `SELECT DISTINCT t.${field} AS value FROM ${table} t
      WHERE ${where.join(' AND ')} AND ${match.sql}
      ORDER BY 1 LIMIT ${TEXT_VALUE_LIMIT}`,
    [...params, ...match.params],
  )) as unknown as Array<{ value: string }>
  return (rows ?? []).map((row) => row.value)
}

async function textConditions(term: string, columns: SearchColumns, scope: SearchScope): Promise<SearchCondition[]> {
  const { text = [] } = columns
  if (!columns.table) return text.map((field) => ({ field, op: 'words', value: term }))
  const values = await Promise.all(text.map((field) => storedTexts(columns, field, term, scope)))
  return text.flatMap((field, index): SearchCondition[] =>
    values[index].length > 0 ? [{ field, op: 'in', value: values[index] }] : [],
  )
}

/** Stored values whose label, in any UI language, starts with the term (or has a word that does). A placeholder like `{units}` is no word of a label, unless the term holds one. */
export async function matchingValues<V extends Scalar>(term: string, options: ReadonlyArray<SearchLabel<V>>): Promise<V[]> {
  const dictionaries = await Promise.all(
    LABEL_LOCALES.map((locale) => loadDictionary(locale).catch(() => ({}) as Record<string, string>)),
  )
  const shown = (label: string) => (term.includes('{') ? label : label.replace(/\{\w+\}/g, ' '))
  return options
    .filter(([, key, english]) =>
      [english, ...dictionaries.map((dictionary) => dictionary[key])].some((label) => label && matchesLabel(term, shown(label))),
    )
    .map(([value]) => value)
}

function instant(day: string): string {
  return `${day}T00:00:00.000Z`
}

export function dayBefore(day: string): string {
  const date = new Date(instant(day))
  date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}

/** The conditions of a search, any of which selects a row. Null = nothing was searched. */
export async function buildListSearch(
  search: unknown,
  columns: SearchColumns,
  scope: SearchScope,
  today: Date = new Date(),
): Promise<SearchCondition[] | null> {
  const term = cleanSearchTerm(search)
  if (!term) return null
  const out = await textConditions(term, columns, scope)

  if (isUuid(term)) {
    for (const field of columns.ids ?? []) out.push({ field, op: 'in', value: [term] })
  }
  // Rows of one account all carry its name: matching it would undo the search.
  if (columns.account && !scope.billAccountId) {
    const accountIds = await accountIdsByName(term, scope)
    if (accountIds.length > 0) out.push({ field: columns.account, op: 'in', value: accountIds })
  }

  const numbers = parseSearchAmounts(term)
  if (numbers.length > 0) {
    for (const field of columns.numbers ?? []) out.push({ field, op: 'in', value: numbers })
  }
  for (const { min, max } of parseSearchMoney(term)) {
    for (const field of columns.amounts ?? []) {
      out.push({ all: [{ field, op: 'gte', value: min }, { field, op: 'lt', value: max }] })
      out.push({ all: [{ field, op: 'gt', value: -max }, { field, op: 'lte', value: -min }] })
    }
  }

  for (const { from, to } of parseSearchDays(term, today)) {
    for (const field of columns.days ?? []) {
      out.push({ all: [{ field, op: 'gte', value: from }, { field, op: 'lt', value: to }] })
    }
    for (const field of columns.instants ?? []) {
      out.push({ all: [{ field, op: 'gte', value: instant(from) }, { field, op: 'lt', value: instant(to) }] })
    }
    for (const { start, end } of columns.periods ?? []) {
      // The end is shown as the last day or the day after it (`servicePeriodEndDisplay`): both find the period.
      out.push({ all: [{ field: start, op: 'lt', value: to }, { field: end, op: 'gte', value: dayBefore(from) }] })
    }
  }

  for (const { field, options, when } of columns.labels ?? []) {
    const values = await matchingValues(term, options)
    if (values.length === 0) continue
    const match: SearchCondition = { field, op: 'in', value: values }
    out.push(when ? { all: [when, match] } : match)
  }
  return out
}

function toFilter(condition: SearchCondition): Record<string, unknown> {
  if ('all' in condition) return { $and: condition.all.map(toFilter) }
  if (condition.op === 'words') throw new Error(`[billing] ${condition.field}: a query-engine list needs \`table\` to search text`)
  return { [condition.field]: { [`$${condition.op}`]: condition.value } }
}

/**
 * One OR branch. The engine lifts a clause shared by every branch and drops the
 * branch this empties, so a value list equal to one of the list's own filters
 * (`hasOverdue` and the search both giving `id in [A]`) would lose its rows.
 * Repeating a value keeps the two clauses apart.
 */
function toBranch(condition: SearchCondition): Record<string, unknown> {
  if ('all' in condition || condition.op !== 'in') return toFilter(condition)
  return toFilter({ ...condition, value: [...condition.value, condition.value[0]] })
}

/** Query-engine filters of a search, to spread into the list's filters. No condition = no row. */
export function searchFilter(conditions: readonly SearchCondition[] | null): Record<string, unknown> {
  if (conditions === null) return {}
  if (conditions.length === 0) return { $and: [{ id: { $eq: NO_MATCH_ID } }] }
  return { $or: conditions.map(toBranch) }
}

const SQL_OPS = { gt: '>', gte: '>=', lt: '<', lte: '<=' } as const

/** The same conditions as SQL. Fields come from the list's own `SearchColumns`, never from the request. */
export function searchSql(conditions: readonly SearchCondition[]): { sql: string; params: unknown[] } {
  const params: unknown[] = []
  const render = (condition: SearchCondition): string => {
    if ('all' in condition) return `(${condition.all.map(render).join(' AND ')})`
    if (condition.op === 'in') {
      params.push(...condition.value)
      return `${condition.field} IN (${condition.value.map(() => '?').join(', ')})`
    }
    if (condition.op === 'exists') return `${condition.field} IS ${condition.value ? 'NOT NULL' : 'NULL'}`
    if (condition.op === 'words') {
      const match = wordsSql(condition.field, condition.value)
      params.push(...match.params)
      return `(${match.sql})`
    }
    params.push(condition.value)
    return `${condition.field} ${SQL_OPS[condition.op]} ?`
  }
  if (conditions.length === 0) return { sql: 'false', params }
  return { sql: `(${conditions.map(render).join(' OR ')})`, params }
}
