import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { isUuid, likePattern, matchesLabel, parseSearchAmounts, parseSearchDays } from './searchTerm'

/**
 * The search box of a CPQ list looks at every column the list shows (Walix
 * iteration 5, item 2): text, the customer name, statuses in words, dates and
 * amounts. A list describes its columns once and gets the `$or` of its where.
 */

/** A text can match many related records; the newest ones win. */
export const SEARCH_ID_LIMIT = 1000

const LABEL_LOCALES = ['en', 'pl', 'de', 'es'] as const

type Where = Record<string, unknown>
type Scope = { organizationId: string; tenantId: string }

/** `[stored value, i18n key, English label]` */
export type SearchLabel = readonly [string, string, string]

export type SearchColumns = {
  text?: readonly string[]
  /** Currency code column, matched when the term is a whole code. */
  currency?: string
  /** Uuid columns, matched when the term is a whole id. */
  ids?: readonly string[]
  /** Numeric columns, matched by value. */
  amounts?: readonly string[]
  /** `pricingSummary` keys (jsonb), matched by value. */
  summaryAmounts?: readonly string[]
  /** `date` columns. */
  days?: readonly string[]
  /** `timestamptz` columns, matched by UTC day. */
  instants?: readonly string[]
  /** Columns shown as a translated word, matched in every UI language. */
  labels?: ReadonlyArray<{ field: string; options: readonly SearchLabel[] }>
}

/** The labels of an enum column whose i18n keys are `<prefix>.<value>`. */
export function enumLabels(prefix: string, values: readonly string[]): SearchLabel[] {
  return values.map((value) => [value, `${prefix}.${value}`, value.replace(/_/g, ' ')] as const)
}

/** The part of the platform query engine the customer lookup needs. */
type QueryEngine = { query: (entity: string, options: Record<string, unknown>) => Promise<{ items: unknown[] }> }

/**
 * Ids of customers (people and companies) whose name contains the term. The
 * name is encrypted at rest, so only the query engine's token index can match
 * it. A failed lookup is logged and leaves the other columns searchable.
 */
export async function findCustomerIdsByName(
  container: { resolve: (name: string) => unknown },
  search: string | null | undefined,
  scope: Scope,
): Promise<string[]> {
  const term = search?.trim()
  if (!term) return []
  // The engine drops a name filter it cannot tokenize ("03", "$5") and would answer every customer.
  if (tokenizeText(term).hashes.length === 0) return []
  try {
    const engine = container.resolve('queryEngine') as QueryEngine
    const result = await engine.query('customers:customer_entity', {
      fields: ['id'],
      filters: { display_name: { $ilike: likePattern(term) } },
      tenantId: scope.tenantId,
      organizationIds: [scope.organizationId],
      page: { page: 1, pageSize: SEARCH_ID_LIMIT },
    })
    return (result.items as Array<{ id?: unknown }>).map((row) => row.id).filter((id): id is string => typeof id === 'string')
  } catch (err) {
    console.warn('[cpq] could not search customers by name', { err })
    return []
  }
}

/** The alternatives of a search, for `where.$or`; empty = the term fits no column, so no row matches. */
export async function searchAlternatives(term: string, columns: SearchColumns, today: Date = new Date()): Promise<Where[]> {
  const out: Where[] = (columns.text ?? []).map((field) => ({ [field]: { $ilike: likePattern(term) } }))
  if (columns.currency && /^[a-z]{3}$/i.test(term)) out.push({ [columns.currency]: term.toUpperCase() })
  if (isUuid(term)) out.push(...(columns.ids ?? []).map((field) => ({ [field]: term })))

  for (const amount of parseSearchAmounts(term)) {
    out.push(...(columns.amounts ?? []).map((field) => ({ [field]: amount })))
    out.push(...(columns.summaryAmounts ?? []).map((key) => ({ pricingSummary: { [key]: amount } })))
  }
  for (const { from, to } of parseSearchDays(term, today)) {
    out.push(...(columns.days ?? []).map((field) => ({ [field]: { $gte: from, $lt: to } })))
    const window = { $gte: new Date(`${from}T00:00:00Z`), $lt: new Date(`${to}T00:00:00Z`) }
    out.push(...(columns.instants ?? []).map((field) => ({ [field]: window })))
  }
  if (columns.labels?.length) {
    const dictionaries = await Promise.all(
      LABEL_LOCALES.map((locale) => loadDictionary(locale).catch(() => ({}) as Record<string, string>)),
    )
    for (const { field, options } of columns.labels) {
      const values = options
        .filter(([, key, english]) =>
          [english, ...dictionaries.map((dictionary) => dictionary[key])].some((label) => label && matchesLabel(term, label)),
        )
        .map(([value]) => value)
      if (values.length > 0) out.push({ [field]: { $in: values } })
    }
  }
  return out
}

/** `{ $or }` of the alternatives, or a condition no row meets. */
export function anyOf(alternatives: Where[]): Where {
  return alternatives.length > 0 ? { $or: alternatives } : { $and: [{ id: { $in: [] } }] }
}
