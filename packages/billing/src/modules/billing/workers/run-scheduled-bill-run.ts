import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { BILL_RUN_SCHEDULE_QUEUE } from '../lib/billingSchedules'
import {
  handleScheduledRunJob,
  resolveJobScope,
  type ScheduledJobPorts,
  type ScheduledRunDeps,
} from '../lib/scheduledBillRun'

/**
 * Scheduled Bill Run (xd-249 Phase 2, decided 2026-12-01).
 *
 * The scheduler enqueues one job per opted-in organization every day at the
 * organization's `scheduled_run_time` (row registered by the settings
 * command, `setup.ts` and `mercato billing schedule`). The job runs a real
 * Bill Run with `triggeredBy: 'schedule'`; see `lib/scheduledBillRun.ts` for
 * the guards (setting, once per day under the lock) and the busy-lock path
 * (re-queue every 15 minutes for up to 4 hours, then notify users with
 * `billing.run.trigger` and log).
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

/** Runtime ports: the module queue for re-queueing, the core notification service. */
export async function defaultScheduledJobPorts(ctx: Pick<HandlerContext, 'resolve'>): Promise<ScheduledJobPorts> {
  let notifications: ScheduledJobPorts['notifications'] = null
  try {
    const { resolveNotificationService } = await import('@open-mercato/core/modules/notifications/lib/notificationService')
    notifications = resolveNotificationService(ctx as never) as unknown as ScheduledJobPorts['notifications']
  } catch (err) {
    console.warn('[billing/scheduled-run] notification service unavailable; skipped runs are only logged', err instanceof Error ? err.message : err)
  }
  return {
    notifications,
    requeue: async (payload, delayMs) => {
      const { createModuleQueue } = await import('@open-mercato/queue')
      const queue = createModuleQueue<Record<string, unknown>>(BILL_RUN_SCHEDULE_QUEUE)
      try {
        await queue.enqueue(payload, { delayMs })
      } finally {
        await queue.close()
      }
    },
  }
}

export async function handleScheduledBillRun(
  job: Pick<QueuedJob, 'payload'>,
  ctx: Pick<HandlerContext, 'resolve'>,
  deps: ScheduledRunDeps = {},
  ports?: ScheduledJobPorts,
): Promise<void> {
  if (!resolveJobScope(job.payload)) {
    console.warn('[billing/scheduled-run] job without tenant / organization scope, skipped')
    return
  }
  const em = ctx.resolve<EntityManager>('em').fork()
  // The engine takes a container for API symmetry; the per-job worker
  // context resolves the same DI keys.
  const container = ctx as unknown as AwilixContainer
  const result = await handleScheduledRunJob(em, container, job.payload, ports ?? (await defaultScheduledJobPorts(ctx)), deps)
  if (result.status === 'ran') {
    console.info('[billing/scheduled-run] Bill Run finished', result)
  } else if (result.status === 'scope_deleted') {
    // A row left behind for a deleted organization or tenant: nothing is billed, say so every day until removed.
    console.warn(
      '[billing/scheduled-run] organization or tenant is deleted, nothing billed; remove its "Billing: scheduled Bill Run" row on /backend/scheduler',
      resolveJobScope(job.payload),
    )
  }
}

export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  await handleScheduledBillRun(job, ctx)
}
