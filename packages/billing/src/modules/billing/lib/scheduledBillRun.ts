import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { BillingRun } from '../data/entities'
import { runBillRun, type RunBillRunParams, type RunBillRunResult } from './billRunEngine'
import { getBillingSettings } from './billingSettings'
import { toIsoDate, toUtcMidnight } from './dateOnly'
import { TenantLockBusyError } from './tenantLock'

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
 *      (opt-in; the setting wins over a scheduler row toggled by hand).
 *   2. Idempotent per day: if a scheduled run with today's as-of date already
 *      exists for the organization (a retried or duplicate job), nothing runs.
 *   3. Lock busy (a manual run or another organization of the tenant is
 *      running): wait and retry a few times, then skip. The next day's run
 *      catches up whatever was due.
 */

export type ScheduledRunScope = { tenantId: string; organizationId: string }

export type ScheduledRunOutcome =
  | { status: 'disabled' }
  | { status: 'already_ran'; billRunId: string }
  | { status: 'lock_busy'; attempts: number }
  | { status: 'ran'; billRunId: string; runStatus: string; outcomesCount: number }

export type ScheduledRunDeps = {
  runBillRun?: (em: EntityManager, container: AwilixContainer, params: RunBillRunParams) => Promise<RunBillRunResult>
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
  maxAttempts?: number
  retryDelayMs?: number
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

  const asOfDate = toUtcMidnight((deps.now ?? (() => new Date()))())
  const existing = await em.findOne(BillingRun, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    triggeredBy: 'schedule',
    asOfDate: toIsoDate(asOfDate),
    deletedAt: null,
  } as never)
  if (existing) return { status: 'already_ran', billRunId: existing.id }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const { billRun, outcomes } = await run(em.fork(), container, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        asOfDate,
        triggeredBy: 'schedule',
        mode: 'real',
      })
      return { status: 'ran', billRunId: billRun.id, runStatus: billRun.status, outcomesCount: outcomes.length }
    } catch (err) {
      if (!(err instanceof TenantLockBusyError)) throw err
      if (attempt < maxAttempts) await sleep(retryDelayMs)
    }
  }
  return { status: 'lock_busy', attempts: maxAttempts }
}
