import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingRun } from '../data/entities'
import { REAP_STALE_RUNS_QUEUE } from '../lib/billingSchedules'
import { resolveTenantJobScope } from '../lib/scheduledBillRun'
import { BILL_RUN_LOCK_NAME, tryWithTenantLock } from '../lib/tenantLock'
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache, type CacheContainer, type CachedRowRef } from '../lib/crudListCache'

export const metadata: WorkerMeta = {
  queue: REAP_STALE_RUNS_QUEUE,
  id: 'billing:reap-stale-bill-runs',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

/**
 * Reaper for "zombie" Bill Runs left in `status='running'`.
 *
 * Scheduled every 15 minutes, one row per tenant (`lib/billingSchedules.ts`):
 * the job covers every organization of the tenant.
 * A run counts as stale only when BOTH hold (xd-249, decided 2026-12-01):
 *   - it started more than `STALE_THRESHOLD_MS` ago, and
 *   - its tenant's Bill Run advisory lock is NOT held.
 * The lock check and the reap happen in one transaction that holds the lock
 * (`tryWithTenantLock`): while the reaper holds it no run can start, and a
 * run that still holds it (a long, legitimate run) is never reaped.
 *
 * The engine commits the `running` row before the work and then each chunk
 * of accounts (perf spec 2026-12-08), so a process that dies mid-run leaves
 * the row `running` with the chunks it committed. This worker marks it
 * `failed` once the lock is gone; retry the failed accounts or the run.
 */
export const STALE_THRESHOLD_MS = 60 * 60 * 1000 // 1 hour

export const REAPER_MESSAGE = 'Stale running run reaped; no Bill Run held the tenant advisory lock'

export type ReapResult = { tenantsChecked: number; tenantsLocked: number; reaped: number }

/**
 * `container` (optional) clears the cached Runs list pages of the reaped rows
 * after each tenant's reap commits: without it the list kept showing
 * "running" (`lib/crudListCache.ts`).
 */
export async function reapStaleBillRuns(
  em: EntityManager,
  scope: { tenantId: string; organizationId?: string | null } | null,
  now: Date = new Date(),
  container?: CacheContainer | null,
): Promise<ReapResult> {
  const threshold = new Date(now.getTime() - STALE_THRESHOLD_MS)
  const where: Record<string, unknown> = { status: 'running', startedAt: { $lt: threshold }, deletedAt: null }
  if (scope) {
    where.tenantId = scope.tenantId
    if (scope.organizationId) where.organizationId = scope.organizationId
  }
  const candidates = await em.find(BillingRun, where as never)
  const tenantIds = Array.from(new Set(candidates.map((run) => run.tenantId)))
  const result: ReapResult = { tenantsChecked: tenantIds.length, tenantsLocked: 0, reaped: 0 }

  for (const tenantId of tenantIds) {
    const ids = candidates.filter((run) => run.tenantId === tenantId).map((run) => run.id)
    const attempt = await tryWithTenantLock(em.fork(), { tenantId, lockName: BILL_RUN_LOCK_NAME }, async (tem) => {
      // Re-read under the lock: a row may have finished in the meantime.
      const stale = await tem.find(BillingRun, {
        id: { $in: ids },
        status: 'running',
        startedAt: { $lt: threshold },
        deletedAt: null,
      } as never)
      for (const run of stale) {
        run.status = 'failed'
        run.finishedAt = now
        run.updatedAt = now
        run.summary = { ...((run.summary ?? {}) as Record<string, unknown>), reaper_message: REAPER_MESSAGE, reaped_at: now.toISOString() }
      }
      await tem.flush()
      return stale.map((run): CachedRowRef => ({ id: run.id, tenantId: run.tenantId, organizationId: run.organizationId }))
    })
    if (attempt.acquired) {
      result.reaped += attempt.result.length
      await invalidateBillingListCache(container, BILLING_CACHE_RESOURCES.run, attempt.result, 'reap_stale_runs')
    } else result.tenantsLocked += 1
  }
  return result
}

export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  const em = ctx.resolve<EntityManager>('em').fork()
  const result = await reapStaleBillRuns(em, resolveTenantJobScope(job.payload), new Date(), {
    resolve: (name: string) => ctx.resolve(name),
  } as CacheContainer)
  if (result.reaped > 0) {
    console.warn('[billing/reaper] stale Bill Runs marked failed', result)
  }
}
