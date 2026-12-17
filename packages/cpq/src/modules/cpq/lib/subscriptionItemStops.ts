/**
 * Stopped items of a subscription (spec 2026-12-15 iteration 3, C1): the
 * subscription keeps its own status while some items are in grace, suspended
 * or paused, so its header says how many. Pure; takes the item tree of the
 * subscription page (`children`) and the flat list of the customer inventory
 * (`parentItemId`).
 */

export const ITEM_STOP_STATUSES = ['grace', 'suspended', 'paused'] as const
export type ItemStopStatus = (typeof ITEM_STOP_STATUSES)[number]

export type ItemStopCount = { status: ItemStopStatus; count: number; total: number }

type StatusItem = { id: string; status: string; parentItemId?: string | null; children?: readonly StatusItem[] }

/** Items that never run again are not part of the subscription any more. */
const ENDED_STATUSES: ReadonlySet<string> = new Set(['terminated', 'expired', 'superseded', 'cancelled'])

function isStopStatus(status: string): status is ItemStopStatus {
  return (ITEM_STOP_STATUSES as readonly string[]).includes(status)
}

/**
 * One entry per stop status that differs from the subscription's. A child item
 * counts only when its parent is not in the same status, so a bundle stopped as
 * a whole is one item. `total` = the top-level items plus the children counted
 * on their own.
 */
export function subscriptionItemStops(subscriptionStatus: string, items: readonly StatusItem[]): ItemStopCount[] {
  const live = new Map<string, { status: string; parentId: string | null }>()
  const collect = (nodes: readonly StatusItem[], parentId: string | null) => {
    for (const node of nodes) {
      const ended = ENDED_STATUSES.has(node.status)
      if (!ended) live.set(node.id, { status: node.status, parentId: node.parentItemId ?? parentId })
      if (node.children?.length) collect(node.children, node.id)
    }
  }
  collect(items, null)

  const counts = new Map<ItemStopStatus, number>()
  let total = 0
  for (const item of live.values()) {
    // A child whose parent ended (or is not in the list) stands on its own.
    const parent = item.parentId ? live.get(item.parentId) : undefined
    const stopped = isStopStatus(item.status) && item.status !== subscriptionStatus && parent?.status !== item.status
    if (stopped) counts.set(item.status as ItemStopStatus, (counts.get(item.status as ItemStopStatus) ?? 0) + 1)
    if (!parent || stopped) total += 1
  }
  return ITEM_STOP_STATUSES.flatMap((status) => {
    const count = counts.get(status)
    return count ? [{ status, count, total }] : []
  })
}
