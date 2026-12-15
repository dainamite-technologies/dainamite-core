import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { BillingRun } from '../data/entities'
import { BillRunSkippedError, runBillRun, type RunBillRunParams, type RunBillRunResult } from './billRunEngine'
import { getBillingSettings } from './billingSettings'
import { toIsoDate, toUtcMidnight } from './dateOnly'
import { TenantLockBusyError } from './tenantLock'
import { runFundingCheck, type FundingCheckResult } from './fundingState'

/**
 * Scheduled Bill Run (xd-249 Phase 2, decided 2026-12-01).
 *
 * The scheduler enqueues one job per organization per day. This runs a REAL
 * Bill Run with `triggeredBy: 'schedule'` through the same engine and tenant
 * advisory lock as a manual run, so a scheduled and a manual run can never
 * overlap. The engine bills only accounts whose `next_bill_date` is due and
 * catches up (capped), like any run (D11).
 *
 * Guards, in order:
 *   1. The organization's `scheduled_run_enabled` must be true at run time
 *      (opt-in; the setting wins over a scheduler row toggled by hand), and
 *      neither the organization nor its tenant may be deleted (a row left
 *      behind, e.g. re-registered by hand, never bills a deleted tenant).
 *   2. Idempotent per day: if a scheduled run with today's as-of date already
 *      exists for the organization (a retried or duplicate job, a CLI
 *      `--run`), nothing runs. Checked as a `precheck` INSIDE the run's lock
 *      transaction, on every attempt: a check before the lock would let a
 *      duplicate job wait for a run in flight and then bill a second time.
 *      A run of the day that ended `failed` (or died while `running`) does
 *      not count, so the queue retry bills what it left due.
 *   3. Lock busy (a manual run or another organization of the tenant is
 *      running): retry a few times in place; the worker then re-queues the
 *      job every 15 minutes for up to 4 hours after the first attempt
 *      (`handleScheduledRunJob`), and when it still cannot run, notifies the
 *      users who can trigger runs and logs it. The next day's run catches
 *      up whatever was due.
 *
 * Funding check (spec 2026-12-10, BD9, UC-B3): after the run's closes, the
 * same job runs the organization's funding check for the same day (a no-op
 * in `off` mode), so a close always comes before the lapse it may avoid. It
 * also runs when the day's run already happened (a retried job), since the
 * check is idempotent. A failing check is logged and never fails the run.
 */

export type ScheduledRunScope = { tenantId: string; organizationId: string }

export type ScheduledRunOutcome =
  | { status: 'disabled' }
  | { status: 'scope_deleted' }
  | { status: 'already_ran'; billRunId: string; funding?: FundingCheckResult }
  | { status: 'lock_busy'; attempts: number }
  | { status: 'ran'; billRunId: string; runStatus: string; outcomesCount: number; funding?: FundingCheckResult }

export type ScheduledRunDeps = {
  runBillRun?: (em: EntityManager, container: AwilixContainer, params: RunBillRunParams) => Promise<RunBillRunResult>
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
  maxAttempts?: number
  retryDelayMs?: number
  /** Bill as of this day instead of today (a re-queued job keeps its original day). */
  asOfDate?: Date
  /** Whether the organization and its tenant still exist (not soft-deleted). */
  isScopeLive?: (em: EntityManager, scope: ScheduledRunScope) => Promise<boolean>
  /** BD9: the funding check run after the closes (default `runFundingCheck`). */
  fundingCheck?: (em: EntityManager, scope: ScheduledRunScope, asOfDate: string) => Promise<FundingCheckResult>
}

/**
 * BD9: the last step of the scheduled run. Never throws: the run already
 * committed. Returns `{ funding }` only when the check ran in `reserve` mode,
 * so an `off` organization's outcome is exactly as before.
 */
async function fundingCheckAfterRun(
  em: EntityManager,
  container: AwilixContainer,
  scope: ScheduledRunScope,
  asOfDate: Date,
  deps: ScheduledRunDeps,
): Promise<{ funding?: FundingCheckResult }> {
  const check =
    deps.fundingCheck ??
    ((checkEm: EntityManager, checkScope: ScheduledRunScope, day: string) =>
      // The run's own as-of day: the scheduler picked it, so no future-date check applies.
      // `cache`: a changed funding state clears the cached account list pages.
      runFundingCheck(checkEm, checkScope, { asOfDate: day, now: toUtcMidnight(day), cache: container }))
  try {
    const funding = await check(em.fork(), scope, toIsoDate(asOfDate))
    return funding.mode === 'reserve' ? { funding } : {}
  } catch (err) {
    console.error('[billing] funding check after the scheduled Bill Run failed', scope, err)
    return {}
  }
}

/**
 * The organization exists, is not deleted, and belongs to the tenant, which
 * is not deleted. `isActive` is deliberately not checked: deactivating an
 * organization is not deleting it, and its opted-in run keeps billing its
 * live subscriptions. (`mercato billing schedule` registers rows only for
 * active organizations, so a deactivated one gets no NEW row.)
 */
export async function scheduledScopeIsLive(em: EntityManager, scope: ScheduledRunScope): Promise<boolean> {
  const { Organization } = await import('@open-mercato/core/modules/directory/data/entities')
  const org = await em.findOne(Organization, {
    id: scope.organizationId,
    deletedAt: null,
    tenant: { id: scope.tenantId, deletedAt: null },
  } as never)
  return Boolean(org)
}

export const SCHEDULED_RUN_MAX_ATTEMPTS = 5
export const SCHEDULED_RUN_RETRY_DELAY_MS = 60_000

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Reads the tenant / organization of a scheduler-dispatched job payload. */
export function resolveJobScope(payload: unknown): ScheduledRunScope | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const scope = (record.scope && typeof record.scope === 'object' ? record.scope : record) as Record<string, unknown>
  const tenantId = typeof scope.tenantId === 'string' && scope.tenantId ? scope.tenantId : null
  const organizationId = typeof scope.organizationId === 'string' && scope.organizationId ? scope.organizationId : null
  return tenantId && organizationId ? { tenantId, organizationId } : null
}

/**
 * Scope of a tenant-level maintenance job (reaper, reconciliation): the
 * tenant, plus the organization when the job carries one (older per-org
 * rows, manual enqueues). Null when there is no tenant.
 */
export function resolveTenantJobScope(payload: unknown): { tenantId: string; organizationId: string | null } | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const scope = (record.scope && typeof record.scope === 'object' ? record.scope : record) as Record<string, unknown>
  const tenantId = typeof scope.tenantId === 'string' && scope.tenantId ? scope.tenantId : null
  if (!tenantId) return null
  const organizationId = typeof scope.organizationId === 'string' && scope.organizationId ? scope.organizationId : null
  return { tenantId, organizationId }
}

export async function runScheduledBillRun(
  em: EntityManager,
  container: AwilixContainer,
  scope: ScheduledRunScope,
  deps: ScheduledRunDeps = {},
): Promise<ScheduledRunOutcome> {
  const run = deps.runBillRun ?? runBillRun
  const sleep = deps.sleep ?? defaultSleep
  const maxAttempts = Math.max(1, deps.maxAttempts ?? SCHEDULED_RUN_MAX_ATTEMPTS)
  const retryDelayMs = deps.retryDelayMs ?? SCHEDULED_RUN_RETRY_DELAY_MS

  const settings = await getBillingSettings(em, scope)
  if (settings.scheduledRunEnabled !== true) return { status: 'disabled' }
  if (!(await (deps.isScopeLive ?? scheduledScopeIsLive)(em, scope))) return { status: 'scope_deleted' }

  const asOfDate = toUtcMidnight(deps.asOfDate ?? (deps.now ?? (() => new Date()))())
  const precheck = async (tem: EntityManager): Promise<void> => {
    const existing = await findScheduledRunForDay(tem, scope, asOfDate)
    if (existing) throw new BillRunSkippedError('already_ran', existing.id)
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const { billRun, outcomes } = await run(em.fork(), container, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        asOfDate,
        triggeredBy: 'schedule',
        mode: 'real',
        precheck,
      })
      const funding = await fundingCheckAfterRun(em, container, scope, asOfDate, deps)
      return { status: 'ran', billRunId: billRun.id, runStatus: billRun.status, outcomesCount: outcomes.length, ...funding }
    } catch (err) {
      if (err instanceof BillRunSkippedError && err.reason === 'already_ran') {
        const funding = await fundingCheckAfterRun(em, container, scope, asOfDate, deps)
        return { status: 'already_ran', billRunId: err.existingRunId ?? '', ...funding }
      }
      if (!(err instanceof TenantLockBusyError)) throw err
      if (attempt < maxAttempts) await sleep(retryDelayMs)
    }
  }
  return { status: 'lock_busy', attempts: maxAttempts }
}

/**
 * A scheduled run of this organization with this as-of day that finished
 * (any mode, not deleted). A `failed` run, and a `running` one seen under the
 * lock (its process died), do not count: the retry bills what they left due.
 * That is safe because every chunk they committed already advanced its
 * accounts' next bill date.
 */
export async function findScheduledRunForDay(
  em: EntityManager,
  scope: ScheduledRunScope,
  asOfDate: Date,
): Promise<BillingRun | null> {
  return em.findOne(BillingRun, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    triggeredBy: 'schedule',
    asOfDate: toIsoDate(asOfDate),
    status: { $nin: ['failed', 'running'] },
    deletedAt: null,
  } as never)
}

// ─── Job handling: re-queue on a busy lock, then notify ──────────

export const SCHEDULED_RUN_REQUEUE_DELAY_MS = 15 * 60_000
export const SCHEDULED_RUN_GIVE_UP_AFTER_MS = 4 * 60 * 60_000
/** In-place attempts per job before re-queueing (another organization's run is usually short). */
export const SCHEDULED_JOB_IN_PLACE_ATTEMPTS = 3
export const SCHEDULED_JOB_IN_PLACE_DELAY_MS = 20_000

export const SCHEDULED_RUN_SKIPPED_NOTIFICATION = 'billing.scheduled_run.skipped'
/** Users who can start a real run get the notification. */
export const SCHEDULED_RUN_NOTIFY_FEATURE = 'billing.run.trigger'

export type ScheduledRunRetryState = { firstAttemptAt: string; asOfDate: string; attempt: number }

export type ScheduledJobPorts = {
  /** Enqueue the job again on the scheduled-run queue after `delayMs`. */
  requeue: (payload: Record<string, unknown>, delayMs: number) => Promise<void>
  /** Core notification service (`createForFeature`), or null when unavailable. */
  notifications: { createForFeature(input: Record<string, unknown>, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown> } | null
}

export type ScheduledJobResult =
  | ScheduledRunOutcome
  | { status: 'no_scope' }
  | { status: 'requeued'; attempt: number; delayMs: number }
  | { status: 'gave_up'; attempts: number; asOfDate: string; notified: boolean }

export function readRetryState(payload: unknown): ScheduledRunRetryState | null {
  if (!payload || typeof payload !== 'object') return null
  const retry = (payload as Record<string, unknown>).retry
  if (!retry || typeof retry !== 'object') return null
  const record = retry as Record<string, unknown>
  const firstAttemptAt = typeof record.firstAttemptAt === 'string' ? record.firstAttemptAt : null
  const asOfDate = typeof record.asOfDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(record.asOfDate) ? record.asOfDate : null
  const attempt = typeof record.attempt === 'number' && Number.isInteger(record.attempt) && record.attempt > 0 ? record.attempt : null
  if (!firstAttemptAt || Number.isNaN(Date.parse(firstAttemptAt)) || !asOfDate || !attempt) return null
  return { firstAttemptAt, asOfDate, attempt }
}

/** The in-app notification for a scheduled run that never got the lock (pure). */
export function scheduledRunSkippedNotification(scope: ScheduledRunScope, asOfDate: string): Record<string, unknown> {
  const linkHref = '/backend/billing/runs'
  const titleKey = 'billing.notifications.scheduledRunSkipped.title'
  const bodyKey = 'billing.notifications.scheduledRunSkipped.body'
  return {
    requiredFeature: SCHEDULED_RUN_NOTIFY_FEATURE,
    // Only users of the organization whose run was skipped: core fans out to the
    // whole tenant unless this is set.
    restrictRecipientsToOrganization: true,
    type: SCHEDULED_RUN_SKIPPED_NOTIFICATION,
    titleKey,
    bodyKey,
    title: titleKey,
    body: bodyKey,
    bodyVariables: { date: asOfDate },
    icon: 'alert-triangle',
    severity: 'warning',
    sourceModule: 'billing',
    linkHref,
    actions: [{ id: 'view', label: 'common.view', labelKey: 'common.view', variant: 'outline', href: linkHref, icon: 'external-link' }],
    groupKey: `billing:scheduled_run_skipped:${scope.organizationId}:${asOfDate}`,
  }
}

/**
 * One scheduled-run job. Runs the scheduled Bill Run; on a busy tenant lock
 * re-queues itself every 15 minutes (same day, same once-per-day check under
 * the lock) until 4 hours after its first attempt, then notifies and logs.
 */
export async function handleScheduledRunJob(
  em: EntityManager,
  container: AwilixContainer,
  payload: unknown,
  ports: ScheduledJobPorts,
  deps: ScheduledRunDeps = {},
): Promise<ScheduledJobResult> {
  const scope = resolveJobScope(payload)
  if (!scope) return { status: 'no_scope' }
  const now = (deps.now ?? (() => new Date()))()
  const retry = readRetryState(payload)
  const firstAttemptAt = retry?.firstAttemptAt ?? now.toISOString()
  const asOfDate = retry?.asOfDate ?? toIsoDate(now)
  const attempt = retry?.attempt ?? 1

  const outcome = await runScheduledBillRun(em, container, scope, {
    maxAttempts: SCHEDULED_JOB_IN_PLACE_ATTEMPTS,
    retryDelayMs: SCHEDULED_JOB_IN_PLACE_DELAY_MS,
    ...deps,
    asOfDate: toUtcMidnight(asOfDate),
  })
  if (outcome.status !== 'lock_busy') return outcome

  const elapsed = now.getTime() - Date.parse(firstAttemptAt)
  if (elapsed + SCHEDULED_RUN_REQUEUE_DELAY_MS <= SCHEDULED_RUN_GIVE_UP_AFTER_MS) {
    try {
      await ports.requeue(
        { scope, retry: { firstAttemptAt, asOfDate, attempt: attempt + 1 } },
        SCHEDULED_RUN_REQUEUE_DELAY_MS,
      )
      console.warn('[billing/scheduled-run] tenant lock busy, job re-queued', { ...scope, asOfDate, attempt })
      return { status: 'requeued', attempt: attempt + 1, delayMs: SCHEDULED_RUN_REQUEUE_DELAY_MS }
    } catch (err) {
      console.error('[billing/scheduled-run] could not re-queue the job', {
        ...scope,
        asOfDate,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  console.error('[billing/scheduled-run] scheduled Bill Run did not run: another Bill Run held the tenant lock', {
    ...scope,
    asOfDate,
    attempts: attempt,
    firstAttemptAt,
  })
  let notified = false
  if (ports.notifications) {
    try {
      await ports.notifications.createForFeature(scheduledRunSkippedNotification(scope, asOfDate), {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      notified = true
    } catch (err) {
      console.warn('[billing/scheduled-run] could not send the skipped-run notification', err instanceof Error ? err.message : err)
    }
  }
  return { status: 'gave_up', attempts: attempt, asOfDate, notified }
}
