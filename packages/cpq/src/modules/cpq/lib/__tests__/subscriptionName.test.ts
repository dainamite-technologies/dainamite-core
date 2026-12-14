import { renameAfterItemSwap } from '../subscriptionName'

describe('renameAfterItemSwap (Walix item 5)', () => {
  it('replaces the old plan when it is the whole name', () => {
    expect(renameAfterItemSwap('Walix Plus 600 Mbps', ['Walix Plus 600 Mbps'], ['Walix Plus 900 Mbps'])).toBe('Walix Plus 900 Mbps')
  })

  it('replaces the old plan as one part of a joined name, keeping the rest and the "+N more" suffix', () => {
    expect(renameAfterItemSwap('Walix Plus 600 Mbps, ONT de fibra', ['Walix Plus 600 Mbps'], ['Walix Plus 900 Mbps'])).toBe(
      'Walix Plus 900 Mbps, ONT de fibra',
    )
    expect(renameAfterItemSwap('TV, Plan 600, Phone (+2 more)', ['Plan 600'], ['Plan 900'])).toBe('TV, Plan 900, Phone (+2 more)')
  })

  it('leaves a name an operator edited, and partial matches, alone', () => {
    expect(renameAfterItemSwap('Casa de Ana', ['Walix Plus 600 Mbps'], ['Walix Plus 900 Mbps'])).toBe('Casa de Ana')
    expect(renameAfterItemSwap('Walix Plus 600 Mbps Pro', ['Walix Plus 600 Mbps'], ['Walix Plus 900 Mbps'])).toBe('Walix Plus 600 Mbps Pro')
  })

  it('changes nothing without a removed and an added item to pair', () => {
    expect(renameAfterItemSwap('Plan 600, TV', ['TV'], [])).toBe('Plan 600, TV')
    expect(renameAfterItemSwap('Plan 600', [], ['TV'])).toBe('Plan 600')
    expect(renameAfterItemSwap('Plan 600', ['Plan 600'], ['Plan 600'])).toBe('Plan 600')
  })

  it('pairs several swaps in order', () => {
    expect(renameAfterItemSwap('Plan 600, TV Basic', ['Plan 600', 'TV Basic'], ['Plan 900', 'TV Plus'])).toBe('Plan 900, TV Plus')
  })

  it('keeps the name when the change removes and adds a different number of items', () => {
    // The add-on is dropped and the plan swapped: pairing by order would put "Plan 900" in place of "Static IP".
    expect(renameAfterItemSwap('Plan 600, Static IP', ['Static IP', 'Plan 600'], ['Plan 900'])).toBe('Plan 600, Static IP')
    expect(renameAfterItemSwap('Plan 600', ['Plan 600'], ['Plan 900', 'Static IP'])).toBe('Plan 600')
  })
})
