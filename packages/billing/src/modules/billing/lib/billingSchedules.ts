import { createHash } from 'node:crypto'
import { SCHEDULED_RUN_TIME_PATTERN } from '../data/validators'

/**
 * Scheduler entries billing registers per organization (xd-249 Phase 2,
 * decided 2026-12-01). Same pattern as CPQ's daily status job: one row per
 * organization in the optional `scheduler` module, with a stable id so
 * re-registering updates the row instead of adding one.
 *
 *   - Scheduled Bill Run: daily at the organization's `scheduled_run_time`
 *     (UTC). Opt-in: enabled only when `scheduled_run_enabled` is true. The
 *     worker re-reads the setting at run time, so the setting is the source
 *     of truth even if the scheduler row is toggled by hand.
 *   - Stale Bill Run reaper: every 15 minutes, always on.
 *   - Prepaid balance reconciliation: daily at 03:30 UTC, always on
 *     (read-only, logs drift).
 *
 * The scheduler module is optional: without `schedulerService` in the
 * container nothing is registered and manual runs keep working.
 */

export const BILL_RUN_SCHEDULE_QUEUE = 'billing-scheduled-bill-run'
export const REAP_STALE_RUNS_QUEUE = 'billing-reap-stale-runs'
export const RECONCILE_PREPAID_QUEUE = 'billing-reconcile-prepaid-balances'

export const DEFAULT_SCHEDULED_RUN_TIME = '02:00'
export const REAP_STALE_RUNS_CRON = '*/15 * * * *'
export const RECONCILE_PREPAID_CRON = '30 3 * * *'

export type BillingScheduleKind = 'bill-run' | 'reap-stale-runs' | 'reconcile-prepaid'

export type ScheduleScope = { tenantId: string; organizationId: string }

export type ScheduledRunSettings = { scheduledRunEnabled: boolean; scheduledRunTime: string }

export type BillingScheduleRegistration = {
  id: string
  name: string
  description: string
  scopeType: 'organization'
  organizationId: string
  tenantId: string
  scheduleType: 'cron'
  scheduleValue: string
  timezone: 'UTC'
  targetType: 'queue'
  targetQueue: string
  targetPayload: { scope: ScheduleScope }
  sourceType: 'module'
  sourceModule: 'billing'
  isEnabled: boolean
}

type SchedulerLike = { register: (registration: Record<string, unknown>) => Promise<void> }
export type SchedulerContainer = {
  resolve: (name: string) => unknown
  hasRegistration?: (name: string) => boolean
}

/** Stable UUID-shaped id per (kind, organization). */
export function billingScheduleId(kind: BillingScheduleKind, organizationId: string): string {
  const hex = createHash('sha256').update(`billing:${kind}:${organizationId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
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

function baseRegistration(kind: BillingScheduleKind, scope: ScheduleScope) {
  return {
    id: billingScheduleId(kind, scope.organizationId),
    scopeType: 'organization' as const,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    scheduleType: 'cron' as const,
    timezone: 'UTC' as const,
    targetType: 'queue' as const,
    targetPayload: { scope: { tenantId: scope.tenantId, organizationId: scope.organizationId } },
    sourceType: 'module' as const,
    sourceModule: 'billing' as const,
  }
}

export function billRunScheduleRegistration(
  scope: ScheduleScope,
  settings: ScheduledRunSettings,
): BillingScheduleRegistration {
  const time = settings.scheduledRunTime || DEFAULT_SCHEDULED_RUN_TIME
  return {
    ...baseRegistration('bill-run', scope),
    name: 'Billing: scheduled Bill Run',
    description:
      `Real Bill Run every day at ${time} UTC (billing settings). ` +
      'Bills the accounts whose next bill date is due, with catch-up. Enabled from the billing settings page.',
    scheduleValue: dailyCronAt(time),
    targetQueue: BILL_RUN_SCHEDULE_QUEUE,
    isEnabled: settings.scheduledRunEnabled === true,
  }
}

export function maintenanceScheduleRegistrations(scope: ScheduleScope): BillingScheduleRegistration[] {
  return [
    {
      ...baseRegistration('reap-stale-runs', scope),
      name: 'Billing: stale Bill Run reaper',
      description:
        'Every 15 minutes: marks Bill Runs stuck in "running" for over an hour as failed, only when no run holds the tenant lock.',
      scheduleValue: REAP_STALE_RUNS_CRON,
      targetQueue: REAP_STALE_RUNS_QUEUE,
      isEnabled: true,
    },
    {
      ...baseRegistration('reconcile-prepaid', scope),
      name: 'Billing: prepaid balance reconciliation',
      description: 'Every day at 03:30 UTC: checks each prepaid balance against its ledger and logs drift. Never changes data.',
      scheduleValue: RECONCILE_PREPAID_CRON,
      targetQueue: RECONCILE_PREPAID_QUEUE,
      isEnabled: true,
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
  failed: Array<{ kind: BillingScheduleKind; error: string }>
}

const KIND_BY_QUEUE: Record<string, BillingScheduleKind> = {
  [BILL_RUN_SCHEDULE_QUEUE]: 'bill-run',
  [REAP_STALE_RUNS_QUEUE]: 'reap-stale-runs',
  [RECONCILE_PREPAID_QUEUE]: 'reconcile-prepaid',
}

/**
 * Registers (upserts) all three billing schedules of one organization.
 * Best effort: a failing entry is reported and logged, never thrown, so
 * tenant setup and the CLI keep going.
 */
export async function registerBillingSchedules(
  container: SchedulerContainer | undefined | null,
  scope: ScheduleScope,
  settings: ScheduledRunSettings,
): Promise<RegisterSchedulesResult> {
  const scheduler = resolveScheduler(container)
  if (!scheduler) return { schedulerAvailable: false, registered: [], failed: [] }
  const result: RegisterSchedulesResult = { schedulerAvailable: true, registered: [], failed: [] }
  const registrations = [billRunScheduleRegistration(scope, settings), ...maintenanceScheduleRegistrations(scope)]
  for (const registration of registrations) {
    const kind = KIND_BY_QUEUE[registration.targetQueue]
    try {
      await scheduler.register(registration)
      result.registered.push(kind)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      result.failed.push({ kind, error })
      console.warn(`[billing] could not register the ${kind} schedule`, { ...scope, error })
    }
  }
  return result
}

/**
 * Registers only the scheduled Bill Run entry (settings change). Throws when
 * the scheduler rejects it, so the caller can refuse to save an enabled
 * setting that would never fire.
 */
export async function syncBillRunSchedule(
  container: SchedulerContainer | undefined | null,
  scope: ScheduleScope,
  settings: ScheduledRunSettings,
): Promise<{ schedulerAvailable: boolean }> {
  const scheduler = resolveScheduler(container)
  if (!scheduler) return { schedulerAvailable: false }
  await scheduler.register(billRunScheduleRegistration(scope, settings))
  return { schedulerAvailable: true }
}
