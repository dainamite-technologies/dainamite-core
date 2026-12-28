import { BILL_RUN_OUTCOME_STATUSES } from '../data/validators'
import {
  buildListSearch,
  searchSql,
  type SearchColumns,
  type SearchCondition,
  type SearchScope,
} from './listSearch'

/**
 * Search of the per-account outcomes of bill runs. Two tables show them: the
 * bill run (account, status, invoice, error) and the Bill runs tab of an
 * account (run time, mode, as-of date, status, bill dates, documents). Mode
 * and as-of date live on the run, bill dates in the `cycles` of the outcome
 * and invoice numbers on the invoices, so those resolve to outcome ids.
 */

const OUTCOME_COLUMNS: SearchColumns = {
  table: 'billing_run_outcomes',
  text: ['error_message'],
  ids: ['id', 'bill_run_id', 'draft_invoice_id'],
  labels: [
    {
      field: 'status',
      options: [
        ...BILL_RUN_OUTCOME_STATUSES.map(
          (status) => [status, `billing.runs.outcomes.status.${status}`, status.replace(/_/g, ' ')] as const,
        ),
      ],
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

const CYCLE_COLUMNS: SearchColumns = { text: ['i.number'], days: ["c.cycle ->> 'bill_date'"] }

/** Outcomes one term can match. Far above one run or one account, below the bind limit of one statement. */
const OUTCOME_ID_LIMIT = 10_000

/** The table the outcomes are shown in: of one run, of one account, or all. */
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
const CYCLE_JOIN = `LEFT JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(o.cycles) = 'array' THEN o.cycles ELSE '[]'::jsonb END
      ) AS c(cycle) ON true
      LEFT JOIN billing_invoices i ON i.tenant_id = o.tenant_id AND i.id::text IN (o.draft_invoice_id::text, c.cycle ->> 'invoice_id')`

/** Conditions of a search over the columns the list shows. Null = nothing was searched. */
export async function buildRunOutcomeSearch(
  search: unknown,
  scope: SearchScope,
  list: RunOutcomeList,
  today: Date = new Date(),
): Promise<SearchCondition[] | null> {
  // The table of one account does not show its name.
  const columns = list.billAccountId ? OUTCOME_COLUMNS : { ...OUTCOME_COLUMNS, account: 'bill_account_id' }
  const conditions = await buildListSearch(search, columns, scope, today)
  if (conditions === null) return null
  const [run, cycles] = await Promise.all([
    list.billRunId ? null : buildListSearch(search, RUN_COLUMNS, scope, today),
    buildListSearch(search, CYCLE_COLUMNS, scope, today),
  ])
  const ids = await Promise.all([outcomeIds(RUN_JOIN, run, scope, list), outcomeIds(CYCLE_JOIN, cycles, scope, list)])
  const found = [...new Set(ids.flat())]
  if (found.length > 0) conditions.push({ field: 'id', op: 'in', value: found })
  return conditions
}
