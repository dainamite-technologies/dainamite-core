import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BILL_RUN_OUTCOME_STATUSES } from '../data/validators'
import {
  buildListSearch,
  matchingValues,
  searchSql,
  type SearchColumns,
  type SearchCondition,
  type SearchScope,
} from './listSearch'
import { cleanSearchTerm } from './searchTerm'

/**
 * Search of the per-account outcomes of bill runs. Two tables show them: the
 * bill run (account, status, invoice, error) and the Bill runs tab of an
 * account (run time, mode, as-of date, status, bill dates, documents). Mode
 * and as-of date live on the run, bill dates in the `cycles` of the outcome
 * and invoice numbers on the invoices, so those resolve to outcome ids.
 * Warnings (bill run only) are searched as `describeRunWarnings` words them.
 */

const OUTCOME_COLUMNS: SearchColumns = {
  account: 'bill_account_id',
  ids: ['id', 'bill_run_id', 'draft_invoice_id'],
  labels: [
    {
      field: 'status',
      options: BILL_RUN_OUTCOME_STATUSES.map(
        (status) => [status, `billing.runs.outcomes.status.${status}`, status.replace(/_/g, ' ')] as const,
      ),
    },
  ],
}

/** Shown only where the outcomes of many runs are listed. */
const RUN_COLUMNS: SearchColumns = {
  instants: ['o.created_at'],
  days: ['r.as_of_date'],
  labels: [
    {
      field: "CASE WHEN r.dry_run THEN 'dry' WHEN r.test_mode THEN 'test' ELSE 'real' END",
      options: [
        ['dry', 'billing.runs.mode.dry_run', 'Dry-run'],
        ['test', 'billing.runs.mode.test', 'Test'],
        ['real', 'billing.runs.mode.real', 'Real'],
      ],
    },
  ],
}

/** Matched in SQL and not as stored values: the query reads only the outcomes of the run or the account. */
const ERROR_COLUMNS: SearchColumns = { text: ['o.error_message'] }
const DOCUMENT_COLUMNS: SearchColumns = { text: ['i.number'] }
const BILL_DATE_COLUMNS: SearchColumns = { days: ["c.cycle ->> 'bill_date'"] }

/**
 * The row an id in the JSON of an outcome points at, in the outcome's own
 * organization. `OFFSET 0` keeps the lookup by primary key: as a plain join
 * Postgres misjudges how many rows the text matches and compares each of them
 * with every id (54 s for 1,000 accounts instead of 30 ms).
 */
const rowById = (table: string, column: string, id: string, alias: string) => `CROSS JOIN LATERAL (
        SELECT x.${column} FROM ${table} x
         WHERE x.id = ${id} AND x.tenant_id = o.tenant_id AND x.organization_id = o.organization_id OFFSET 0
      ) AS ${alias}`

const WARNING_TEXTS = [
  ['unmatched_usage_uoms', 'billing.runs.warnings.unmatched_usage_uoms', 'Usage with no matching item'],
  ['currency_mismatch_items', 'billing.runs.warnings.currency_mismatch_items', 'Item currency differs from the account'],
  ['negative_total_bill_dates', 'billing.runs.warnings.negative_total_bill_dates', 'Draft total below zero for'],
  ['catch_up_cap_reached', 'billing.runs.warnings.catch_up_cap_reached', 'Catch-up limit reached: the remaining cycles wait for the next run'],
] as const

/** The values a warning lists, one row each. */
const warningValues = (key: (typeof WARNING_TEXTS)[number][0]) => `JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(o.warnings -> '${key}') = 'array' THEN o.warnings -> '${key}' ELSE '[]'::jsonb END
      ) AS w(value) ON true`
const WARNING_LOOKUPS: Array<[string, SearchColumns]> = [
  [warningValues('unmatched_usage_uoms'), { text: ['w.value'] }],
  [warningValues('negative_total_bill_dates'), { days: ['w.value'] }],
  [
    `${warningValues('currency_mismatch_items')}
      ${rowById('billing_items', 'description', 'w.value::uuid', 'n')}`,
    { text: ['n.description'] },
  ],
]

/** Outcomes one term can match. Far above one run or one account, below the bind limit of one statement. */
const OUTCOME_ID_LIMIT = 10_000

/** The table the outcomes are shown in: of one run or of one account. */
export type RunOutcomeList = { billRunId?: string; billAccountId?: string }

async function outcomeIds(from: string, conditions: SearchCondition[] | null, scope: SearchScope, list: RunOutcomeList): Promise<string[]> {
  if (!scope.tenantId || scope.organizationIds.length === 0 || !conditions?.length) return []
  const match = searchSql(conditions)
  const where = ['o.tenant_id = ?', 'o.organization_id = ANY(?::uuid[])']
  const params: unknown[] = [scope.tenantId, `{${scope.organizationIds.join(',')}}`]
  if (list.billRunId) {
    where.push('o.bill_run_id = ?')
    params.push(list.billRunId)
  }
  if (list.billAccountId) {
    where.push('o.bill_account_id = ?')
    params.push(list.billAccountId)
  }
  const rows = (await scope.em.execute(
    `SELECT DISTINCT o.id FROM billing_run_outcomes o ${from}
      WHERE ${where.join(' AND ')} AND ${match.sql}
      ORDER BY o.id LIMIT ${OUTCOME_ID_LIMIT}`,
    [...params, ...match.params],
  )) as unknown as Array<{ id: string }>
  return (rows ?? []).map((row) => String(row.id))
}

const RUN_JOIN = 'JOIN billing_runs r ON r.id = o.bill_run_id AND r.tenant_id = o.tenant_id'
const CYCLES = `LEFT JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(o.cycles) = 'array' THEN o.cycles ELSE '[]'::jsonb END
      ) AS c(cycle) ON true`
const DOCUMENT_JOIN = `${CYCLES}
      CROSS JOIN LATERAL (VALUES (o.draft_invoice_id), (NULLIF(c.cycle ->> 'invoice_id', '')::uuid)) AS d(invoice_id)
      ${rowById('billing_invoices', 'number', 'd.invoice_id', 'i')}`

/**
 * Conditions of a search over the columns the list shows. Null = nothing was searched.
 * Needs a run or an account: the lookups read every bill date and document of
 * the outcomes listed, for a whole organization that is millions of rows.
 */
export async function buildRunOutcomeSearch(
  search: unknown,
  scope: SearchScope,
  list: RunOutcomeList,
  today: Date = new Date(),
): Promise<SearchCondition[] | null> {
  if (cleanSearchTerm(search) && !list.billRunId && !list.billAccountId) {
    throw new CrudHttpError(400, { error: 'search needs billRunId or billAccountId' })
  }
  const conditions = await buildListSearch(search, OUTCOME_COLUMNS, scope, today)
  if (conditions === null) return null
  const statement = await matchingValues(cleanSearchTerm(search), [[true, 'billing.runs.cycles.statement', 'Statement']])
  // Only the table of one run shows the warnings, and neither the run nor the bill dates.
  const lookups: Array<[string, SearchColumns]> = [
    ['', ERROR_COLUMNS],
    [DOCUMENT_JOIN, DOCUMENT_COLUMNS],
    ...(list.billRunId ? WARNING_LOOKUPS : ([[RUN_JOIN, RUN_COLUMNS], [CYCLES, BILL_DATE_COLUMNS]] as Array<[string, SearchColumns]>)),
  ]
  const ids = await Promise.all(
    lookups.map(async ([from, shown]) => outcomeIds(from, await buildListSearch(search, shown, scope, today), scope, list)),
  )
  // A bill date closed with a statement and no invoice is shown as "Statement <date>".
  if (!list.billRunId && statement.length > 0) {
    ids.push(await outcomeIds(CYCLES, [{ all: [
      { field: "c.cycle ->> 'statement_id'", op: 'exists', value: true },
      { field: "c.cycle ->> 'invoice_id'", op: 'exists', value: false },
    ] }], scope, list))
  }
  if (list.billRunId) {
    const warnings = await matchingValues(cleanSearchTerm(search), WARNING_TEXTS)
    // Missing, `false` or an empty list is no warning.
    const none = (key: string) => `(COALESCE(o.warnings ->> '${key}', 'false') IN ('false', '[]'))`
    ids.push(await outcomeIds('', warnings.map((key) => ({ field: none(key), op: 'in', value: [false] })), scope, list))
  }
  const found = [...new Set(ids.flat())]
  if (found.length > 0) conditions.push({ field: 'id', op: 'in', value: found })
  return conditions
}
