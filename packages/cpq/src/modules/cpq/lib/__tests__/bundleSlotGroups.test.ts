import { missingRequiredSlotGroups, newlyMissingRequiredSlotGroups } from '../bundleSlotGroups'

const slot = (id: string, componentGroup: string, cardinalityMin: number) => ({ id, componentGroup, cardinalityMin })

describe('missingRequiredSlotGroups (XD-223 V-OFF-8)', () => {
  const slots = [slot('a1', 'access', 1), slot('a2', 'access', 1), slot('x', 'extras', 0), slot('c', 'cpe', 2)]

  it('lists required groups without a component in any of their slots', () => {
    expect(missingRequiredSlotGroups(slots, new Set(['a2']))).toEqual(['cpe'])
    expect(missingRequiredSlotGroups(slots, new Set())).toEqual(['access', 'cpe'])
    expect(missingRequiredSlotGroups(slots, new Set(['a1', 'c']))).toEqual([])
  })

  it('reads a group minimum from its first slot', () => {
    expect(missingRequiredSlotGroups([slot('s1', 'g', 0), slot('s2', 'g', 1)], new Set())).toEqual([])
    expect(missingRequiredSlotGroups([slot('s2', 'g', 1), slot('s1', 'g', 0)], new Set())).toEqual(['g'])
  })
})

describe('newlyMissingRequiredSlotGroups', () => {
  it('returns only the groups a change leaves without a component', () => {
    const before = { slots: [slot('a', 'access', 1), slot('l', 'legacy', 1)], componentSlotIds: new Set(['a']) }
    const after = { slots: [...before.slots, slot('c', 'cpe', 1)], componentSlotIds: new Set(['a']) }
    expect(newlyMissingRequiredSlotGroups(before, after)).toEqual(['cpe'])
    expect(newlyMissingRequiredSlotGroups(before, before)).toEqual([])
  })
})
