/**
 * Operator text for the amend effective date (spec 2026-12-10 CPQ dated
 * fulfillment operations, UC-C5, CD3). Pure (no server imports), so the quote
 * drawer, the order page and the server share the refusal code.
 */
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'

/** Coded 422 of an amend effective date outside its bounds (CD2, CD3). */
export const ARC_EFFECTIVE_DATE_OUT_OF_RANGE = 'cpq.arc.effective_date_out_of_range'

/**
 * - `before_processing_date`: before today (or before a future activation date): no backdating.
 * - `after_today`: after today while future processing dates are off.
 * - `before_subscription_start`: before the start date of a target subscription.
 */
export type ArcEffectiveDateRefusalReason = 'before_processing_date' | 'after_today' | 'before_subscription_start'

type ArcEffectiveDateRefusalBody = {
  code?: unknown
  params?: {
    reason?: unknown
    processingDate?: unknown
    today?: unknown
    subscriptionStartDate?: unknown
    subscriptionCode?: unknown
  } | null
}

/**
 * The translated refusal of an amend effective date, or null when the body is
 * not that refusal (the caller shows its generic error text then).
 */
export function arcEffectiveDateErrorText(
  t: TranslateFn,
  body: unknown,
  formatDay: (day: string) => string,
): string | null {
  if (!body || typeof body !== 'object') return null
  const { code, params } = body as ArcEffectiveDateRefusalBody
  if (code !== ARC_EFFECTIVE_DATE_OUT_OF_RANGE) return null
  const day = (value: unknown) => (typeof value === 'string' && value ? formatDay(value) : '')
  if (params?.reason === 'before_processing_date') {
    return t('cpq.arc.effectiveDate.errors.beforeProcessingDate', 'The effective date cannot be before {processingDate}: an amendment cannot be backdated.', {
      processingDate: day(params.processingDate),
    })
  }
  if (params?.reason === 'before_subscription_start') {
    return t('cpq.arc.effectiveDate.errors.beforeSubscriptionStart', 'The effective date cannot be before the start of subscription {subscription} ({startDate}).', {
      subscription: typeof params.subscriptionCode === 'string' ? params.subscriptionCode : '',
      startDate: day(params.subscriptionStartDate),
    })
  }
  return t('cpq.arc.effectiveDate.errors.afterToday', 'The effective date cannot be after today ({today}). An administrator can allow future dates in the CPQ settings.', {
    today: day(params?.today),
  })
}
