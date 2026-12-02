import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  registerSchedulesForCreatedDirectoryRecord,
  unregisterSchedulesForDeletedDirectoryRecord,
  type DirectoryCreatedSource,
  type SchedulerContainer,
} from './billingSchedules'

/**
 * Billing owns the retries of its directory schedule sync.
 *
 * The persistent subscribers on `directory.{tenant,organization}.{created,deleted}`
 * must never throw for a scheduler failure: a throw leaves the event job
 * unstamped, and the events worker then re-runs EVERY persistent subscriber
 * of that event (workflow triggers, business rules, webhooks), so a billing
 * hiccup could start a tenant's "organization created" workflow twice, and a
 * permanent refusal (scheduler 422, active-row limit) would retry until the
 * event dead-letters.
 *
 * Instead: the subscriber tries the sync inline; on any failure it enqueues
 * one job on billing's own `billing-schedule-sync` queue and returns. The
 * worker (`workers/sync-directory-schedules.ts`) re-runs the same idempotent
 * register / unregister and, on failure, re-enqueues itself with a growing
 * delay (1, 5, 15, 60 minutes). After the last attempt it logs an error that
 * names the tenant / organization and the fix (`yarn mercato billing schedule`)
 * and returns normally: billing's own retry budget is spent, so a queue-level
 * retry (immediate, 3 attempts) would only add noise and a dead letter.
 */

const logger = createLogger('billing')

export const SCHEDULE_SYNC_QUEUE = 'billing-schedule-sync'

/** Delay before retry attempt N (index N - 1). Its length is the number of retry attempts. */
export const SCHEDULE_SYNC_RETRY_DELAYS_MS: readonly number[] = [1, 5, 15, 60].map((minutes) => minutes * 60_000)

export type ScheduleSyncAction = 'register' | 'unregister'

export type ScheduleSyncJob = {
  action: ScheduleSyncAction
  source: DirectoryCreatedSource
  payload: { id: string; tenantId: string | null }
  /** 1 for the first retry job, counted up on each re-enqueue. */
  attempt: number
}

export type EnqueueScheduleSync = (job: ScheduleSyncJob, delayMs: number) => Promise<void>

export type DirectoryEventPayload = { id?: unknown; tenantId?: unknown } | null | undefined

/** Enqueues on the billing schedule-sync queue (the runtime port). */
export const enqueueScheduleSync: EnqueueScheduleSync = async (job, delayMs) => {
  const { createModuleQueue } = await import('@open-mercato/queue')
  const queue = createModuleQueue<ScheduleSyncJob>(SCHEDULE_SYNC_QUEUE)
  try {
    await queue.enqueue(job, { delayMs })
  } finally {
    await queue.close()
  }
}

/** Runs one register / unregister. Throws `ScheduleSyncError` (or a lookup error) on failure. */
export async function runScheduleSync(
  container: SchedulerContainer,
  action: ScheduleSyncAction,
  source: DirectoryCreatedSource,
  payload: DirectoryEventPayload,
): Promise<void> {
  if (action === 'register') await registerSchedulesForCreatedDirectoryRecord(container, source, payload)
  else await unregisterSchedulesForDeletedDirectoryRecord(container, source, payload)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function scopeOf(job: Pick<ScheduleSyncJob, 'source' | 'payload'>): Record<string, string | null> {
  return job.source === 'tenant'
    ? { tenantId: job.payload.id }
    : { tenantId: job.payload.tenantId, organizationId: job.payload.id }
}

const OPERATOR_FIX = 'Run `yarn mercato billing schedule` (add `--tenant <id>` for one tenant) once the scheduler is healthy'

function giveUpHint(job: Pick<ScheduleSyncJob, 'action' | 'source'>): string {
  if (job.action === 'register') return `${OPERATOR_FIX} to register the missing rows.`
  return job.source === 'tenant'
    ? "Remove the tenant's billing rows on the scheduled jobs page (/backend/scheduler); the scheduled Bill Run of a deleted tenant bills nothing (scope_deleted)."
    : "Remove the organization's billing Bill Run row on the scheduled jobs page (/backend/scheduler); the scheduled Bill Run of a deleted organization bills nothing (scope_deleted)."
}

/**
 * Subscriber side: sync inline; on failure hand the work to the billing
 * retry queue. Never throws (see the module comment). Returns what happened.
 */
export async function syncDirectorySchedulesOrQueueRetry(
  container: SchedulerContainer,
  action: ScheduleSyncAction,
  source: DirectoryCreatedSource,
  payload: DirectoryEventPayload,
  enqueue: EnqueueScheduleSync = enqueueScheduleSync,
): Promise<'synced' | 'retry_queued' | 'retry_enqueue_failed'> {
  try {
    await runScheduleSync(container, action, source, payload)
    return 'synced'
  } catch (err) {
    return queueSyncRetry(action, source, payload, err, enqueue)
  }
}

/** Hands a failed sync to the billing retry queue (attempt 1). Never throws. */
async function queueSyncRetry(
  action: ScheduleSyncAction,
  source: DirectoryCreatedSource,
  payload: DirectoryEventPayload,
  err: unknown,
  enqueue: EnqueueScheduleSync,
): Promise<'retry_queued' | 'retry_enqueue_failed'> {
  const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
  const tenantId = typeof payload?.tenantId === 'string' && payload.tenantId.trim() ? payload.tenantId.trim() : null
  const job: ScheduleSyncJob = { action, source, payload: { id, tenantId }, attempt: 1 }
  const delayMs = SCHEDULE_SYNC_RETRY_DELAYS_MS[0]
  try {
    await enqueue(job, delayMs)
    logger.warn('Billing schedule sync failed; retry queued on the billing schedule-sync queue', {
      action,
      source,
      ...scopeOf(job),
      delayMs,
      error: errorMessage(err),
    })
    return 'retry_queued'
  } catch (enqueueErr) {
    logger.error(`Billing schedule sync failed and its retry could not be queued. ${giveUpHint(job)}`, {
      action,
      source,
      ...scopeOf(job),
      error: errorMessage(err),
      enqueueError: errorMessage(enqueueErr),
    })
    return 'retry_enqueue_failed'
  }
}

/**
 * Subscriber entry point: builds the request container inside the never-throw
 * guard too. A container that cannot be built counts as a failed sync: the
 * retry job is queued (the worker builds its own container later).
 */
export async function handleDirectoryScheduleEvent(
  action: ScheduleSyncAction,
  source: DirectoryCreatedSource,
  payload: DirectoryEventPayload,
  createContainer: () => Promise<SchedulerContainer>,
  enqueue: EnqueueScheduleSync = enqueueScheduleSync,
): Promise<'synced' | 'retry_queued' | 'retry_enqueue_failed'> {
  let container: SchedulerContainer
  try {
    container = await createContainer()
  } catch (err) {
    return queueSyncRetry(action, source, payload, err, enqueue)
  }
  return syncDirectorySchedulesOrQueueRetry(container, action, source, payload, enqueue)
}

/** Reads a schedule-sync job payload; `null` when it is not one. */
export function readScheduleSyncJob(value: unknown): ScheduleSyncJob | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const action = record.action === 'register' || record.action === 'unregister' ? record.action : null
  const source = record.source === 'tenant' || record.source === 'organization' ? record.source : null
  const payload = record.payload && typeof record.payload === 'object' ? (record.payload as Record<string, unknown>) : null
  const id = typeof payload?.id === 'string' && payload.id.trim() ? payload.id.trim() : null
  const tenantId = typeof payload?.tenantId === 'string' && payload.tenantId.trim() ? payload.tenantId.trim() : null
  const attempt = typeof record.attempt === 'number' && Number.isInteger(record.attempt) && record.attempt > 0 ? record.attempt : null
  if (!action || !source || !id || !attempt) return null
  if (source === 'organization' && !tenantId) return null
  return { action, source, payload: { id, tenantId }, attempt }
}

/**
 * Whether the directory record is deleted now: `true` deleted (or gone),
 * `false` live. An organization counts as deleted when its tenant is.
 */
export type DirectoryDeletedLookup = (
  container: SchedulerContainer,
  source: DirectoryCreatedSource,
  payload: { id: string; tenantId: string | null },
) => Promise<boolean>

export const directoryRecordDeleted: DirectoryDeletedLookup = async (container, source, payload) => {
  const { Organization, Tenant } = await import('@open-mercato/core/modules/directory/data/entities')
  const em = (container.resolve('em') as { fork: () => { findOne: (...args: unknown[]) => Promise<{ deletedAt?: Date | null } | null> } }).fork()
  const tenantId = source === 'tenant' ? payload.id : payload.tenantId
  const tenant = tenantId ? await em.findOne(Tenant, { id: tenantId }) : null
  if (!tenant || tenant.deletedAt) return true
  if (source === 'tenant') return false
  const organization = await em.findOne(Organization, { id: payload.id })
  return !organization || Boolean(organization.deletedAt)
}

export type ScheduleSyncJobResult =
  | { status: 'invalid' }
  | { status: 'stale'; attempt: number }
  | { status: 'synced'; attempt: number }
  | { status: 'requeued'; attempt: number; delayMs: number }
  | { status: 'gave_up'; attempts: number }

/**
 * Worker side: one retry attempt. Idempotent by construction (stable row
 * ids, upsert / delete-if-present). Never throws: on failure it re-enqueues
 * with the next delay, and after the last attempt logs an error and stops.
 */
export async function handleScheduleSyncJob(
  container: SchedulerContainer,
  value: unknown,
  enqueue: EnqueueScheduleSync = enqueueScheduleSync,
  isDeleted: DirectoryDeletedLookup = directoryRecordDeleted,
): Promise<ScheduleSyncJobResult> {
  const job = readScheduleSyncJob(value)
  if (!job) {
    logger.warn('Billing schedule-sync job with an invalid payload, skipped', { payload: value })
    return { status: 'invalid' }
  }
  let failure: string
  try {
    // A retry runs minutes later: act only while the record is still in the
    // state the event announced. Otherwise a late register would re-create
    // the rows of a tenant deleted meanwhile, and a late unregister would
    // remove the Bill Run row of an organization restored meanwhile.
    const deleted = await isDeleted(container, job.source, job.payload)
    if (deleted !== (job.action === 'unregister')) {
      logger.info('Billing schedule-sync retry skipped: the directory record changed since the event', {
        action: job.action,
        source: job.source,
        ...scopeOf(job),
        attempt: job.attempt,
      })
      return { status: 'stale', attempt: job.attempt }
    }
    await runScheduleSync(container, job.action, job.source, job.payload)
    logger.info('Billing schedule sync succeeded on retry', { action: job.action, source: job.source, ...scopeOf(job), attempt: job.attempt })
    return { status: 'synced', attempt: job.attempt }
  } catch (err) {
    failure = errorMessage(err)
  }

  const nextDelay = SCHEDULE_SYNC_RETRY_DELAYS_MS[job.attempt]
  if (nextDelay !== undefined) {
    try {
      await enqueue({ ...job, attempt: job.attempt + 1 }, nextDelay)
      logger.warn('Billing schedule sync failed again; retry re-queued', {
        action: job.action,
        source: job.source,
        ...scopeOf(job),
        attempt: job.attempt,
        delayMs: nextDelay,
        error: failure,
      })
      return { status: 'requeued', attempt: job.attempt + 1, delayMs: nextDelay }
    } catch (enqueueErr) {
      failure = `${failure}; the next retry could not be queued: ${errorMessage(enqueueErr)}`
    }
  }

  logger.error(`Billing gave up syncing scheduler rows for a ${job.source} after ${job.attempt + 1} attempts. ${giveUpHint(job)}`, {
    action: job.action,
    source: job.source,
    ...scopeOf(job),
    error: failure,
  })
  return { status: 'gave_up', attempts: job.attempt + 1 }
}
