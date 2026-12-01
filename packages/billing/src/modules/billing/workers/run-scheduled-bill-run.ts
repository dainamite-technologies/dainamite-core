import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { BILL_RUN_SCHEDULE_QUEUE } from '../lib/billingSchedules'
import { resolveJobScope, runScheduledBillRun, type ScheduledRunDeps } from '../lib/scheduledBillRun'

/**
 * Scheduled Bill Run (xd-249 Phase 2, decided 2026-12-01).
 *
 * The scheduler enqueues one job per organization every day at the
 * organization's `scheduled_run_time` (registered by `setup.ts`, the
 * settings command and `mercato billing schedule`). The job runs a real Bill
 * Run with `triggeredBy: 'schedule'` when the organization opted in; see
 * `lib/scheduledBillRun.ts` for the guards (setting, once per day, lock).
 *
 * Not `schedulerSafe`: only billing's own module-authored scheduler rows may
 * target this queue, never a schedule created through the scheduler API.
 */
export const metadata: WorkerMeta = {
  queue: BILL_RUN_SCHEDULE_QUEUE,
  id: 'billing:run-scheduled-bill-run',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export async function handleScheduledBillRun(
  job: Pick<QueuedJob, 'payload'>,
  ctx: Pick<HandlerContext, 'resolve'>,
  deps: ScheduledRunDeps = {},
): Promise<void> {
  const scope = resolveJobScope(job.payload)
  if (!scope) {
    console.warn('[billing/scheduled-run] job without tenant / organization scope, skipped')
    return
  }
  const em = ctx.resolve<EntityManager>('em').fork()
  // The engine takes a container for API symmetry; the per-job worker
  // context resolves the same DI keys.
  const container = ctx as unknown as AwilixContainer
  const outcome = await runScheduledBillRun(em, container, scope, deps)
  if (outcome.status === 'ran') {
    console.info('[billing/scheduled-run] Bill Run finished', { ...scope, ...outcome })
  } else if (outcome.status === 'lock_busy') {
    console.warn('[billing/scheduled-run] another Bill Run held the tenant lock, skipped until the next run', {
      ...scope,
      attempts: outcome.attempts,
    })
  }
}

export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  await handleScheduledBillRun(job, ctx)
}
