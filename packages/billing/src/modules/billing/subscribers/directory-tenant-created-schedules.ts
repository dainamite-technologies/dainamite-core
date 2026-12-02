import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { SchedulerContainer } from '../lib/billingSchedules'
import { syncDirectorySchedulesOrQueueRetry } from '../lib/scheduleSync'

/**
 * `directory.tenant.created` → register the new tenant's billing maintenance
 * rows (stale-run reaper, prepaid reconciliation) in the scheduler.
 *
 * A tenant created in the admin UI never runs `seedDefaults`, and
 * `onTenantCreated` gets no container, so without this the tenant had no
 * rows until someone saved a schedule setting or ran `mercato billing
 * schedule`. Persistent and idempotent (stable row ids, upsert); the rows'
 * enabled flag is never changed. Never throws: a failed registration is
 * retried on billing's own `billing-schedule-sync` queue
 * (`lib/scheduleSync.ts`), because a throw would re-run every persistent
 * subscriber of the event (workflow triggers, business rules). No-op
 * without the `scheduler` module.
 */

export const metadata = {
  event: 'directory.tenant.created',
  persistent: true,
  id: 'billing-tenant-created-schedules',
}

export default async function handle(payload: { id?: string; tenantId?: string | null }): Promise<void> {
  const container = await createRequestContainer()
  await syncDirectorySchedulesOrQueueRetry(container as unknown as SchedulerContainer, 'register', 'tenant', payload)
}
