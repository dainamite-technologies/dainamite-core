import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { SchedulerContainer } from '../lib/billingSchedules'
import { handleDirectoryScheduleEvent } from '../lib/scheduleSync'

/**
 * `directory.organization.created` → make sure the organization's tenant has
 * its billing maintenance rows (stale-run reaper, prepaid reconciliation).
 *
 * An organization created in the admin UI never runs `seedDefaults`. The
 * rows are per tenant, so this is usually a refresh of rows that already
 * exist; it matters for tenants created before this subscriber shipped.
 * Persistent and idempotent; the rows' enabled flag is never changed. The
 * organization's scheduled Bill Run row stays opt-in (billing settings).
 * Never throws: a failed registration is retried on billing's own
 * `billing-schedule-sync` queue (`lib/scheduleSync.ts`), because a throw
 * would re-run every persistent subscriber of the event (workflow
 * triggers, business rules). No-op without the `scheduler` module.
 */

export const metadata = {
  event: 'directory.organization.created',
  persistent: true,
  id: 'billing-organization-created-schedules',
}

export default async function handle(payload: { id?: string; tenantId?: string | null }): Promise<void> {
  // The container is built inside the never-throw guard too (a failure queues a billing retry).
  await handleDirectoryScheduleEvent('register', 'organization', payload, async () => (await createRequestContainer()) as unknown as SchedulerContainer)
}
