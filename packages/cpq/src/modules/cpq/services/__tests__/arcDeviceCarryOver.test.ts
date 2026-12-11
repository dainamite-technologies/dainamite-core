import { isSameDeviceKind, planDeviceCarryOver } from '../arcDeviceCarryOver'

describe('isSameDeviceKind', () => {
  it('compares the offering first, then the product, then the specification', () => {
    expect(isSameDeviceKind({ offeringId: 'o1', productId: 'p1' }, { offeringId: 'o1', productId: 'p2' })).toBe(true)
    expect(isSameDeviceKind({ offeringId: 'o1', productId: 'p1' }, { offeringId: 'o2', productId: 'p1' })).toBe(false)
    expect(isSameDeviceKind({ productId: 'p1', specId: 's1' }, { offeringId: 'o1', productId: 'p1' })).toBe(true)
    expect(isSameDeviceKind({ specId: 's1' }, { specId: 's1' })).toBe(true)
    expect(isSameDeviceKind({ specId: 's1' }, { specId: 's2' })).toBe(false)
    expect(isSameDeviceKind({}, {})).toBe(false)
  })
})

describe('planDeviceCarryOver', () => {
  const ont = (id: string, overrides: Record<string, unknown> = {}) => ({
    id, subscriptionItemId: 'item-old', offeringId: 'off-ont', status: 'active', ...overrides,
  })

  it('pairs each new device line with one installed device of the same kind under a cancelled item', () => {
    const plan = planDeviceCarryOver({
      devices: [ont('a1'), ont('a2', { status: 'delivered' })],
      cancelledItemIds: new Set(['item-old']),
      lines: [
        { quoteLineId: 'l1', offeringId: 'off-ont' },
        { quoteLineId: 'l2', offeringId: 'off-ont' },
        { quoteLineId: 'l3', offeringId: 'off-ont' },
      ],
    })
    expect(Array.from(plan.entries(), ([line, device]) => [line, device.id])).toEqual([
      ['l1', 'a1'],
      ['l2', 'a2'],
    ])
  })

  it('skips devices not at the site, devices of kept items and devices of another kind', () => {
    const plan = planDeviceCarryOver({
      devices: [
        ont('pending', { status: 'pending' }),
        ont('returned', { status: 'returned' }),
        ont('kept', { subscriptionItemId: 'item-kept' }),
        ont('router', { offeringId: 'off-router' }),
      ],
      cancelledItemIds: new Set(['item-old']),
      lines: [{ quoteLineId: 'l1', offeringId: 'off-ont' }],
    })
    expect(plan.size).toBe(0)
  })
})
