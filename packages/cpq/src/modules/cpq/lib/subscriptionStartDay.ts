/**
 * The day a subscription started, as `YYYY-MM-DD`, for display only.
 *
 * A subscription sold without a service start date (no start on its quote
 * lines) has no `startDate`; it started when it was first activated, so the
 * Start Date shown falls back to the activation day. The stored `startDate`
 * stays empty on purpose: rules such as the ARC `before_subscription_start`
 * check read it, and server-side sorting and filtering use the stored column.
 *
 * Days are UTC, like every CPQ date column and the activation day
 * (`lib/activationDate.ts`). Returns null when neither value is a valid date.
 */
export type SubscriptionStartDaySource = {
  startDate?: string | Date | null
  activatedAt?: string | Date | null
}

function utcDay(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
    const parsed = new Date(trimmed)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10)
  }
  return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10)
}

export function subscriptionStartDay(sub: SubscriptionStartDaySource): string | null {
  return utcDay(sub.startDate) ?? utcDay(sub.activatedAt)
}
