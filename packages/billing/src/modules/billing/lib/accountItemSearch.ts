import {
  buildListSearch,
  dayBefore,
  matchingValues,
  searchSql,
  type SearchColumns,
  type SearchCondition,
  type SearchScope,
} from './listSearch'
import { cleanSearchTerm, parseSearchDays } from './searchTerm'

/**
 * The columns only the Items tab of an account shows: the rate, the day
 * billed through and the billing state. They are computed per row, so they
 * resolve to item ids. Reads the items of that one account only.
 */

const TODAY = "(now() AT TIME ZONE 'UTC')::date"

/** `itemBillingState` in SQL. */
const STATE = `CASE
    WHEN NOT i.is_active THEN 'inactive'
    WHEN i.bill_end_date::date < i.bill_start_date::date THEN 'cancelled'
    WHEN i.type = 'usage' THEN 'metered'
    WHEN i.type = 'one_time' AND i.billed_to_date IS NOT NULL THEN 'billed'
    WHEN i.billed_to_date IS NULL AND i.bill_start_date::date > ${TODAY} THEN 'scheduled'
    WHEN i.billed_to_date IS NULL THEN 'awaiting_run'
    WHEN i.billed_to_date::date >= i.bill_end_date::date THEN 'fully_billed'
    WHEN i.billed_to_date::date >= ${TODAY} THEN 'current'
    ELSE 'due' END`

const numberOf = (key: string) => `CASE WHEN jsonb_typeof(i.rate_json -> '${key}') = 'number' THEN (i.rate_json ->> '${key}')::numeric END`

const RATE = `COALESCE(${numberOf('amount')}, ${numberOf('unit_price')})`
const MODEL = "i.rate_json ->> 'model'"

const COLUMNS: SearchColumns = {
  text: [MODEL],
  amounts: [RATE],
  labels: [
    {
      field: STATE,
      options: [
        ['cancelled', 'billing.accounts.items.state.cancelled', 'Cancelled before start'],
        ['metered', 'billing.accounts.items.state.metered', 'Billed from usage'],
        ['scheduled', 'billing.accounts.items.state.scheduled', 'Starts'],
        ['awaiting_run', 'billing.accounts.items.state.awaiting_run', 'Not billed yet'],
        ['billed', 'billing.accounts.items.state.billed', 'Billed'],
        ['current', 'billing.accounts.items.state.current', 'Billed through'],
        ['due', 'billing.accounts.items.state.due', 'Due since'],
        ['fully_billed', 'billing.accounts.items.state.fully_billed', 'Fully billed'],
      ],
    },
    {
      field: 'i.type',
      options: [
        ['one_time', 'billing.items.form.type.one_time', 'One-time charge'],
        ['usage', 'billing.items.form.type.usage', 'Usage (metered)'],
      ],
    },
    {
      field: 'i.charge_timing',
      options: [
        ['in_advance', 'billing.accounts.items.recurring_advance', 'Recurring \u00b7 in advance'],
        ['in_arrears', 'billing.accounts.items.recurring_arrears', 'Recurring \u00b7 in arrears'],
      ],
      when: { field: 'i.type', op: 'in', value: ['recurring'] },
    },
    {
      field: "COALESCE(i.price_basis, 'net')",
      options: [['gross', 'billing.items.price_basis.gross', 'Gross'], ['net', 'billing.items.price_basis.net', 'Net']],
    },
  ],
}

/** The status tag: a period that runs or has not started yet. */
const STATUS_LABELS = [
  ['paused', 'billing.items.status.paused', 'Paused'],
  ['suspended', 'billing.items.status.suspended', 'Suspended'],
  ['grace', 'billing.items.status.grace', 'Grace period'],
] as const

/** Conditions on the item id, to add to the search of the items list. */
export async function accountItemConditions(search: unknown, scope: SearchScope): Promise<SearchCondition[]> {
  const term = cleanSearchTerm(search)
  if (!term || !scope.billAccountId || !scope.tenantId || scope.organizationIds.length === 0) return []
  const conditions = (await buildListSearch(term, COLUMNS, scope)) ?? []
  for (const { from, to } of parseSearchDays(term)) {
    // Shown as the last day or the day after it (`servicePeriodEndDisplay`): both find the item.
    conditions.push({
      all: [
        { field: 'i.type', op: 'in', value: ['recurring'] },
        { field: 'i.billed_to_date::date', op: 'gte', value: dayBefore(from) },
        { field: 'i.billed_to_date::date', op: 'lt', value: to },
      ],
    })
  }
  if ((await matchingValues(term, [[true, 'billing.accounts.items.tiered', 'Tiered']])).length > 0) {
    conditions.push({ all: [{ field: MODEL, op: 'exists', value: true }, { field: RATE, op: 'exists', value: false }] })
  }
  const statuses = await matchingValues(term, STATUS_LABELS)
  const match = searchSql(conditions)
  const params = [...match.params]
  let sql = match.sql
  if (statuses.length > 0) {
    sql = `(${sql} OR (i.type = 'recurring' AND EXISTS (
        SELECT 1 FROM billing_item_status_periods s
         WHERE s.billing_item_id = i.id AND s.tenant_id = i.tenant_id AND s.deleted_at IS NULL
           AND (s.to_date IS NULL OR s.to_date >= ${TODAY}) AND s.status IN (${statuses.map(() => '?').join(', ')}))))`
    params.push(...statuses)
  }
  const rows = (await scope.em.execute(
    `SELECT i.id FROM billing_items i
      WHERE i.tenant_id = ? AND i.organization_id = ANY(?::uuid[]) AND i.bill_account_id = ? AND ${sql}
      ORDER BY i.id LIMIT 10000`,
    [scope.tenantId, `{${scope.organizationIds.join(',')}}`, scope.billAccountId, ...params],
  )) as unknown as Array<{ id: string }>
  const ids = (rows ?? []).map((row) => String(row.id))
  return ids.length > 0 ? [{ field: 'id', op: 'in', value: ids }] : []
}
