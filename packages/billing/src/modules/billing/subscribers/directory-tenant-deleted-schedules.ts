import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { unregisterSchedulesForDeletedDirectoryRecord, type SchedulerContainer } from '../lib/billingSchedules'

/**
 * `directory.tenant.deleted` → remove the tenant's billing maintenance rows
 * (stale-run reaper, prepaid reconciliation) and the scheduled Bill Run row
 * of each of its organizations (a tenant delete does not delete or emit for
 * its organizations), so a deleted tenant leaves no jobs behind. Persistent and idempotent (a missing
 * row is fine). A failed removal throws after all rows were attempted, so
 * the event bus retries it. No-op without the `scheduler` module.
 */

export const metadata = {
  event: 'directory.tenant.deleted',
  persistent: true,
  id: 'billing-tenant-deleted-schedules',
}

export default async function handle(payload: { id?: string; tenantId?: string | null }): Promise<void> {
  const container = await createRequestContainer()
  await unregisterSchedulesForDeletedDirectoryRecord(container as unknown as SchedulerContainer, 'tenant', payload)
}
