import {
  buildListSearch,
  dayBefore,
  matchingValues,
  searchSql,
  type SearchColumns,
  type SearchCondition,
  type SearchScope,
} from './listSearch'
import { CYCLE_TO_UNIT } from './itemStatusLabel'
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

/** The status tags: the period that runs and the next one that has not started. */
const STATUS_LABELS = [
  ['paused', 'billing.items.status.paused', 'Paused'],
  ['suspended', 'billing.items.status.suspended', 'Suspended'],
  ['grace', 'billing.items.status.grace', 'Grace period'],
] as const

const COUNT = /(?<!\d)\d{1,4}(?!\d)/

/** Items on their own period, shown as "every year" or "every 3 months". */
async function ownPeriodConditions(term: string): Promise<SearchCondition[]> {
  const cycles = Object.entries(CYCLE_TO_UNIT)
  const count = COUNT.exec(term)?.[0]
  const single = await matchingValues(
    term,
    cycles.map(([cycle, unit]) => [cycle, `billing.items.period.every.${unit}.one`, `every ${unit}`] as const),
  )
  // "every 1 month" is never shown, and "count" is the placeholder of the label, not a word of it.
  const plural = Number(count) === 1 || '{count}'.includes(term.toLowerCase()) ? [] : await matchingValues(
    term.replace(COUNT, '{count}'),
    cycles.flatMap(([cycle, unit]) =>
      ['other', 'few', 'many'].map((form) => [cycle, `billing.items.period.every.${unit}.${form}`, `every {count} ${unit}s`] as const),
    ),
  )
  const interval = 'COALESCE(i.billing_period_interval, 1)'
  const own = (values: string[], condition: SearchCondition): SearchCondition[] =>
    values.length > 0
      ? [{ all: [{ field: 'i.type', op: 'in', value: ['recurring'] }, { field: 'i.billing_period_unit', op: 'in', value: [...new Set(values)] }, condition] }]
      : []
  return [
    ...own(single, { field: interval, op: 'in', value: [1] }),
    ...own(plural, count ? { field: interval, op: 'in', value: [Number(count)] } : { field: interval, op: 'gt', value: 1 }),
  ]
}

/** Conditions on the item id, to add to the search of the items list. */
export async function accountItemConditions(search: unknown, scope: SearchScope): Promise<SearchCondition[]> {
  const term = cleanSearchTerm(search)
  if (!term || !scope.billAccountId || !scope.tenantId || scope.organizationIds.length === 0) return []
  const conditions = (await buildListSearch(term, COLUMNS, scope)) ?? []
  conditions.push(...(await ownPeriodConditions(term)))
  if ((await matchingValues(term, [[true, 'billing.accounts.items.open_ended', 'open-ended']])).length > 0) {
    conditions.push({ field: 'i.bill_end_date', op: 'exists', value: false })
  }
  const days = parseSearchDays(term)
  for (const { from, to } of days) {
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
  // "Paused until Jan 15" of the running period, "Paused from Jan 10" of the next one.
  const tags = searchSql([
    ...(statuses.length > 0 ? [{ field: 's.status', op: 'in', value: statuses } as const] : []),
    ...days.map(({ from, to }): SearchCondition => {
      const shown = `CASE WHEN s.from_date > ${TODAY} THEN s.from_date ELSE s.to_date END`
      return { all: [{ field: shown, op: 'gte', value: from }, { field: shown, op: 'lt', value: to }] }
    }),
  ])
  if (tags.params.length > 0) {
    sql = `(${sql} OR (i.type = 'recurring' AND EXISTS (
        SELECT 1 FROM billing_item_status_periods s
         WHERE s.billing_item_id = i.id AND s.tenant_id = i.tenant_id AND s.deleted_at IS NULL
           AND (s.to_date IS NULL OR s.to_date >= ${TODAY})
           AND NOT EXISTS (
             SELECT 1 FROM billing_item_status_periods e
              WHERE e.billing_item_id = s.billing_item_id AND e.tenant_id = s.tenant_id AND e.deleted_at IS NULL
                AND e.from_date > ${TODAY} AND e.from_date < s.from_date)
           AND ${tags.sql})))`
    params.push(...tags.params)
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
