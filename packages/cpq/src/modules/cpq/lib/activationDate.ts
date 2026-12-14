import type { EntityManager } from '@mikro-orm/postgresql'
import { CpqCatalogRuleError } from '../services/catalogRuleError'
import type { TenantScope } from '../services/types'
import { getCpqSettings, todayUtc } from './cpqSettings'
import { ACTIVATION_DATE_OUT_OF_RANGE } from './activationDateText'

/**
 * Activation (installation) date of an order (spec 2026-12-10 CPQ dated
 * fulfillment operations, UC-C1, rules 2-3, CD2, CD6).
 *
 * Without a requested date the activation is "now", as before. A requested
 * date must be on or after the order's creation date (UTC), unless the CPQ
 * settings allow `allowActivationBeforeOrderDate` (orders entered after the
 * installation), and on or before today (UTC); a later day needs
 * `allowFutureProcessingDates`. Both refusals are the coded 422
 * `cpq.order.activation_date_out_of_range` with params
 * `{ activationDate, orderDate, today, reason }`, `reason` being
 * `before_order_date` or `after_today`.
 */
export { ACTIVATION_DATE_OUT_OF_RANGE }

export type ActivationDateRefusalReason = 'before_order_date' | 'after_today'

export type ResolvedActivation = {
  /** The activation day, `YYYY-MM-DD` (UTC): the event's `activationDate` and the assets' `purchaseDate`. */
  date: string
  /** The timestamp stamped as `activatedAt`: now for today, midnight UTC of the chosen day otherwise. */
  activatedAt: Date
}

function dayOf(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10)
}

function refusal(
  reason: ActivationDateRefusalReason,
  activationDate: string,
  orderDate: string | null,
  today: string,
): CpqCatalogRuleError {
  const message = reason === 'before_order_date'
    ? `Activation date ${activationDate} is before the order date (${orderDate}).`
    : `Activation date ${activationDate} is after today (${today}). Turn on "Allow processing dates after today" in the CPQ settings to use a future date.`
  return new CpqCatalogRuleError(ACTIVATION_DATE_OUT_OF_RANGE, message, 422, undefined, {
    activationDate,
    ...(orderDate ? { orderDate } : {}),
    today,
    reason,
  })
}

export async function resolveActivationDate(
  em: EntityManager,
  scope: TenantScope,
  input: { requested?: string | null; orderCreatedAt?: Date | string | null },
  now: Date = new Date(),
): Promise<ResolvedActivation> {
  const today = todayUtc(now)
  const requested = input.requested?.trim()
  if (!requested) return { date: today, activatedAt: now }
  const orderDate = dayOf(input.orderCreatedAt)
  if (orderDate && requested < orderDate) {
    const settings = await getCpqSettings(em, scope)
    if (settings.allowActivationBeforeOrderDate !== true) throw refusal('before_order_date', requested, orderDate, today)
  }
  if (requested > today) {
    const settings = await getCpqSettings(em, scope)
    if (settings.allowFutureProcessingDates !== true) throw refusal('after_today', requested, orderDate, today)
  }
  return {
    date: requested,
    activatedAt: requested === today ? now : new Date(`${requested}T00:00:00.000Z`),
  }
}
