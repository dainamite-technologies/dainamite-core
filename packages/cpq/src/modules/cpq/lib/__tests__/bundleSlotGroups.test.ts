import { compareSlotOrder, missingRequiredSlotGroups, newlyMissingRequiredSlotGroups, orderSlots } from '../bundleSlotGroups'

const slot = (id: string, componentGroup: string, cardinalityMin: number) => ({ id, componentGroup, cardinalityMin })

describe('missingRequiredSlotGroups (XD-223 V-OFF-8)', () => {
  const slots = [slot('a1', 'access', 1), slot('a2', 'access', 1), slot('x', 'extras', 0), slot('c', 'cpe', 2)]

  it('lists required groups without a component in any of their slots', () => {
    expect(missingRequiredSlotGroups(slots, new Set(['a2']))).toEqual(['cpe'])
    expect(missingRequiredSlotGroups(slots, new Set())).toEqual(['access', 'cpe'])
    expect(missingRequiredSlotGroups(slots, new Set(['a1', 'c']))).toEqual([])
  })

  it('reads a group minimum from its first slot in canonical order, whatever the input order', () => {
    const first = { ...slot('s2', 'g', 1), sortOrder: 0 }
    const second = { ...slot('s1', 'g', 0), sortOrder: 1 }
    expect(missingRequiredSlotGroups([first, second], new Set())).toEqual(['g'])
    expect(missingRequiredSlotGroups([second, first], new Set())).toEqual(['g'])
  })
})

describe('compareSlotOrder / orderSlots', () => {
  it('orders by sortOrder, then createdAt, then id', () => {
    const early = new Date('2026-01-01T00:00:00Z')
    const late = new Date('2026-02-01T00:00:00Z')
    const rows = [
      { id: 'd', sortOrder: 2, createdAt: early },
      { id: 'c', sortOrder: 1, createdAt: late },
      { id: 'b', sortOrder: 1, createdAt: early },
      { id: 'a', sortOrder: 1, createdAt: early },
    ]
    expect(orderSlots(rows).map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(orderSlots([...rows].reverse()).map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(compareSlotOrder({ id: 'x' }, { id: 'x' })).toBe(0)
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
