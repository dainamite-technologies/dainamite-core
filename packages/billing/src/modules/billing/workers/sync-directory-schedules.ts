import type { QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { SchedulerContainer } from '../lib/billingSchedules'
import { handleScheduleSyncJob, SCHEDULE_SYNC_QUEUE } from '../lib/scheduleSync'

/**
 * Retries of the directory schedule sync (`lib/scheduleSync.ts`).
 *
 * The `directory.{tenant,organization}.{created,deleted}` subscribers enqueue
 * a job here when registering or removing billing's scheduler rows failed
 * inline, instead of throwing (a throw would re-run every persistent
 * subscriber of the directory event). The job re-runs the same idempotent
 * register / unregister; on failure it re-enqueues itself after 1, 5, 15
 * and 60 minutes, then logs an error naming the tenant / organization and
 * the operator fix. It never throws, so nothing dead-letters.
 *
 * Runs under `mercato queue worker --all` (dev, `AUTO_SPAWN_WORKERS`) or,
 * with separate workers, `yarn mercato queue worker billing-schedule-sync`.
 * Not `schedulerSafe`: only billing's subscribers enqueue here.
 */
export const metadata: WorkerMeta = {
  queue: SCHEDULE_SYNC_QUEUE,
  id: 'billing:sync-schedules',
  concurrency: 1,
}

export default async function handle(job: QueuedJob): Promise<void> {
  // The job context resolves services but has no `hasRegistration`, which the
  // optional-scheduler check needs; a request container has both.
  const container = await createRequestContainer()
  await handleScheduleSyncJob(container as unknown as SchedulerContainer, job.payload)
}
