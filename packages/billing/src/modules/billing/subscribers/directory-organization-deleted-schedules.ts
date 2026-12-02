import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { SchedulerContainer } from '../lib/billingSchedules'
import { handleDirectoryScheduleEvent } from '../lib/scheduleSync'

/**
 * `directory.organization.deleted` → remove the organization's scheduled
 * Bill Run row from the scheduler. The tenant's maintenance rows stay (they
 * cover the tenant's other organizations). Persistent and idempotent (a
 * missing row is fine). Never throws: a failed removal is retried on
 * billing's own `billing-schedule-sync` queue (`lib/scheduleSync.ts`),
 * because a throw would re-run every persistent subscriber of the event.
 * No-op without the `scheduler` module.
 *
 * Undoing the delete in the directory emits `updated`, not `created`, so a
 * restored organization that had the schedule on gets its row back on the
 * next schedule save or `mercato billing schedule --org <id>`.
 */

export const metadata = {
  event: 'directory.organization.deleted',
  persistent: true,
  id: 'billing-organization-deleted-schedules',
}

export default async function handle(payload: { id?: string; tenantId?: string | null }): Promise<void> {
  // The container is built inside the never-throw guard too (a failure queues a billing retry).
  await handleDirectoryScheduleEvent('unregister', 'organization', payload, async () => (await createRequestContainer()) as unknown as SchedulerContainer)
}
