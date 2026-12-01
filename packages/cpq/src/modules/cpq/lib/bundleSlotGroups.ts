/**
 * Required slot groups of a bundle specification (XD-223 V-OFF-8). Pure: the
 * bundle service loads slots and components and calls these, so the same
 * judgement runs on the stored state and on the state a write would leave.
 */

/** The fields that put bundle slots in their canonical order. */
export type SlotOrderShape = {
  id: string
  sortOrder?: number | null
  createdAt?: Date | null
}

/** The slot fields that decide whether a component group is required. */
export type SlotGroupShape = SlotOrderShape & {
  componentGroup: string
  cardinalityMin: number
}

/**
 * Canonical slot order: `sortOrder`, then `createdAt`, then `id`. Every place
 * that derives a group's minimum from "its first slot" uses it, so the answer
 * never depends on the row order a query happens to return (data written
 * around V-SLOT-3, e.g. the Puffin seeds, mixes minimums within a group).
 */
export const SLOT_ORDER_BY = { sortOrder: 'asc', createdAt: 'asc', id: 'asc' } as const

export function compareSlotOrder(a: SlotOrderShape, b: SlotOrderShape): number {
  const bySort = (a.sortOrder ?? 0) - (b.sortOrder ?? 0)
  if (bySort !== 0) return bySort
  const byCreated = (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0)
  if (byCreated !== 0) return byCreated
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** A copy of `slots` in canonical order. */
export function orderSlots<T extends SlotOrderShape>(slots: readonly T[]): T[] {
  return [...slots].sort(compareSlotOrder)
}

/**
 * The required groups (`cardinalityMin >= 1`) that have no component in any
 * of their slots. `slots` are the live, active slots of the specification;
 * `componentSlotIds` the slot ids of the offering's live, active components.
 *
 * XD-223 defines cardinality per component group and V-SLOT-3 keeps it
 * identical across the group's slots, so a group's minimum is read from its
 * first slot in canonical order (`compareSlotOrder`), as the quote-time check
 * (V-QBUN-1) does. The input order does not matter.
 */
export function missingRequiredSlotGroups(
  slots: readonly SlotGroupShape[],
  componentSlotIds: ReadonlySet<string>,
): string[] {
  const groups = new Map<string, { min: number; slotIds: string[] }>()
  for (const slot of orderSlots(slots)) {
    const group = groups.get(slot.componentGroup)
    if (group) group.slotIds.push(slot.id)
    else groups.set(slot.componentGroup, { min: slot.cardinalityMin, slotIds: [slot.id] })
  }
  const missing: string[] = []
  for (const [name, group] of groups) {
    if (group.min > 0 && !group.slotIds.some((id) => componentSlotIds.has(id))) missing.push(name)
  }
  return missing
}

/**
 * The required groups a change would newly leave without a component: missing
 * after the change but not before. Groups already missing on stored data
 * (written around the rules, e.g. by seeds) do not block unrelated edits.
 */
export function newlyMissingRequiredSlotGroups(
  before: { slots: readonly SlotGroupShape[]; componentSlotIds: ReadonlySet<string> },
  after: { slots: readonly SlotGroupShape[]; componentSlotIds: ReadonlySet<string> },
): string[] {
  const already = new Set(missingRequiredSlotGroups(before.slots, before.componentSlotIds))
  return missingRequiredSlotGroups(after.slots, after.componentSlotIds).filter((group) => !already.has(group))
}
