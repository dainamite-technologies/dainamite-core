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
 *
 * Every balance in scope is checked (perf spec 2026-12-08, Phase 8; there is
 * no row cap): a keyset scan on `id` in pages of `RECONCILE_PAGE_SIZE`, each
 * page read on a fresh fork and each account reconciled on its own fork, so
 * no EntityManager grows with the number of balances.
 */
export const RECONCILE_PAGE_SIZE = 1_000

type BalanceRef = Pick<BillingAccountBalance, 'id' | 'tenantId' | 'organizationId' | 'billAccountId'>

export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  const em = ctx.resolve<EntityManager>('em')
  const scope = resolveTenantJobScope(job.payload)
  const where: Record<string, unknown> = {}
  if (scope) {
    where.tenantId = scope.tenantId
    if (scope.organizationId) where.organizationId = scope.organizationId
  }

  let checked = 0
  let drifted = 0
  let afterId: string | null = null
  for (;;) {
    const pageWhere = afterId ? { ...where, id: { $gt: afterId } } : where
    const page = (await em.fork({ clear: true }).find(BillingAccountBalance, pageWhere as never, {
      fields: ['id', 'tenantId', 'organizationId', 'billAccountId'] as never,
      orderBy: { id: 'ASC' } as never,
      limit: RECONCILE_PAGE_SIZE,
    })) as unknown as BalanceRef[]

    for (const row of page) {
      const result = await reconcileAccountBalance(em.fork({ clear: true }), {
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

    if (page.length < RECONCILE_PAGE_SIZE) break
    afterId = page[page.length - 1].id
  }

  if (drifted > 0) {
    console.warn(`[billing/reconcile] ${drifted}/${checked} prepaid accounts drifted`)
  }
}
