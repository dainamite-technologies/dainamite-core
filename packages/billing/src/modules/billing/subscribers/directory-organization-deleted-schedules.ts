import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { unregisterSchedulesForDeletedDirectoryRecord, type SchedulerContainer } from '../lib/billingSchedules'

/**
 * `directory.organization.deleted` → remove the organization's scheduled
 * Bill Run row from the scheduler. The tenant's maintenance rows stay (they
 * cover the tenant's other organizations). Persistent and idempotent (a
 * missing row is fine). A failed removal throws, so the event bus retries
 * it. No-op without the `scheduler` module.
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
  const container = await createRequestContainer()
  await unregisterSchedulesForDeletedDirectoryRecord(container as unknown as SchedulerContainer, 'organization', payload)
}
