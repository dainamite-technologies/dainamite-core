import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { registerSchedulesForCreatedDirectoryRecord, type SchedulerContainer } from '../lib/billingSchedules'

/**
 * `directory.tenant.created` → register the new tenant's billing maintenance
 * rows (stale-run reaper, prepaid reconciliation) in the scheduler.
 *
 * A tenant created in the admin UI never runs `seedDefaults`, and
 * `onTenantCreated` gets no container, so without this the tenant had no
 * rows until someone saved a schedule setting or ran `mercato billing
 * schedule`. Persistent and idempotent (stable row ids, upsert); the rows'
 * enabled flag is never changed. A failed registration throws after all
 * rows were attempted, so the event bus retries it. No-op without the
 * `scheduler` module.
 */

export const metadata = {
  event: 'directory.tenant.created',
  persistent: true,
  id: 'billing-tenant-created-schedules',
}

export default async function handle(payload: { id?: string; tenantId?: string | null }): Promise<void> {
  const container = await createRequestContainer()
  await registerSchedulesForCreatedDirectoryRecord(container as unknown as SchedulerContainer, 'tenant', payload)
}
