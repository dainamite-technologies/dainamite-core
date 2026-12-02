import { createHash } from 'node:crypto'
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
 *     reconciliation (daily 03:30 UTC): ONE row per TENANT each
 *     (`scopeType: 'tenant'`); the job covers every organization of the
 *     tenant. Per-tenant rows keep organizations created later (admin UI,
 *     no `seedDefaults`) covered and keep the tenant far below the
 *     scheduler's active-row limit.
 *
 * Re-registration (init, `seed:defaults`, the CLI, a settings save) creates
 * missing rows and refreshes cron / target / payload of existing ones, but
 * never touches the enabled flag of the tenant rows (`isEnabled` omitted:
 * the scheduler keeps the stored flag, new rows start enabled), so an
 * operator who paused them in the scheduler UI keeps that choice.
 *
 * Without `schedulerService` in the container nothing is registered and
 * manual runs keep working.
 */

export const BILL_RUN_SCHEDULE_QUEUE = 'billing-scheduled-bill-run'
export const REAP_STALE_RUNS_QUEUE = 'billing-reap-stale-runs'
export const RECONCILE_PREPAID_QUEUE = 'billing-reconcile-prepaid-balances'

export const DEFAULT_SCHEDULED_RUN_TIME = '02:00'
export const REAP_STALE_RUNS_CRON = '*/15 * * * *'
export const RECONCILE_PREPAID_CRON = '30 3 * * *'

export type BillingScheduleKind = 'bill-run' | 'reap-stale-runs' | 'reconcile-prepaid'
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
}
export type SchedulerContainer = {
  resolve: (name: string) => unknown
  hasRegistration?: (name: string) => boolean
}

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
}

async function registerEach(
  scheduler: SchedulerLike,
  registrations: Array<BillRunScheduleRegistration | TenantScheduleRegistration>,
  result: RegisterSchedulesResult,
  logScope: Record<string, string>,
): Promise<void> {
  for (const registration of registrations) {
    const kind = KIND_BY_QUEUE[registration.targetQueue]
    try {
      await scheduler.register(registration)
      result.registered.push(kind)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      result.failed.push({ kind, error })
      console.warn(`[billing] could not register the ${kind} schedule`, { ...logScope, error })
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
  await registerEach(scheduler, tenantScheduleRegistrations(tenantId), result, { tenantId })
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
    await registerEach(scheduler, tenantScheduleRegistrations(scope.tenantId), result, { tenantId: scope.tenantId })
  }

  const billRun = billRunScheduleRegistration(scope, settings)
  let needed = billRun.isEnabled
  if (!needed && typeof scheduler.exists === 'function') {
    try {
      needed = await scheduler.exists(billRun.id)
    } catch {
      needed = false
    }
  }
  if (needed) await registerEach(scheduler, [billRun], result, scope)
  else result.skipped.push('bill-run')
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
  // Turned off and never turned on: no row to keep in sync.
  if (!registration.isEnabled && typeof scheduler.exists === 'function' && !(await scheduler.exists(registration.id))) {
    return { schedulerAvailable: true }
  }
  await scheduler.register(registration)
  return { schedulerAvailable: true }
}
