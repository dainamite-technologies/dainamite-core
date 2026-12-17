import { createHash } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import { invalidateCrudCache, isCrudCacheEnabled } from '@open-mercato/shared/lib/crud/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { SCHEDULED_RUN_TIME_PATTERN } from '../data/validators'

/**
 * Scheduler entries billing registers in the optional `scheduler` module
 * (xd-249 Phase 2, decided 2026-12-01). Stable ids, so re-registering
 * updates a row instead of adding one.
 *
 *   - Scheduled Bill Run: ONE row per ORGANIZATION, daily at the
 *     organization's `scheduled_run_time` (UTC). Opt-in: the row is created
 *     when the organization turns the setting on, and its enabled flag always
 *     follows the setting. The worker re-reads the setting at run time, so
 *     the setting wins even over a row toggled by hand.
 *   - Stale Bill Run reaper (every 15 minutes) and prepaid balance
 *     reconciliation (daily 03:30 UTC) and the purge of failed payment
 *     import files (daily 04:00 UTC): ONE row per TENANT each
 *     (`scopeType: 'tenant'`); the job covers every organization of the
 *     tenant. Per-tenant rows keep organizations created later covered and
 *     keep the tenant far below the scheduler's active-row limit.
 *
 * Re-registration (init, `seed:defaults`, the CLI, a settings save) creates
 * missing rows and refreshes cron / target / payload of existing ones, but
 * never touches the enabled flag of the tenant rows (`isEnabled` omitted:
 * the scheduler keeps the stored flag, new rows start enabled), so an
 * operator who paused them in the scheduler UI keeps that choice.
 *
 * Registered by `setup.ts` (init, `seed:defaults`, demo runner), the CLI
 * `mercato billing schedule`, a schedule change in billing settings and,
 * for tenants and organizations created later in the admin UI, the
 * `directory.tenant.created` / `directory.organization.created`
 * subscribers (tenant rows only; `seedDefaults` never runs for them).
 *
 * After every register billing refreshes what the scheduler's own CRUD
 * commands would (@open-mercato/scheduler 0.9.0: `schedulerService.register()`
 * writes the row with the EM only): it drops the cached
 * `GET /api/scheduler/jobs` list pages (CRUD API cache, when enabled), so the
 * scheduled-jobs page shows the row as it is, and it pushes the row to the
 * query index (`query_index.upsert_one`, search tokens and coverage).
 *
 * Without `schedulerService` in the container nothing is registered and
 * manual runs keep working.
 */

const logger = createLogger('billing')

export const BILL_RUN_SCHEDULE_QUEUE = 'billing-scheduled-bill-run'
export const REAP_STALE_RUNS_QUEUE = 'billing-reap-stale-runs'
export const RECONCILE_PREPAID_QUEUE = 'billing-reconcile-prepaid-balances'
export const PURGE_IMPORT_FILES_QUEUE = 'billing-purge-payment-import-files'
/**
 * Not a scheduler target: `billing.invoices.post` enqueues one job per posted
 * document after the commit (`lib/pdf/freezeQueue.ts`,
 * `workers/freeze-invoice-pdf.ts`). Kept out of `KIND_BY_QUEUE` on purpose.
 */
export const FREEZE_INVOICE_PDF_QUEUE = 'billing-freeze-invoice-pdf'

export const DEFAULT_SCHEDULED_RUN_TIME = '02:00'
export const REAP_STALE_RUNS_CRON = '*/15 * * * *'
export const RECONCILE_PREPAID_CRON = '30 3 * * *'
export const PURGE_IMPORT_FILES_CRON = '0 4 * * *'

export type BillingScheduleKind = 'bill-run' | 'reap-stale-runs' | 'reconcile-prepaid' | 'purge-import-files'
export type TenantScheduleKind = Exclude<BillingScheduleKind, 'bill-run'>

export type ScheduleScope = { tenantId: string; organizationId: string }

export type ScheduledRunSettings = { scheduledRunEnabled: boolean; scheduledRunTime: string }

type BaseRegistration = {
  id: string
  name: string
  description: string
  tenantId: string
  scheduleType: 'cron'
  scheduleValue: string
  timezone: 'UTC'
  targetType: 'queue'
  targetQueue: string
  sourceType: 'module'
  sourceModule: 'billing'
}

export type BillRunScheduleRegistration = BaseRegistration & {
  scopeType: 'organization'
  organizationId: string
  targetPayload: { scope: ScheduleScope }
  isEnabled: boolean
}

/** Tenant row: no `organizationId`, no `isEnabled` (the stored flag is kept). */
export type TenantScheduleRegistration = BaseRegistration & {
  scopeType: 'tenant'
  targetPayload: { scope: { tenantId: string } }
}

type SchedulerLike = {
  register: (registration: Record<string, unknown>) => Promise<void>
  exists?: (scheduleId: string) => Promise<boolean>
  /** Deletes the row (no-op when missing) and its BullMQ job. */
  unregister?: (scheduleId: string) => Promise<void>
}
export type SchedulerContainer = {
  resolve: (name: string) => unknown
  hasRegistration?: (name: string) => boolean
}

type EventBusLike = {
  emitEvent: (event: string, payload: unknown, options?: Record<string, unknown>) => Promise<unknown>
}

/** Query index entity id of `scheduler_jobs` (`indexer` / `list.entityId` of the jobs route). */
export const SCHEDULED_JOB_INDEX_ENTITY = 'scheduler:scheduled_job'
/** CRUD API cache resource of the jobs route (derived from its `scheduler.jobs.*` command ids). */
export const SCHEDULED_JOB_CACHE_RESOURCE = 'scheduler.job'

type ScheduledJobRow = { id: string; tenantId: string; organizationId?: string | null }

function uuidFromSeed(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** Stable id of an organization's scheduled Bill Run row. */
export function billRunScheduleId(organizationId: string): string {
  return uuidFromSeed(`billing:bill-run:${organizationId}`)
}

/** Stable id of a tenant maintenance row. */
export function tenantScheduleId(kind: TenantScheduleKind, tenantId: string): string {
  return uuidFromSeed(`billing:${kind}:tenant:${tenantId}`)
}

/** `HH:MM` to a daily cron expression. Throws on a malformed time. */
export function dailyCronAt(time: string): string {
  const trimmed = time.trim()
  if (!SCHEDULED_RUN_TIME_PATTERN.test(trimmed)) {
    throw new Error(`Invalid scheduled run time "${time}" (expected HH:MM)`)
  }
  const [hours, minutes] = trimmed.split(':').map((part) => Number.parseInt(part, 10))
  return `${minutes} ${hours} * * *`
}

const COMMON = {
  scheduleType: 'cron' as const,
  timezone: 'UTC' as const,
  targetType: 'queue' as const,
  sourceType: 'module' as const,
  sourceModule: 'billing' as const,
}

export function billRunScheduleRegistration(
  scope: ScheduleScope,
  settings: ScheduledRunSettings,
): BillRunScheduleRegistration {
  const time = settings.scheduledRunTime || DEFAULT_SCHEDULED_RUN_TIME
  return {
    ...COMMON,
    id: billRunScheduleId(scope.organizationId),
    name: 'Billing: scheduled Bill Run',
    description:
      `Real Bill Run every day at ${time} UTC (billing settings). ` +
      'Bills the accounts whose next bill date is due, with catch-up. Turned on and off on the billing settings page.',
    scopeType: 'organization',
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    scheduleValue: dailyCronAt(time),
    targetQueue: BILL_RUN_SCHEDULE_QUEUE,
    targetPayload: { scope: { tenantId: scope.tenantId, organizationId: scope.organizationId } },
    isEnabled: settings.scheduledRunEnabled === true,
  }
}

export function tenantScheduleRegistrations(tenantId: string): TenantScheduleRegistration[] {
  const base = { ...COMMON, scopeType: 'tenant' as const, tenantId, targetPayload: { scope: { tenantId } } }
  return [
    {
      ...base,
      id: tenantScheduleId('reap-stale-runs', tenantId),
      name: 'Billing: stale Bill Run reaper',
      description:
        'Every 15 minutes, all organizations of the tenant: marks Bill Runs stuck in "running" for over an hour as failed, only when no run holds the tenant lock.',
      scheduleValue: REAP_STALE_RUNS_CRON,
      targetQueue: REAP_STALE_RUNS_QUEUE,
    },
    {
      ...base,
      id: tenantScheduleId('reconcile-prepaid', tenantId),
      name: 'Billing: prepaid balance reconciliation',
      description:
        'Every day at 03:30 UTC, all organizations of the tenant: checks each prepaid balance against its ledger and logs drift. Never changes data.',
      scheduleValue: RECONCILE_PREPAID_CRON,
      targetQueue: RECONCILE_PREPAID_QUEUE,
    },
    {
      ...base,
      id: tenantScheduleId('purge-import-files', tenantId),
      name: 'Billing: purge failed payment import files',
      description:
        'Every day at 04:00 UTC, all organizations of the tenant: clears the stored CSV (payer names and bank accounts) of payment imports failed for over 30 days or deleted. Such an import can no longer be retried.',
      scheduleValue: PURGE_IMPORT_FILES_CRON,
      targetQueue: PURGE_IMPORT_FILES_QUEUE,
    },
  ]
}

export function resolveScheduler(container: SchedulerContainer | undefined | null): SchedulerLike | null {
  if (!container || typeof container.hasRegistration !== 'function') return null
  if (!container.hasRegistration('schedulerService')) return null
  const scheduler = container.resolve('schedulerService') as SchedulerLike | undefined
  return scheduler && typeof scheduler.register === 'function' ? scheduler : null
}

export function isSchedulerAvailable(container: SchedulerContainer | undefined | null): boolean {
  return resolveScheduler(container) !== null
}

export type RegisterSchedulesResult = {
  schedulerAvailable: boolean
  registered: BillingScheduleKind[]
  /** `bill-run` when the organization has not opted in and has no row yet. */
  skipped: BillingScheduleKind[]
  failed: Array<{ kind: BillingScheduleKind; error: string }>
}

const KIND_BY_QUEUE: Record<string, BillingScheduleKind> = {
  [BILL_RUN_SCHEDULE_QUEUE]: 'bill-run',
  [REAP_STALE_RUNS_QUEUE]: 'reap-stale-runs',
  [RECONCILE_PREPAID_QUEUE]: 'reconcile-prepaid',
  [PURGE_IMPORT_FILES_QUEUE]: 'purge-import-files',
}

function resolveEventBus(container: SchedulerContainer | undefined | null): EventBusLike | null {
  if (!container || typeof container.hasRegistration !== 'function') return null
  if (!container.hasRegistration('eventBus')) return null
  try {
    const bus = container.resolve('eventBus') as EventBusLike | undefined
    return bus && typeof bus.emitEvent === 'function' ? bus : null
  } catch {
    return null
  }
}

/**
 * Pushes a scheduler row billing just registered into the query index, as
 * the jobs route's CRUD indexer does for rows created in the scheduler UI
 * (`register()` never does). Same payload as the CRUD factory sends;
 * `crudAction` only feeds the index coverage counters. Best effort.
 */
export async function refreshScheduledJobIndex(
  container: SchedulerContainer | undefined | null,
  row: ScheduledJobRow,
  crudAction?: 'created' | 'updated',
): Promise<void> {
  const bus = resolveEventBus(container)
  if (!bus) return
  try {
    await bus.emitEvent('query_index.upsert_one', {
      entityType: SCHEDULED_JOB_INDEX_ENTITY,
      recordId: row.id,
      tenantId: row.tenantId,
      organizationId: row.organizationId ?? null,
      ...(crudAction ? { crudAction } : {}),
    })
  } catch (err) {
    logger.warn('Could not refresh the scheduler query index', { scheduleId: row.id, err })
  }
}

type OrganizationLookup = (container: SchedulerContainer, tenantId: string) => Promise<string[]>

async function organizationIdsOfTenant(container: SchedulerContainer, tenantId: string): Promise<string[]> {
  const { Organization } = await import('@open-mercato/core/modules/directory/data/entities')
  const em = (container.resolve('em') as { fork: () => { find: (...args: unknown[]) => Promise<Array<{ id: string }>> } }).fork()
  const rows = await em.find(Organization, { tenant: tenantId, deletedAt: null }, { fields: ['id'] })
  return rows.map((row) => String(row.id))
}

/**
 * Drops the cached scheduled-jobs list pages that can show this row. With
 * `ENABLE_CRUD_API_CACHE` on, `GET /api/scheduler/jobs` pages are cached
 * until a `scheduler.jobs.*` command invalidates them, which `register()`
 * never does, so the page kept showing the old row (or none). A list page is
 * tagged per viewer organization; a tenant row is listed for every
 * organization of the tenant, so its tags are cleared for each of them.
 * Best effort; a no-op when the cache is off.
 */
export async function invalidateScheduledJobListCache(
  container: SchedulerContainer | undefined | null,
  row: ScheduledJobRow,
  lookupOrganizations: OrganizationLookup = organizationIdsOfTenant,
): Promise<void> {
  if (!container || !isCrudCacheEnabled()) return
  try {
    const organizationIds = row.organizationId
      ? [row.organizationId]
      : await lookupOrganizations(container, row.tenantId).catch(() => [] as string[])
    // invalidateCrudCache always clears the `org:null` collection tag and the row's record tag too.
    const scopes = organizationIds.length ? organizationIds : [null]
    for (const organizationId of scopes) {
      await invalidateCrudCache(
        container as unknown as AwilixContainer,
        SCHEDULED_JOB_CACHE_RESOURCE,
        { id: row.id, organizationId, tenantId: row.tenantId },
        row.tenantId,
        'billing:scheduler-register',
      )
    }
  } catch (err) {
    logger.warn('Could not clear the cached scheduler list', { scheduleId: row.id, err })
  }
}

/** `undefined` when the scheduler cannot tell (no `exists`, or it failed). */
async function rowExists(scheduler: SchedulerLike, scheduleId: string): Promise<boolean | undefined> {
  if (typeof scheduler.exists !== 'function') return undefined
  try {
    return await scheduler.exists(scheduleId)
  } catch {
    return undefined
  }
}

/** Upserts one row, then refreshes the list cache and the query index. Throws when the scheduler refuses it. */
async function registerRow(
  scheduler: SchedulerLike,
  container: SchedulerContainer | undefined | null,
  registration: BillRunScheduleRegistration | TenantScheduleRegistration,
  existed?: boolean,
): Promise<void> {
  const known = existed ?? (await rowExists(scheduler, registration.id))
  await scheduler.register(registration)
  const row: ScheduledJobRow = {
    id: registration.id,
    tenantId: registration.tenantId,
    organizationId: 'organizationId' in registration ? registration.organizationId : null,
  }
  await invalidateScheduledJobListCache(container, row)
  await refreshScheduledJobIndex(container, row, known === undefined ? undefined : known ? 'updated' : 'created')
}

async function registerEach(
  scheduler: SchedulerLike,
  container: SchedulerContainer | undefined | null,
  registrations: Array<BillRunScheduleRegistration | TenantScheduleRegistration>,
  result: RegisterSchedulesResult,
  logScope: Record<string, string>,
  existed?: boolean,
): Promise<void> {
  for (const registration of registrations) {
    const kind = KIND_BY_QUEUE[registration.targetQueue]
    try {
      await registerRow(scheduler, container, registration, existed)
      result.registered.push(kind)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      result.failed.push({ kind, error })
      logger.warn('Could not register a billing schedule', { ...logScope, kind, err })
    }
  }
}

function emptyResult(schedulerAvailable: boolean): RegisterSchedulesResult {
  return { schedulerAvailable, registered: [], skipped: [], failed: [] }
}

/**
 * Creates the tenant's reaper and reconciliation rows if missing and
 * refreshes their cron / target / payload. Never changes their enabled flag.
 * Best effort: failures are reported and logged, never thrown.
 */
export async function registerTenantSchedules(
  container: SchedulerContainer | undefined | null,
  tenantId: string,
): Promise<RegisterSchedulesResult> {
  const scheduler = resolveScheduler(container)
  if (!scheduler) return emptyResult(false)
  const result = emptyResult(true)
  await registerEach(scheduler, container, tenantScheduleRegistrations(tenantId), result, { tenantId })
  return result
}

/**
 * All schedules of one organization: the tenant rows (shared by every
 * organization of the tenant) and the organization's scheduled Bill Run row
 * when it opted in, or when a row already exists (kept in sync with the
 * setting). `tenantRows: false` skips the tenant rows (already done for
 * another organization of the same tenant). Best effort, never throws.
 */
export async function registerBillingSchedules(
  container: SchedulerContainer | undefined | null,
  scope: ScheduleScope,
  settings: ScheduledRunSettings,
  options: { tenantRows?: boolean } = {},
): Promise<RegisterSchedulesResult> {
  const scheduler = resolveScheduler(container)
  if (!scheduler) return emptyResult(false)
  const result = emptyResult(true)
  if (options.tenantRows !== false) {
    await registerEach(scheduler, container, tenantScheduleRegistrations(scope.tenantId), result, { tenantId: scope.tenantId })
  }

  const billRun = billRunScheduleRegistration(scope, settings)
  const existed = await rowExists(scheduler, billRun.id)
  if (billRun.isEnabled || existed === true) {
    await registerEach(scheduler, container, [billRun], result, scope, existed)
  } else {
    result.skipped.push('bill-run')
  }
  return result
}

/**
 * Registers only the organization's scheduled Bill Run row (settings
 * change); a disabled setting with no row creates none. Throws when the scheduler rejects it, so the caller can refuse to
 * save an enabled setting that would never fire.
 */
export async function syncBillRunSchedule(
  container: SchedulerContainer | undefined | null,
  scope: ScheduleScope,
  settings: ScheduledRunSettings,
): Promise<{ schedulerAvailable: boolean }> {
  const scheduler = resolveScheduler(container)
  if (!scheduler) return { schedulerAvailable: false }
  const registration = billRunScheduleRegistration(scope, settings)
  const existed = await rowExists(scheduler, registration.id)
  // Turned off and never turned on: no row to keep in sync.
  if (!registration.isEnabled && existed === false) return { schedulerAvailable: true }
  await registerRow(scheduler, container, registration, existed)
  return { schedulerAvailable: true }
}

export type DirectoryCreatedSource = 'tenant' | 'organization'

/**
 * Tenant id carried by a `directory.tenant.created` (`{ id, tenantId: null }`,
 * the tenant is `id`) or `directory.organization.created`
 * (`{ id, tenantId, organizationId }`) payload. `null` when missing.
 */
export function tenantIdFromDirectoryEvent(
  source: DirectoryCreatedSource,
  payload: { id?: unknown; tenantId?: unknown } | null | undefined,
): string | null {
  const value = source === 'tenant' ? payload?.id : payload?.tenantId
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * Thrown by the directory sync functions below when a row could not be
 * registered or removed, after every row was attempted. The subscribers
 * catch it and retry on billing's own queue (`lib/scheduleSync.ts`); it
 * never reaches the event bus.
 */
export class ScheduleSyncError extends Error {
  readonly failed: Array<{ kind: BillingScheduleKind; error: string }>

  constructor(action: 'register' | 'unregister', scope: string, failed: Array<{ kind: BillingScheduleKind; error: string }>) {
    super(
      `[internal] Billing could not ${action} ${failed.length} schedule(s) for ${scope}: ` +
        failed.map((f) => `${f.kind} (${f.error})`).join(', '),
    )
    this.name = 'ScheduleSyncError'
    this.failed = failed
  }
}

/**
 * Subscriber side of `directory.tenant.created` / `directory.organization.created`:
 * registers the tenant's reaper and reconciliation rows, so a tenant or
 * organization created in the admin UI (no `seedDefaults`, and
 * `onTenantCreated` gets no container) is covered right away. Same code
 * path as setup and the CLI: idempotent, `isEnabled` omitted (an operator's
 * pause is kept). No Bill Run row: that one is opt-in per organization.
 * Every row is attempted; if any failed, one `ScheduleSyncError` is
 * thrown afterwards and the caller retries on the billing schedule-sync
 * queue (`lib/scheduleSync.ts`; re-registering is safe). Setup, the CLI and
 * settings keep the log-and-continue behaviour of `registerTenantSchedules`.
 */
export async function registerSchedulesForCreatedDirectoryRecord(
  container: SchedulerContainer | undefined | null,
  source: DirectoryCreatedSource,
  payload: { id?: unknown; tenantId?: unknown } | null | undefined,
): Promise<RegisterSchedulesResult | null> {
  const tenantId = tenantIdFromDirectoryEvent(source, payload)
  if (!tenantId) return null
  const result = await registerTenantSchedules(container, tenantId)
  if (result.failed.length > 0) throw new ScheduleSyncError('register', `tenant ${tenantId}`, result.failed)
  return result
}

export type UnregisterSchedulesResult = {
  schedulerAvailable: boolean
  removed: BillingScheduleKind[]
  failed: Array<{ kind: BillingScheduleKind; error: string }>
}

/**
 * Removes the query index entry of a row billing just unregistered, as the
 * jobs route's CRUD indexer does on delete. Best effort.
 */
export async function removeScheduledJobFromIndex(
  container: SchedulerContainer | undefined | null,
  row: ScheduledJobRow,
): Promise<void> {
  const bus = resolveEventBus(container)
  if (!bus) return
  try {
    await bus.emitEvent('query_index.delete_one', {
      entityType: SCHEDULED_JOB_INDEX_ENTITY,
      recordId: row.id,
      tenantId: row.tenantId,
      organizationId: row.organizationId ?? null,
    })
  } catch (err) {
    logger.warn('Could not remove a scheduler row from the query index', { scheduleId: row.id, err })
  }
}

/**
 * Unregisters each row (a missing row is fine: `unregister` is a no-op
 * then), then clears the cached scheduled-jobs list pages and the index
 * entry, like after a register. Every row is attempted; failures are
 * collected, not thrown.
 */
async function unregisterRows(
  container: SchedulerContainer | undefined | null,
  rows: Array<{ kind: BillingScheduleKind; row: ScheduledJobRow }>,
): Promise<UnregisterSchedulesResult> {
  const scheduler = resolveScheduler(container)
  if (!scheduler || typeof scheduler.unregister !== 'function') {
    return { schedulerAvailable: false, removed: [], failed: [] }
  }
  const result: UnregisterSchedulesResult = { schedulerAvailable: true, removed: [], failed: [] }
  for (const { kind, row } of rows) {
    try {
      await scheduler.unregister(row.id)
      result.removed.push(kind)
    } catch (err) {
      result.failed.push({ kind, error: err instanceof Error ? err.message : String(err) })
      logger.warn('Could not unregister a billing schedule', { scheduleId: row.id, kind, err })
      continue
    }
    await invalidateScheduledJobListCache(container, row)
    await removeScheduledJobFromIndex(container, row)
  }
  return result
}

/**
 * Subscriber side of `directory.tenant.deleted` / `directory.organization.deleted`
 * (both soft deletes in the directory module):
 *   - tenant (`{ id: <tenant id>, tenantId: null }`): removes the tenant's
 *     reaper and reconciliation rows AND the scheduled Bill Run row of each
 *     of its organizations. Deleting a tenant soft-deletes only the tenant:
 *     its organizations stay and no `organization.deleted` is emitted, so
 *     without this their daily real runs would keep firing;
 *   - organization (`{ id, tenantId, organizationId }`): removes the
 *     organization's scheduled Bill Run row. The tenant rows stay, they
 *     cover the tenant's other organizations.
 * Idempotent (missing rows are fine). Every row is attempted; if any failed,
 * one `ScheduleSyncError` is thrown and the caller retries on the billing
 * schedule-sync queue (`lib/scheduleSync.ts`).
 * Returns `null` for a payload without the needed id.
 */
export async function unregisterSchedulesForDeletedDirectoryRecord(
  container: SchedulerContainer | undefined | null,
  source: DirectoryCreatedSource,
  payload: { id?: unknown; tenantId?: unknown } | null | undefined,
  lookupOrganizations: OrganizationLookup = organizationIdsOfTenant,
): Promise<UnregisterSchedulesResult | null> {
  if (source === 'tenant') {
    const tenantId = tenantIdFromDirectoryEvent('tenant', payload)
    if (!tenantId) return null
    // Every tenant row billing registers (one list: a new kind is removed too).
    const rows: Array<{ kind: BillingScheduleKind; row: ScheduledJobRow }> = tenantScheduleRegistrations(tenantId).map(
      (registration) => ({
        kind: KIND_BY_QUEUE[registration.targetQueue],
        row: { id: registration.id, tenantId, organizationId: null },
      }),
    )
    // A failed lookup must not drop the organizations' rows silently: throw so the caller retries.
    const organizationIds = container && resolveScheduler(container) ? await lookupOrganizations(container, tenantId) : []
    for (const organizationId of organizationIds) {
      rows.push({ kind: 'bill-run', row: { id: billRunScheduleId(organizationId), tenantId, organizationId } })
    }
    const result = await unregisterRows(container, rows)
    if (result.failed.length > 0) throw new ScheduleSyncError('unregister', `tenant ${tenantId}`, result.failed)
    return result
  }
  const organizationId = typeof payload?.id === 'string' && payload.id.trim() ? payload.id.trim() : null
  const tenantId = tenantIdFromDirectoryEvent('organization', payload)
  if (!organizationId || !tenantId) return null
  const result = await unregisterRows(container, [
    { kind: 'bill-run', row: { id: billRunScheduleId(organizationId), tenantId, organizationId } },
  ])
  if (result.failed.length > 0) throw new ScheduleSyncError('unregister', `organization ${organizationId}`, result.failed)
  return result
}
