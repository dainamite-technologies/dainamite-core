import { findUnpricedCharges, PRICING_UNAVAILABLE_ERROR } from '../unpricedCharges'

describe('findUnpricedCharges', () => {
  it('returns one V-LINE-2 error per flagged charge, with line and charge', () => {
    const errors = findUnpricedCharges([
      { lineId: 'L1', charges: [{ chargeCode: 'a', chargeName: 'A', pricingUnavailable: 'pricing_table_unavailable' }, { chargeCode: 'b', chargeName: 'B' }] },
      { lineId: 'L2', charges: null },
      { lineId: 'L3', charges: [{ chargeCode: 'c', chargeName: 'C', pricingUnavailable: 'pricing_table_unavailable' }] },
    ])
    expect(errors).toEqual([
      { lineId: 'L1', chargeCode: 'a', chargeName: 'A', message: 'V-LINE-2: Charge "A" (a) cannot be priced: its pricing table is missing, inactive or deleted' },
      { lineId: 'L3', chargeCode: 'c', chargeName: 'C', message: 'V-LINE-2: Charge "C" (c) cannot be priced: its pricing table is missing, inactive or deleted' },
    ])
  })

  it('returns nothing for priced charges', () => {
    expect(findUnpricedCharges([{ lineId: 'L1', charges: [{ chargeCode: 'a', chargeName: 'A', totalPrice: 0 }] }])).toEqual([])
  })

  it('uses the PRICING_UNAVAILABLE error code', () => {
    expect(PRICING_UNAVAILABLE_ERROR).toBe('PRICING_UNAVAILABLE')
  })
})
