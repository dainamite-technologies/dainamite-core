import type { EntityManager } from '@mikro-orm/postgresql'
import { CpqSettings } from '../data/entities'
import { CpqCatalogRuleError } from '../services/catalogRuleError'
import type { TenantScope } from '../services/types'
import { STATUS_SCHEDULE_TIME_PATTERN } from '../data/validators'

/**
 * Per-organization CPQ settings (spec 2026-12-10 CPQ dated fulfillment
 * operations, CD1 / CD2 / CD4), plus two opt-ins: activating an order on a
 * day before it was entered, and naming new subscriptions by their code.
 *
 * CPQ keeps its own settings instead of reading billing's: the two packages
 * are joined only by the connector. One row per (tenant, organization),
 * created lazily with the defaults on first read, so every caller can rely
 * on it existing (same approach as billing's `getBillingSettings`).
 */

export { STATUS_SCHEDULE_TIME_PATTERN }

/** Time of the daily status job before settings existed (`15 0 * * *` UTC). */
export const DEFAULT_STATUS_SCHEDULE_TIME = '00:15'

/** How a new subscription is named: by its offering names (default) or by its code. */
export const SUBSCRIPTION_NAMING_MODES = ['lines', 'code'] as const
export type SubscriptionNaming = (typeof SUBSCRIPTION_NAMING_MODES)[number]

export const CPQ_SETTINGS_DEFAULTS = {
  allowFutureProcessingDates: false,
  statusScheduleTime: DEFAULT_STATUS_SCHEDULE_TIME,
  allowActivationBeforeOrderDate: false,
  subscriptionNaming: 'lines' as SubscriptionNaming,
} as const

/** The stored naming mode when it is known, the default otherwise. */
export function effectiveSubscriptionNaming(value: string | null | undefined): SubscriptionNaming {
  return value === 'code' ? 'code' : 'lines'
}

/** Coded refusal of a processing date after today without `allowFutureProcessingDates` (CD2). */
export const FUTURE_PROCESSING_DATE_NOT_ALLOWED = 'cpq.status_schedule.future_not_allowed'

export type CpqSettingsView = {
  id: string
  allowFutureProcessingDates: boolean
  statusScheduleTime: string
  allowActivationBeforeOrderDate: boolean
  subscriptionNaming: SubscriptionNaming
  updatedAt: string | null
}

/** `HH:MM` to a daily cron expression (`'00:15'` gives `'15 0 * * *'`). Throws on a malformed time. */
export function dailyCronAt(time: string): string {
  const trimmed = time.trim()
  const match = STATUS_SCHEDULE_TIME_PATTERN.exec(trimmed)
  if (!match) throw new Error(`Invalid status schedule time "${time}" (expected HH:MM)`)
  return `${Number.parseInt(match[2], 10)} ${Number.parseInt(match[1], 10)} * * *`
}

/** The stored time when it is valid, the default otherwise. */
export function effectiveStatusScheduleTime(value: string | null | undefined): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return STATUS_SCHEDULE_TIME_PATTERN.test(trimmed) ? trimmed : DEFAULT_STATUS_SCHEDULE_TIME
}

/** Today as `YYYY-MM-DD` in UTC (the processing-date bound of CD2). */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/**
 * CD2: an operator-chosen processing date must be on or before today (UTC)
 * unless the organization allows future processing dates. Throws a coded 422
 * (`cpq.status_schedule.future_not_allowed`, params `{ date, today }`).
 */
export function assertProcessingDateAllowed(
  date: string,
  settings: Pick<CpqSettings, 'allowFutureProcessingDates'>,
  today: string = todayUtc(),
): void {
  if (date <= today || settings.allowFutureProcessingDates === true) return
  throw new CpqCatalogRuleError(
    FUTURE_PROCESSING_DATE_NOT_ALLOWED,
    `Processing date ${date} is after today (${today}). Turn on "Allow processing dates after today" in the CPQ settings to use a future date.`,
    422,
    undefined,
    { date, today },
  )
}

export async function getCpqSettings(em: EntityManager, scope: TenantScope): Promise<CpqSettings> {
  const where = { tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null }
  const existing = await em.findOne(CpqSettings, where as never)
  if (existing) return existing
  // Race-safe create: a concurrent first read may insert the same row; the
  // partial unique index makes ours a no-op and we re-read the winner.
  const now = new Date()
  await em.execute(
    `INSERT INTO cpq_settings
       (tenant_id, organization_id, allow_future_processing_dates, status_schedule_time, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, organization_id) WHERE deleted_at IS NULL DO NOTHING`,
    [
      scope.tenantId,
      scope.organizationId,
      CPQ_SETTINGS_DEFAULTS.allowFutureProcessingDates,
      CPQ_SETTINGS_DEFAULTS.statusScheduleTime,
      now,
      now,
    ],
  )
  const created = await em.findOne(CpqSettings, where as never)
  if (!created) throw new Error('CPQ settings could not be initialised')
  return created
}

/** Plain view of the settings: what the API returns and the UI edits. */
export function serializeCpqSettings(settings: CpqSettings): CpqSettingsView {
  const updatedAt = settings.updatedAt instanceof Date ? settings.updatedAt : settings.updatedAt ? new Date(settings.updatedAt) : null
  return {
    id: settings.id,
    allowFutureProcessingDates: settings.allowFutureProcessingDates === true,
    statusScheduleTime: effectiveStatusScheduleTime(settings.statusScheduleTime),
    allowActivationBeforeOrderDate: settings.allowActivationBeforeOrderDate === true,
    subscriptionNaming: effectiveSubscriptionNaming(settings.subscriptionNaming),
    updatedAt: updatedAt && !Number.isNaN(updatedAt.getTime()) ? updatedAt.toISOString() : null,
  }
}
