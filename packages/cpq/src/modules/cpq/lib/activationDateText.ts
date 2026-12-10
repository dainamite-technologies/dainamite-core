/**
 * Operator text for the order activation date (spec 2026-12-10 CPQ dated
 * fulfillment operations, UC-C1). Pure (no server imports), so the order page
 * and the server share the refusal code.
 */
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'

/** Coded 422 of an activation date before the order date, or after today without `allowFutureProcessingDates`. */
export const ACTIVATION_DATE_OUT_OF_RANGE = 'cpq.order.activation_date_out_of_range'

type ActivationRefusalBody = {
  code?: unknown
  params?: { reason?: unknown; orderDate?: unknown; today?: unknown } | null
}

/**
 * The translated refusal of an activation date, or null when the body is not
 * that refusal (the caller shows its generic error text then).
 */
export function activationDateErrorText(
  t: TranslateFn,
  body: unknown,
  formatDay: (day: string) => string,
): string | null {
  if (!body || typeof body !== 'object') return null
  const { code, params } = body as ActivationRefusalBody
  if (code !== ACTIVATION_DATE_OUT_OF_RANGE) return null
  const day = (value: unknown) => (typeof value === 'string' && value ? formatDay(value) : '')
  if (params?.reason === 'before_order_date') {
    return t('cpq.orders.activate.errors.beforeOrderDate', 'The activation date cannot be before the order date ({orderDate}).', {
      orderDate: day(params.orderDate),
    })
  }
  return t('cpq.orders.activate.errors.afterToday', 'The activation date cannot be after today ({today}). An administrator can allow future dates in the CPQ settings.', {
    today: day(params?.today),
  })
}
