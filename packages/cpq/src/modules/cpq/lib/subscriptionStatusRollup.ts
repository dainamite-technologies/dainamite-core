/**
 * The status of a subscription from its items (Walix iteration 6, item 4): a
 * subscription whose items are all suspended is suspended, so the list, its
 * status filter and the header say which customers need attention. Pure.
 *
 * Counted are the live top-level items. A child follows its parent and counts
 * only when the parent ended; a pending item has not started and says nothing.
 * The subscription takes the status in which the most of it still runs:
 * active, else grace (the service is on), else suspended, else paused.
 *
 * Only a subscription that runs or is stopped is touched: `pending` ends with
 * the order activation, and an ended one never comes back.
 */
import type { StatusRowState } from './statusSchedule'

export type RollupItem = Pick<
  StatusRowState,
  'status' | 'statusFromDate' | 'statusToDate' | 'statusChargeBehavior' | 'statusReason' | 'statusReasonCode'
> & { id: string; parentItemId: string | null }

/** Most running first. */
const ROLLUP_ORDER = ['active', 'grace', 'suspended', 'paused'] as const

/** The statuses of a subscription that has started and has not ended. */
export const STARTED_SUBSCRIPTION_STATUSES: readonly string[] = ROLLUP_ORDER

function common<T>(values: readonly T[]): T | null {
  return values.every((value) => value === values[0]) ? values[0] ?? null : null
}

/**
 * The status columns the subscription should have, or null when they stay.
 * `items` are the subscription's live items (ended ones are ignored).
 * A stop starts when the last of its items stopped and ends when the first of
 * them runs again; the charge behaviour and the reason are kept only when the
 * items agree. The subscription's own scheduled changes are not touched.
 */
export function rollUpSubscriptionStatus(sub: StatusRowState, items: readonly RollupItem[]): StatusRowState | null {
  if (!STARTED_SUBSCRIPTION_STATUSES.includes(sub.status)) return null
  const live = items.filter((item) => item.status === 'pending' || STARTED_SUBSCRIPTION_STATUSES.includes(item.status))
  const liveIds = new Set(live.map((item) => item.id))
  const topLevel = live.filter((item) => !item.parentItemId || !liveIds.has(item.parentItemId))
  const status = ROLLUP_ORDER.find((candidate) => topLevel.some((item) => item.status === candidate))
  if (!status || (status === 'active' && sub.status === 'active')) return null

  const deciding = topLevel.filter((item) => item.status === status)
  const fromDates = deciding.flatMap((item) => (item.statusFromDate ? [item.statusFromDate] : [])).sort()
  const toDates = deciding.flatMap((item) => (item.statusToDate ? [item.statusToDate] : [])).sort()
  return {
    ...sub,
    status,
    statusFromDate: fromDates[fromDates.length - 1] ?? null,
    statusToDate: status === 'active' ? null : toDates[0] ?? null,
    statusChargeBehavior: status === 'active' ? null : common(deciding.map((item) => item.statusChargeBehavior)),
    statusReason: common(deciding.map((item) => item.statusReason)),
    statusReasonCode: common(deciding.map((item) => item.statusReasonCode ?? null)),
  }
}
