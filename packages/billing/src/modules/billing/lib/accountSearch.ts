import { BILLING_MODES, BILL_CYCLES, FUNDING_STATES } from '../data/validators'
import { findCustomerIdsByName, type CustomerQueryEngine } from './customerSearch'
import {
  buildListSearch,
  dayBefore,
  matchingValues,
  searchSql,
  type SearchColumns,
  type SearchCondition,
  type SearchScope,
} from './listSearch'
import { isoDay, overdueSql } from './overdue'
import { cleanSearchTerm, parseSearchDays } from './searchTerm'

/**
 * Search of the billing accounts list. Besides its own columns the list
 * shows the customer's name and money computed from other tables (funding,
 * reservation, open invoices); those resolve to account ids.
 */

const ACCOUNT_COLUMNS: SearchColumns = {
  table: 'billing_accounts',
  text: ['name', 'currency_code'],
  ids: ['id', 'customer_id'],
  days: ['next_bill_date'],
  labels: [
    { field: 'bill_cycle', options: BILL_CYCLES.map((cycle) => [cycle, `billing.cycle.${cycle}`, cycle] as const) },
    { field: 'billing_mode', options: BILLING_MODES.map((mode) => [mode, `billing.mode.${mode}`, mode] as const) },
    { field: 'is_active', options: [[true, 'billing.common.active', 'Active'], [false, 'billing.common.inactive', 'Inactive']] },
  ],
}

const FUNDING_COLUMNS: SearchColumns = {
  days: ['f.grace_until'],
  labels: [
    {
      field: 'f.state',
      options: FUNDING_STATES.map((state) => [state, `billing.funding.state.${state}`, state.replace(/_/g, ' ')] as const),
    },
  ],
}

const SHORTFALL_COLUMNS: SearchColumns = { amounts: ['(r.requirement - r.reserved)'] }

const RECEIVABLE_COLUMNS: SearchColumns = {
  amounts: ['SUM(i.outstanding)', `SUM(i.outstanding) FILTER (WHERE ${overdueSql('i')})`],
}

/** The Billing column: the states and days of `accountBillingState`, as conditions. */
async function billingStateConditions(term: string, today: Date): Promise<SearchCondition[]> {
  const states = await matchingValues(term, [
    ['due', 'billing.accounts.state.due', 'Due since'],
    ['not_billed', 'billing.accounts.state.not_billed', 'Not billed yet'],
    ['current', 'billing.accounts.state.current', 'Billed through'],
  ])
  const tomorrow = isoDay(new Date(today.getTime() + 24 * 60 * 60 * 1000))
  const active: SearchCondition = { field: 'is_active', op: 'in', value: [true] }
  const notDue: SearchCondition[] = [
    { field: 'next_bill_date', op: 'gte', value: tomorrow },
    { field: 'next_bill_date', op: 'exists', value: false },
  ]
  const out: SearchCondition[] = []
  if (states.includes('due')) out.push({ all: [active, { field: 'next_bill_date', op: 'lt', value: tomorrow }] })
  for (const next of notDue) {
    if (states.includes('not_billed')) out.push({ all: [active, next, { field: 'last_bill_date', op: 'exists', value: false }] })
    if (states.includes('current')) out.push({ all: [active, next, { field: 'last_bill_date', op: 'exists', value: true }] })
    for (const { from, to } of parseSearchDays(term, today)) {
      // Shown as the last day or the day after it (`servicePeriodEndDisplay`): both find the account.
      out.push({
        all: [active, next, { field: 'last_bill_date', op: 'gte', value: dayBefore(from) }, { field: 'last_bill_date', op: 'lt', value: to }],
      })
    }
  }
  return out
}

/** Accounts matched by a computed column. Far above a page, below the bind limit of one statement. */
const COMPUTED_ID_LIMIT = 10_000

type IdQuery = { sql: string; params: unknown[] }

async function computedColumnQueries(term: string, scope: SearchScope, today: Date): Promise<IdQuery[]> {
  const scopeParams = [scope.tenantId, `{${scope.organizationIds.join(',')}}`]
  const [funding, shortfall, receivable] = await Promise.all(
    [FUNDING_COLUMNS, SHORTFALL_COLUMNS, RECEIVABLE_COLUMNS].map((columns) => buildListSearch(term, columns, scope, today)),
  )
  const queries: IdQuery[] = []
  if (funding?.length) {
    const match = searchSql(funding)
    queries.push({
      sql: `SELECT f.bill_account_id FROM billing_account_funding f
        WHERE f.tenant_id = ? AND f.organization_id = ANY(?::uuid[]) AND ${match.sql}`,
      params: [...scopeParams, ...match.params],
    })
  }
  if (shortfall?.length) {
    const match = searchSql(shortfall)
    queries.push({
      sql: `SELECT r.bill_account_id FROM billing_account_reservations r
        WHERE r.tenant_id = ? AND r.organization_id = ANY(?::uuid[])
          AND r.status = 'open' AND r.requirement > r.reserved AND ${match.sql}`,
      params: [...scopeParams, ...match.params],
    })
  }
  if (receivable?.length) {
    // One value list per aggregate; the overdue rule reads today first.
    const [due, overdue] = receivable.map((condition) => searchSql([condition]))
    queries.push({
      sql: `SELECT i.bill_account_id FROM billing_invoices i
        JOIN billing_accounts a ON a.id = i.bill_account_id AND a.tenant_id = i.tenant_id AND a.billing_mode = 'postpaid'
        WHERE i.tenant_id = ? AND i.organization_id = ANY(?::uuid[])
          AND i.deleted_at IS NULL AND i.test_run = false
          AND i.status IN ('posted', 'partially_paid') AND i.document_type IN ('invoice', 'debit_memo')
        GROUP BY i.bill_account_id
        HAVING ${due.sql} OR ${overdue.sql}`,
      params: [...scopeParams, ...due.params, isoDay(today), ...overdue.params],
    })
  }
  return queries
}

async function accountIdsByComputedColumns(term: string, scope: SearchScope, today: Date): Promise<string[]> {
  if (!scope.tenantId || scope.organizationIds.length === 0) return []
  const queries = await computedColumnQueries(term, scope, today)
  if (queries.length === 0) return []
  const rows = (await scope.em.execute(
    `SELECT q.bill_account_id FROM (${queries.map(({ sql }) => sql).join('\nUNION\n')}) q ORDER BY q.bill_account_id LIMIT ${COMPUTED_ID_LIMIT}`,
    queries.flatMap(({ params }) => params),
  )) as unknown as Array<{ bill_account_id: string }>
  return (rows ?? []).map((row) => String(row.bill_account_id))
}

/** Conditions of a search over every column of the accounts list. Null = nothing was searched. */
export async function buildAccountSearch(
  search: unknown,
  scope: SearchScope,
  queryEngine: CustomerQueryEngine | null,
  today: Date = new Date(),
): Promise<SearchCondition[] | null> {
  const conditions = await buildListSearch(search, ACCOUNT_COLUMNS, scope, today)
  if (conditions === null) return null
  const term = cleanSearchTerm(search)
  const [customerIds, accountIds] = await Promise.all([
    findCustomerIdsByName(queryEngine, term, scope),
    accountIdsByComputedColumns(term, scope, today),
  ])
  conditions.push(...(await billingStateConditions(term, today)))
  if (customerIds.length > 0) conditions.push({ field: 'customer_id', op: 'in', value: customerIds })
  if (accountIds.length > 0) conditions.push({ field: 'id', op: 'in', value: accountIds })
  return conditions
}
