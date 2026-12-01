import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingAccountBalance } from '../data/entities'
import { reconcileAccountBalance } from '../lib/balanceLedger'
import { RECONCILE_PREPAID_QUEUE } from '../lib/billingSchedules'
import { resolveTenantJobScope } from '../lib/scheduledBillRun'

export const metadata: WorkerMeta = {
  queue: RECONCILE_PREPAID_QUEUE,
  id: 'billing:reconcile-prepaid-balances',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

/**
 * Reconciliation guard (SPEC-002 P5, optional).
 *
 * Periodically asserts the ledger invariant per prepaid account:
 *   `cachedBalance == SUM(transactions.amount) == latest.balance_after`.
 *
 * The atomic `UPDATE … RETURNING` + paired transaction insert keeps this true
 * by construction, so a healthy system always reconciles. This worker is a
 * cheap backstop against any future non-atomic write slipping in — it logs a
 * warning per drifted account (the operator-facing alert) and never mutates
 * the balance (a fix is a deliberate operator action, not an automatic one).
 *
 * Scheduled daily, one row per tenant (`lib/billingSchedules.ts`, xd-249,
 * decided 2026-12-01): the job checks every organization of its tenant (or
 * one organization when the job names it). A job without a scope scans
 * every tenant.
 */
const SCAN_LIMIT = 10_000

export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  const em = ctx.resolve<EntityManager>('em')
  const scope = resolveTenantJobScope(job.payload)
  const where: Record<string, string> = {}
  if (scope) {
    where.tenantId = scope.tenantId
    if (scope.organizationId) where.organizationId = scope.organizationId
  }
  const rows = await em.find(
    BillingAccountBalance,
    where as never,
    { limit: SCAN_LIMIT, orderBy: { updatedAt: 'DESC' } },
  )

  let checked = 0
  let drifted = 0
  for (const row of rows) {
    const result = await reconcileAccountBalance(em.fork(), {
      tenantId: row.tenantId,
      organizationId: row.organizationId,
      billAccountId: row.billAccountId,
    })
    checked += 1
    if (!result.reconciled) {
      drifted += 1
      console.warn('[billing/reconcile] balance drift detected', {
        billAccountId: row.billAccountId,
        tenantId: row.tenantId,
        organizationId: row.organizationId,
        cachedBalance: result.cachedBalance,
        sumOfAmounts: result.sumOfAmounts,
        latestBalanceAfter: result.latestBalanceAfter,
      })
    }
  }

  if (rows.length === SCAN_LIMIT) {
    console.warn(
      `[billing/reconcile] scan hit the ${SCAN_LIMIT}-row cap — some accounts were not checked this run`,
    )
  }
  if (drifted > 0) {
    console.warn(`[billing/reconcile] ${drifted}/${checked} prepaid accounts drifted`)
  }
}
