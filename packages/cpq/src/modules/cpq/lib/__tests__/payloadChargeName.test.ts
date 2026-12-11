import { buildOneTimePayloadCharge, buildRecurringPayloadCharges, payloadChargeName, PAYLOAD_CHARGE_NAME_MAX } from '../chargeBillingPeriod'
import { buildArcAddedItems } from '../../services/cpqOrderService'
import type { ApplyArcResult } from '../../services/cpqInventoryService'

const charge = (chargeType: 'mrc' | 'nrc', totalPrice: number | null, chargeName?: string, extra: Record<string, unknown> = {}) =>
  ({ chargeType, totalPrice, ...(chargeName === undefined ? {} : { chargeName }), ...extra })

describe('payloadChargeName (spec 2026-12-11 Walix seams, item 6)', () => {
  it('is the name of the one charge behind the amount', () => {
    expect(payloadChargeName([charge('mrc', 30, 'Servicio mensual')])).toBe('Servicio mensual')
  })

  it('joins distinct names of several contributing charges', () => {
    expect(payloadChargeName([charge('mrc', 30, 'Internet'), charge('mrc', 5, 'IP fija'), charge('mrc', 2, 'Internet')])).toBe('Internet + IP fija')
  })

  it('ignores charges that add nothing (zero or unpriced)', () => {
    expect(payloadChargeName([charge('mrc', 30, 'Servicio mensual'), charge('mrc', 0, 'Promo'), charge('mrc', null, 'Usage')])).toBe('Servicio mensual')
  })

  it('is undefined when a contributing charge has no name, or nothing contributes', () => {
    expect(payloadChargeName([charge('mrc', 30, 'Servicio mensual'), charge('mrc', 5, '  ')])).toBeUndefined()
    expect(payloadChargeName([charge('mrc', 30)])).toBeUndefined()
    expect(payloadChargeName([charge('mrc', 0, 'Free')])).toBeUndefined()
    expect(payloadChargeName([])).toBeUndefined()
  })

  it('caps a long joined name', () => {
    const long = payloadChargeName([charge('mrc', 1, 'a'.repeat(150)), charge('mrc', 1, 'b'.repeat(150))])!
    expect(long.length).toBeLessThanOrEqual(PAYLOAD_CHARGE_NAME_MAX)
    expect(long.endsWith('...')).toBe(true)
  })
})

describe('payload charges carry the CPQ charge name', () => {
  it('recurring: one name per billing period, generic description kept', () => {
    const yearly = { unit: 'year' as const, interval: 1 }
    expect(
      buildRecurringPayloadCharges(
        [charge('mrc', 30, 'Servicio mensual'), charge('mrc', 360, 'Soporte anual', { billingPeriod: yearly }), charge('nrc', 50, 'Instalación única')],
        1,
        60,
      ),
    ).toEqual([
      { type: 'recurring', unitPrice: 30, description: 'Recurring charge', name: 'Servicio mensual' },
      { type: 'recurring', unitPrice: 360, description: 'Recurring charge', name: 'Soporte anual', billingPeriod: yearly },
    ])
  })

  it('one-time: the NRC charge names; no name field without names (payload as before)', () => {
    const charges = [charge('mrc', 30, 'Servicio mensual'), charge('nrc', 50, 'Instalación única')]
    expect(buildOneTimePayloadCharge(charges, 50)).toEqual({ type: 'one_time', amount: 50, description: 'One-time charge', name: 'Instalación única' })
    expect(buildOneTimePayloadCharge(null, 50)).toEqual({ type: 'one_time', amount: 50, description: 'One-time charge' })
  })

  it('ARC added items take the names from the stored subscription item charges', () => {
    const changeLog = {
      lineChanges: [{ action: 'add', itemId: 'si-new', mrcAmount: 30, nrcAmount: 50 }],
      afterSnapshot: {
        items: [{ id: 'si-new', name: 'Fibra 300', quantity: 1, charges: [charge('mrc', 30, 'Servicio mensual'), charge('nrc', 50, 'Instalación única')] }],
      },
    } as unknown as ApplyArcResult['changeLog']
    expect(buildArcAddedItems(changeLog)[0].charges).toEqual([
      { type: 'recurring', unitPrice: 30, description: 'Recurring charge', name: 'Servicio mensual' },
      { type: 'one_time', amount: 50, description: 'One-time charge', name: 'Instalación única' },
    ])
  })
})
