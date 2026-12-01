/**
 * Required slot groups of a bundle specification (XD-223 V-OFF-8). Pure: the
 * bundle service loads slots and components and calls these, so the same
 * judgement runs on the stored state and on the state a write would leave.
 */

/** The slot fields that decide whether a component group is required. */
export type SlotGroupShape = {
  id: string
  componentGroup: string
  cardinalityMin: number
}

/**
 * The required groups (`cardinalityMin >= 1`) that have no component in any
 * of their slots. `slots` are the live, active slots of the specification;
 * `componentSlotIds` the slot ids of the offering's live, active components.
 *
 * XD-223 defines cardinality per component group and V-SLOT-3 keeps it
 * identical across the group's slots, so a group's minimum is read from its
 * first slot in `slots` order, as the quote-time check (V-QBUN-1) does.
 */
export function missingRequiredSlotGroups(
  slots: readonly SlotGroupShape[],
  componentSlotIds: ReadonlySet<string>,
): string[] {
  const groups = new Map<string, { min: number; slotIds: string[] }>()
  for (const slot of slots) {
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
