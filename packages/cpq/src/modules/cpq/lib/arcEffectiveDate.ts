import type { EntityManager } from '@mikro-orm/postgresql'
import { CpqCatalogRuleError } from '../services/catalogRuleError'
import type { TenantScope } from '../services/types'
import { getCpqSettings, todayUtc } from './cpqSettings'
import { ARC_EFFECTIVE_DATE_OUT_OF_RANGE, type ArcEffectiveDateRefusalReason } from './arcEffectiveDateText'

/**
 * Effective date of an amendment (spec 2026-12-10 CPQ dated fulfillment
 * operations, UC-C5, rules 10-11, CD2, CD3).
 *
 * Without a date the amendment takes effect when its order is activated, as
 * before. A chosen date must be:
 *   - on or after the processing date: today (UTC), or the order's activation
 *     date when that is a later day (CD3, no backdating);
 *   - on or before today, unless the CPQ settings allow future processing
 *     dates (CD2);
 *   - on or after the start date of every target subscription (CD3: CPQ
 *     subscription items carry no start date of their own; the subscription's
 *     start is the start of the items sold with it).
 * Every refusal is the coded 422 `cpq.arc.effective_date_out_of_range` with
 * params `{ effectiveDate, reason, ... }`.
 */
export { ARC_EFFECTIVE_DATE_OUT_OF_RANGE }

export type EffectiveDateSubscription = {
  id: string
  code: string
  startDate?: Date | string | null
}

function dayOf(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10)
}

function refusal(
  reason: ArcEffectiveDateRefusalReason,
  message: string,
  params: Record<string, string>,
): CpqCatalogRuleError {
  return new CpqCatalogRuleError(ARC_EFFECTIVE_DATE_OUT_OF_RANGE, message, 422, undefined, { ...params, reason })
}

/**
 * Checks a chosen amend effective date (CD2, CD3). `processingDate` is the
 * order's activation day when known (activation), otherwise today.
 * The settings are read only for a day after today.
 */
export async function assertAmendEffectiveDateAllowed(
  em: EntityManager,
  scope: TenantScope,
  input: {
    effectiveDate: string
    processingDate?: string | null
    subscriptions?: ReadonlyArray<EffectiveDateSubscription>
  },
  now: Date = new Date(),
): Promise<void> {
  const { effectiveDate } = input
  const today = todayUtc(now)
  const processingDate = input.processingDate && input.processingDate > today ? input.processingDate : today
  if (effectiveDate < processingDate) {
    throw refusal(
      'before_processing_date',
      `Effective date ${effectiveDate} is before the processing date (${processingDate}). An amendment cannot be backdated.`,
      { effectiveDate, processingDate, today },
    )
  }
  for (const subscription of input.subscriptions ?? []) {
    const start = dayOf(subscription.startDate)
    if (start && effectiveDate < start) {
      throw refusal(
        'before_subscription_start',
        `Effective date ${effectiveDate} is before the start of subscription ${subscription.code} (${start}).`,
        { effectiveDate, subscriptionId: subscription.id, subscriptionCode: subscription.code, subscriptionStartDate: start, today },
      )
    }
  }
  if (effectiveDate > today) {
    const settings = await getCpqSettings(em, scope)
    if (settings.allowFutureProcessingDates !== true) {
      throw refusal(
        'after_today',
        `Effective date ${effectiveDate} is after today (${today}). Turn on "Allow processing dates after today" in the CPQ settings to use a future date.`,
        { effectiveDate, today },
      )
    }
  }
}

/**
 * The `effectiveAt` of the amendment's change log: now without a date or for
 * today, midnight UTC of the chosen day otherwise (same rule as `activatedAt`).
 */
export function amendEffectiveAt(effectiveDate: string | null | undefined, now: Date = new Date()): Date {
  const day = dayOf(effectiveDate ?? null)
  if (!day || day === todayUtc(now)) return now
  return new Date(`${day}T00:00:00.000Z`)
}

/** A stored `date` column (string or Date) as `YYYY-MM-DD`, or null. */
export function effectiveDateOf(value: Date | string | null | undefined): string | null {
  return dayOf(value)
}
