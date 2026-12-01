import { findUnpricedCharges, PRICING_UNAVAILABLE_ERROR, PRICING_UNAVAILABLE_HINTS, pricingUnavailableDetails } from '../unpricedCharges'

describe('findUnpricedCharges', () => {
  it('returns one V-LINE-2 error per flagged charge, with line and charge', () => {
    const errors = findUnpricedCharges([
      { lineId: 'L1', charges: [{ chargeCode: 'a', chargeName: 'A', pricingUnavailable: 'pricing_table_unavailable' }, { chargeCode: 'b', chargeName: 'B' }] },
      { lineId: 'L2', charges: null },
      { lineId: 'L3', charges: [{ chargeCode: 'c', chargeName: 'C', pricingUnavailable: 'pricing_table_unavailable' }] },
    ])
    expect(errors).toEqual([
      { lineId: 'L1', code: 'V-LINE-2', chargeCode: 'a', chargeName: 'A', message: 'V-LINE-2: Charge "A" (a) cannot be priced: its pricing table is missing, inactive or deleted' },
      { lineId: 'L3', code: 'V-LINE-2', chargeCode: 'c', chargeName: 'C', message: 'V-LINE-2: Charge "C" (c) cannot be priced: its pricing table is missing, inactive or deleted' },
    ])
  })

  it('returns nothing for priced charges', () => {
    expect(findUnpricedCharges([{ lineId: 'L1', charges: [{ chargeCode: 'a', chargeName: 'A', totalPrice: 0 }] }])).toEqual([])
  })

  it('uses the PRICING_UNAVAILABLE error code', () => {
    expect(PRICING_UNAVAILABLE_ERROR).toBe('PRICING_UNAVAILABLE')
  })

  it.each([
    ['transition', 'restore_and_recalculate'],
    ['convert', 'back_to_ready'],
    ['activate', 'cancel_order'],
  ] as const)('%s refusal carries the English hint and the stable hint code %s', (step, hint) => {
    const errors = findUnpricedCharges([{ lineId: 'L1', charges: [{ chargeCode: 'a', chargeName: 'A', pricingUnavailable: true }] }])
    expect(pricingUnavailableDetails(step, errors)).toEqual({ message: PRICING_UNAVAILABLE_HINTS[step], hint, errors })
  })
})
