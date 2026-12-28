import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryJoinEdge } from '@open-mercato/shared/lib/query/types'
import type { BillingAccountListQuery } from '../data/validators'
import { fetchOverdueAccountIds } from './accountFinancials'
import { buildAccountSearch } from './accountSearch'
import type { CustomerQueryEngine } from './customerSearch'
import { NO_MATCH_ID, searchFilter } from './listSearch'
import { isoDay, overdueSql } from './overdue'

/**
 * Accounts that need attention (spec 2026-12-15, B1): the filters and the
 * per-page row fields of `GET /api/billing/accounts`.
 *
 * Filters:
 *   - `fundingState`  funding state in (...): a correlated EXISTS on
 *     `billing_account_funding` through the list's `joins` (no id list, so
 *     a common state such as `funded` scales to any number of accounts);
 *   - `hasShortfall`  an open reservation with `requirement > reserved`;
 *   - `suspended`     a live item with a `suspended` status period covering today;
 *   - `needsAttention` shortfall OR funding grace / lapsed OR suspended OR overdue.
 * The last three resolve to an id list (one indexed query each, tenant and
 * organization scoped, parameterized) intersected with each other and `?id=`.
 *
 * Row fields (`fetchAccountFunding`, one query per page): `funding_state`,
 * `grace_until`, `unfunded_from`, `shortfall` (null without an open
 * reservation) and `suspended_items`. Read from the funding and reservation
 * tables, never stored on the account row (A6).
 */

export { NO_MATCH_ID }

/** Join alias of `billing_account_funding` for the `fundingState` filter. */
export const FUNDING_JOIN_ALIAS = 'funding'

export const ACCOUNT_LIST_JOINS: QueryJoinEdge[] = [
  {
    alias: FUNDING_JOIN_ALIAS,
    table: 'billing_account_funding',
    from: { field: 'id' },
    to: { field: 'bill_account_id' },
    type: 'left',
  },
]

export type IssueScope = { tenantId: string; organizationIds: readonly string[] }

type SqlPart = { sql: string; params: (scope: IssueScope, today: string) => unknown[] }

function uuidArray(ids: readonly string[]): string {
  return `{${ids.join(',')}}`
}

/** Open reservation that holds less than the period needs. */
const SHORTFALL_PART: SqlPart = {
  sql: `SELECT r.bill_account_id
  FROM billing_account_reservations r
  WHERE r.tenant_id = ? AND r.organization_id = ANY(?::uuid[])
    AND r.status = 'open' AND r.requirement > r.reserved`,
  params: (scope) => [scope.tenantId, uuidArray(scope.organizationIds)],
}

/** Funding grace or lapsed. */
const FUNDING_ISSUE_PART: SqlPart = {
  sql: `SELECT f.bill_account_id
  FROM billing_account_funding f
  WHERE f.tenant_id = ? AND f.organization_id = ANY(?::uuid[])
    AND f.state IN ('grace', 'lapsed')`,
  params: (scope) => [scope.tenantId, uuidArray(scope.organizationIds)],
}

/**
 * A live item (not deleted, active, not ended before today) with a
 * non-deleted `suspended` period covering today.
 */
const SUSPENDED_PART: SqlPart = {
  sql: `SELECT i.bill_account_id
  FROM billing_item_status_periods p
  JOIN billing_items i ON i.id = p.billing_item_id AND i.tenant_id = p.tenant_id
  WHERE p.tenant_id = ? AND p.organization_id = ANY(?::uuid[])
    AND p.status = 'suspended' AND p.deleted_at IS NULL
    AND p.from_date <= ?::date AND (p.to_date IS NULL OR p.to_date >= ?::date)
    AND i.deleted_at IS NULL AND i.is_active = true
    AND (i.bill_end_date IS NULL OR i.bill_end_date >= ?::date)`,
  params: (scope, today) => [scope.tenantId, uuidArray(scope.organizationIds), today, today, today],
}

/** Overdue receivable (same rule as `hasOverdue`, `overdueSql`). */
const OVERDUE_PART: SqlPart = {
  sql: `SELECT i.bill_account_id
  FROM billing_invoices i
  WHERE i.tenant_id = ? AND i.organization_id = ANY(?::uuid[])
    AND i.deleted_at IS NULL AND i.test_run = false
    AND ${overdueSql('i')}`,
  params: (scope, today) => [scope.tenantId, uuidArray(scope.organizationIds), today],
}

function distinctIds(part: SqlPart): string {
  return `SELECT DISTINCT q.bill_account_id FROM (${part.sql}) q`
}

export const SHORTFALL_ACCOUNT_IDS_SQL = distinctIds(SHORTFALL_PART)
export const SUSPENDED_ACCOUNT_IDS_SQL = distinctIds(SUSPENDED_PART)

const NEEDS_ATTENTION_PARTS = [SHORTFALL_PART, FUNDING_ISSUE_PART, SUSPENDED_PART, OVERDUE_PART] as const

/** UNION removes duplicates: an account with several issues comes back once. */
export const NEEDS_ATTENTION_ACCOUNT_IDS_SQL = NEEDS_ATTENTION_PARTS.map((part) => part.sql).join('\nUNION\n')

async function runIdQuery(
  em: EntityManager,
  sql: string,
  params: unknown[],
): Promise<string[]> {
  const rows = (await em.execute(sql, params)) as unknown as Array<{ bill_account_id: string }>
  return (rows ?? []).map((row) => String(row.bill_account_id))
}

/** Ids of accounts with an open reservation short of its requirement (`hasShortfall`). */
export async function fetchShortfallAccountIds(em: EntityManager, scope: IssueScope): Promise<string[]> {
  if (scope.organizationIds.length === 0) return []
  return runIdQuery(em, SHORTFALL_ACCOUNT_IDS_SQL, SHORTFALL_PART.params(scope, ''))
}

/** Ids of accounts with a live item suspended today (`suspended`). */
export async function fetchSuspendedAccountIds(em: EntityManager, scope: IssueScope, today: Date = new Date()): Promise<string[]> {
  if (scope.organizationIds.length === 0) return []
  return runIdQuery(em, SUSPENDED_ACCOUNT_IDS_SQL, SUSPENDED_PART.params(scope, isoDay(today)))
}

/** Ids of accounts with a shortfall, funding grace / lapsed, a suspended item or an overdue receivable (`needsAttention`). */
export async function fetchNeedsAttentionAccountIds(
  em: EntityManager,
  scope: IssueScope,
  today: Date = new Date(),
): Promise<string[]> {
  if (scope.organizationIds.length === 0) return []
  const day = isoDay(today)
  const params = NEEDS_ATTENTION_PARTS.flatMap((part) => part.params(scope, day))
  return runIdQuery(em, NEEDS_ATTENTION_ACCOUNT_IDS_SQL, params)
}

/** The same rule narrowed to the given accounts, so one customer never reads the whole organization. */
export const NEEDS_ATTENTION_AMONG_SQL = `SELECT q.bill_account_id FROM (${NEEDS_ATTENTION_ACCOUNT_IDS_SQL}) q
  WHERE q.bill_account_id = ANY(?::uuid[])`

/** Which of `accountIds` need attention (same rule as `fetchNeedsAttentionAccountIds`). */
export async function fetchNeedsAttentionAmong(
  em: EntityManager,
  scope: IssueScope,
  accountIds: readonly string[],
  today: Date = new Date(),
): Promise<string[]> {
  if (scope.organizationIds.length === 0 || accountIds.length === 0) return []
  const day = isoDay(today)
  const params = NEEDS_ATTENTION_PARTS.flatMap((part) => part.params(scope, day))
  return runIdQuery(em, NEEDS_ATTENTION_AMONG_SQL, [...params, uuidArray(accountIds)])
}

/**
 * Intersection of id lists, in the order of the first list. `null` entries
 * (a filter that is not set) are ignored; `null` back when none is set.
 */
export function intersectIds(lists: ReadonlyArray<readonly string[] | null | undefined>): string[] | null {
  const set = lists.filter((list): list is readonly string[] => Array.isArray(list))
  if (set.length === 0) return null
  const [first, ...rest] = set
  const others = rest.map((list) => new Set(list))
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of first) {
    if (seen.has(id)) continue
    if (others.every((other) => other.has(id))) {
      out.push(id)
      seen.add(id)
    }
  }
  return out
}

export type AccountListFilterContext = {
  em: EntityManager | null
  tenantId: string | null
  /** Organizations visible to the caller; empty = none (fail closed). */
  organizationIds: readonly string[]
  /** Finds customers by name for `search`; null = the customer column is not searched. */
  queryEngine?: CustomerQueryEngine | null
  today?: Date
}

type IdFetchers = {
  overdue: typeof fetchOverdueAccountIds
  shortfall: typeof fetchShortfallAccountIds
  suspended: typeof fetchSuspendedAccountIds
  needsAttention: typeof fetchNeedsAttentionAccountIds
}

const DEFAULT_FETCHERS: IdFetchers = {
  overdue: fetchOverdueAccountIds,
  shortfall: fetchShortfallAccountIds,
  suspended: fetchSuspendedAccountIds,
  needsAttention: fetchNeedsAttentionAccountIds,
}

/**
 * The `buildFilters` of `GET /api/billing/accounts`. Every id-list filter
 * (overdue, shortfall, suspended, needs attention) and `?id=` are
 * intersected into one `id $in`; an empty result narrows to no row. Without
 * a tenant or organization scope an id-list filter matches nothing.
 */
export async function buildAccountListFilters(
  query: Partial<BillingAccountListQuery>,
  ctx: AccountListFilterContext,
  fetchers: IdFetchers = DEFAULT_FETCHERS,
): Promise<Record<string, unknown>> {
  const filters: Record<string, unknown> = {}
  const today = ctx.today ?? new Date()
  const scope: IssueScope | null =
    ctx.em && ctx.tenantId && ctx.organizationIds.length > 0
      ? { tenantId: ctx.tenantId, organizationIds: ctx.organizationIds }
      : null
  const em = ctx.em as EntityManager

  const lists: Array<string[] | null> = []
  const wanted = [
    query.hasOverdue === true ? () => fetchers.overdue(em, scope!, today) : null,
    query.hasShortfall === true ? () => fetchers.shortfall(em, scope!) : null,
    query.suspended === true ? () => fetchers.suspended(em, scope!, today) : null,
    query.needsAttention === true ? () => fetchers.needsAttention(em, scope!, today) : null,
  ].filter((fetch): fetch is () => Promise<string[]> => fetch !== null)
  for (const fetch of wanted) {
    lists.push(scope ? await fetch() : [])
  }

  const hasIdQuery = typeof query.id === 'string' && query.id.length > 0
  if (lists.length > 0) {
    if (hasIdQuery) lists.push([query.id as string])
    const ids = intersectIds(lists) ?? []
    filters.id = { $in: ids.length > 0 ? ids : [NO_MATCH_ID] }
  } else if (hasIdQuery) {
    // `?id=<uuid>` narrows the list to one row: the detail page reads a
    // single account through this filter.
    filters.id = { $eq: query.id }
  }

  if (query.fundingState && query.fundingState.length > 0) {
    filters[`${FUNDING_JOIN_ALIAS}.state`] = { $in: [...query.fundingState] }
  }
  if (typeof query.customerId === 'string' && query.customerId) {
    filters.customer_id = { $eq: query.customerId }
  }
  if (typeof query.customerKind === 'string' && query.customerKind) {
    filters.customer_kind = { $eq: query.customerKind }
  }
  if (typeof query.currencyCode === 'string' && query.currencyCode) {
    filters.currency_code = { $eq: query.currencyCode.toUpperCase() }
  }
  if (typeof query.billCycle === 'string' && query.billCycle) {
    filters.bill_cycle = { $eq: query.billCycle }
  }
  if (typeof query.billingMode === 'string' && query.billingMode) {
    filters.billing_mode = { $eq: query.billingMode }
  }
  if (typeof query.isActive === 'boolean') {
    filters.is_active = { $eq: query.isActive }
  }
  const search = await buildAccountSearch(
    query.search,
    { em, tenantId: ctx.tenantId, organizationIds: ctx.organizationIds },
    ctx.queryEngine ?? null,
    today,
  )
  return { ...filters, ...searchFilter(search) }
}

// ─── Row fields (afterList) ─────────────────────────────────────

export type AccountFundingFields = {
  funding_state: string | null
  grace_until: string | null
  unfunded_from: string | null
  /** max(0, requirement - reserved) of the open reservation; null without one. */
  shortfall: string | null
  /** Live items with a `suspended` period covering today. */
  suspended_items: number
}

export const EMPTY_FUNDING_FIELDS: AccountFundingFields = {
  funding_state: null,
  grace_until: null,
  unfunded_from: null,
  shortfall: null,
  suspended_items: 0,
}

/**
 * One query per page: the funding row and the open reservation of each
 * account (both unique per account), and the count of its suspended live
 * items. Params: tenant and today (x3) for the count, the id array, then
 * tenant and organizations for funding, and again for the reservation.
 */
export const ACCOUNT_FUNDING_SQL = `SELECT
    a.id AS bill_account_id,
    f.state AS funding_state,
    f.grace_until::text AS grace_until,
    f.unfunded_from::text AS unfunded_from,
    CASE WHEN r.id IS NULL THEN NULL ELSE GREATEST(r.requirement - r.reserved, 0) END AS shortfall,
    (SELECT count(DISTINCT i.id)::int
       FROM billing_items i
       JOIN billing_item_status_periods p ON p.billing_item_id = i.id AND p.tenant_id = i.tenant_id
      WHERE i.tenant_id = ? AND i.bill_account_id = a.id
        AND i.deleted_at IS NULL AND i.is_active = true
        AND (i.bill_end_date IS NULL OR i.bill_end_date >= ?::date)
        AND p.status = 'suspended' AND p.deleted_at IS NULL
        AND p.from_date <= ?::date AND (p.to_date IS NULL OR p.to_date >= ?::date)) AS suspended_items
  FROM unnest(?::uuid[]) AS a(id)
  LEFT JOIN billing_account_funding f
    ON f.tenant_id = ? AND f.organization_id = ANY(?::uuid[]) AND f.bill_account_id = a.id
  LEFT JOIN billing_account_reservations r
    ON r.tenant_id = ? AND r.organization_id = ANY(?::uuid[]) AND r.bill_account_id = a.id AND r.status = 'open'`

function money(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const n = typeof value === 'number' ? value : Number.parseFloat(value)
  return (Number.isFinite(n) ? n : 0).toFixed(4)
}

function dayOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return isoDay(value)
  const text = String(value)
  return text.length >= 10 ? text.slice(0, 10) : null
}

export async function fetchAccountFunding(
  em: EntityManager,
  scope: IssueScope,
  accountIds: readonly string[],
  today: Date = new Date(),
): Promise<Map<string, AccountFundingFields>> {
  const out = new Map<string, AccountFundingFields>()
  if (accountIds.length === 0 || scope.organizationIds.length === 0) return out
  const day = isoDay(today)
  const orgs = uuidArray(scope.organizationIds)
  const rows = (await em.execute(ACCOUNT_FUNDING_SQL, [
    scope.tenantId,
    day,
    day,
    day,
    uuidArray(accountIds),
    scope.tenantId,
    orgs,
    scope.tenantId,
    orgs,
  ])) as unknown as Array<{
    bill_account_id: string
    funding_state: string | null
    grace_until: unknown
    unfunded_from: unknown
    shortfall: string | number | null
    suspended_items: number | string | null
  }>
  for (const row of rows ?? []) {
    out.set(String(row.bill_account_id), {
      funding_state: row.funding_state ?? null,
      grace_until: dayOrNull(row.grace_until),
      unfunded_from: dayOrNull(row.unfunded_from),
      shortfall: money(row.shortfall),
      suspended_items: Number(row.suspended_items ?? 0) || 0,
    })
  }
  return out
}

export function fundingOrEmpty(map: Map<string, AccountFundingFields>, accountId: string): AccountFundingFields {
  return map.get(accountId) ?? EMPTY_FUNDING_FIELDS
}

/**
 * `afterList` of the accounts list: adds the funding fields to every row of
 * the page with one query. The scope is the tenant of the page and the
 * organizations its rows belong to (the rows already passed the route's
 * scope). Rows without a funding row read `funding_state: null`.
 */
export async function enrichAccountListRows(
  items: Array<Record<string, unknown>>,
  em: EntityManager,
  today: Date = new Date(),
): Promise<void> {
  if (items.length === 0) return
  const tenantId = typeof items[0].tenant_id === 'string' ? items[0].tenant_id : null
  const organizationIds = Array.from(
    new Set(items.map((row) => row.organization_id).filter((id): id is string => typeof id === 'string' && id.length > 0)),
  )
  const ids = items.map((row) => row.id).filter((id): id is string => typeof id === 'string')
  const funding = tenantId ? await fetchAccountFunding(em, { tenantId, organizationIds }, ids, today) : new Map()
  for (const row of items) {
    Object.assign(row, fundingOrEmpty(funding, String(row.id)))
  }
}
