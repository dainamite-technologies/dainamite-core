import { toIsoDate } from './orderSetupResolution'

/**
 * Earliest activation date of an ARC order — spec
 * `2026-11-16-billing-operator-polish-and-bill-cycle-day` Part 2, 6c / D11.
 * Pure.
 *
 * A `cancel` order, and an `amend` order without an operator-chosen effective
 * date, take effect the moment they are activated; a dated amendment takes
 * effect on its `effectiveDate` (spec `2026-12-10-cpq-dated-fulfillment-operations`
 * UC-C5, CA2: the guard compares that date instead of today). Either way it
 * may take effect once billing of EVERY target subscription has begun: per subscription, the EARLIEST
 * `billStartDate` among its billing items; across subscriptions, the latest
 * of those. Items considered are:
 *   - active (`isActive`), and
 *   - not already ended before they start (`billEndDate < billStartDate`:
 *     "cancelled before start" — they never bill).
 * A future-dated item (e.g. an upsell starting next term) does not block:
 * the subscribers end not-yet-started items at `billStartDate − 1`, so it
 * simply never bills.
 *
 * Renewals and new-business orders have no constraint (`null`).
 */

/** Quote types whose activation ends existing billing items. */
const CONSTRAINED_QUOTE_TYPES = new Set(['amend', 'cancel'])

export function isActivationConstrained(quoteType: string): boolean {
  return CONSTRAINED_QUOTE_TYPES.has(quoteType)
}

export type ActivationBillingItem = {
  subscriptionId?: string | null
  description: string
  billStartDate: Date | string
  billEndDate?: Date | string | null
  isActive: boolean
}

export type EarliestActivation = {
  /** YYYY-MM-DD */
  date: string
  subscriptionId: string
  itemDescription: string
}

export function computeEarliestActivation(
  quoteType: string,
  items: ActivationBillingItem[],
): EarliestActivation | null {
  if (!isActivationConstrained(quoteType)) return null
  // Billing start of each subscription = its earliest item start.
  const firstStartBySubscription = new Map<string, EarliestActivation>()
  for (const item of items) {
    if (!item.isActive || !item.subscriptionId) continue
    const start = toIsoDate(item.billStartDate)
    if (!start) continue
    const end = toIsoDate(item.billEndDate)
    if (end && end < start) continue
    const current = firstStartBySubscription.get(item.subscriptionId)
    if (!current || start < current.date) {
      firstStartBySubscription.set(item.subscriptionId, {
        date: start,
        subscriptionId: item.subscriptionId,
        itemDescription: item.description,
      })
    }
  }
  // The order waits for the subscription whose billing starts last.
  let latest: EarliestActivation | null = null
  for (const candidate of firstStartBySubscription.values()) {
    if (!latest || candidate.date > latest.date) latest = candidate
  }
  return latest
}

/**
 * Taking effect on `day` (YYYY-MM-DD: today, or a dated amendment's effective
 * date) is blocked when it is before the earliest date.
 */
export function isActivationBlocked(earliest: EarliestActivation | null, day: string): boolean {
  return earliest !== null && day < earliest.date
}

/** Order statuses that can still be activated. */
const ACTIVATABLE_ORDER_STATUSES = new Set(['draft', 'pending_activation'])

/**
 * The date the Billing tab warns about: the earliest activation date while
 * the order can still be activated and the guard would block it; `null`
 * (no callout) otherwise. Same day as the guard (CA2): a dated amendment is
 * compared on its `effectiveDate`, a cancel and an undated amendment on today.
 */
export function activationHintDate(
  view: { orderStatus: string; earliestActivationDate: string | null; effectiveDate?: string | null },
  today: string,
): string | null {
  if (!ACTIVATABLE_ORDER_STATUSES.has(view.orderStatus)) return null
  const earliest = view.earliestActivationDate
  if (!earliest) return null
  const day = view.effectiveDate ?? today
  return day < earliest ? earliest : null
}
