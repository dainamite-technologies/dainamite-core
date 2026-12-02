import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { SchedulerContainer } from '../lib/billingSchedules'
import { handleDirectoryScheduleEvent } from '../lib/scheduleSync'

/**
 * `directory.tenant.deleted` → remove the tenant's billing maintenance rows
 * (stale-run reaper, prepaid reconciliation) and the scheduled Bill Run row
 * of each of its organizations (a tenant delete does not delete or emit for
 * its organizations), so a deleted tenant leaves no jobs behind.
 * Persistent and idempotent (a missing row is fine). Never throws: a failed
 * removal (or organization lookup) is retried on billing's own
 * `billing-schedule-sync` queue (`lib/scheduleSync.ts`), because a throw
 * would re-run every persistent subscriber of the event. No-op without the
 * `scheduler` module. Undoing a tenant delete emits `updated`, not `created`:
 * the restored tenant gets its rows back with
 * `yarn mercato billing schedule --tenant <id>` (or a schedule settings save
 * of each organization).
 */

export const metadata = {
  event: 'directory.tenant.deleted',
  persistent: true,
  id: 'billing-tenant-deleted-schedules',
}

export default async function handle(payload: { id?: string; tenantId?: string | null }): Promise<void> {
  // The container is built inside the never-throw guard too (a failure queues a billing retry).
  await handleDirectoryScheduleEvent('unregister', 'tenant', payload, async () => (await createRequestContainer()) as unknown as SchedulerContainer)
}
