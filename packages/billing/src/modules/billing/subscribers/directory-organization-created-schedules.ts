import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { registerSchedulesForCreatedDirectoryRecord, type SchedulerContainer } from '../lib/billingSchedules'

/**
 * `directory.organization.created` → make sure the organization's tenant has
 * its billing maintenance rows (stale-run reaper, prepaid reconciliation).
 *
 * An organization created in the admin UI never runs `seedDefaults`. The
 * rows are per tenant, so this is usually a refresh of rows that already
 * exist; it matters for tenants created before this subscriber shipped.
 * Persistent and idempotent; the rows' enabled flag is never changed. The
 * organization's scheduled Bill Run row stays opt-in (billing settings).
 * A failed registration throws after all rows were attempted, so the event
 * bus retries it. No-op without the `scheduler` module.
 */

export const metadata = {
  event: 'directory.organization.created',
  persistent: true,
  id: 'billing-organization-created-schedules',
}

export default async function handle(payload: { id?: string; tenantId?: string | null }): Promise<void> {
  const container = await createRequestContainer()
  await registerSchedulesForCreatedDirectoryRecord(container as unknown as SchedulerContainer, 'organization', payload)
}
