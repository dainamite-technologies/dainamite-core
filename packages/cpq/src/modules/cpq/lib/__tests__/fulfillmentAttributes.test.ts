import {
  activeFulfillmentAttributes,
  changedFulfillmentValues,
  filledFulfillmentValues,
  missingRequiredFulfillment,
} from '../fulfillmentAttributes'

/** Editors of device details (spec 2026-12-10 UC-C2): activation dialog and asset page. */
describe('fulfillment attribute editor helpers', () => {
  const serial = { code: 'serial', name: 'Serial', attributeType: 'text', resolutionTime: 'fulfillment_time', isRequired: true, sortOrder: 2 }
  const mac = { code: 'mac', name: 'MAC', attributeType: 'text', resolutionTime: 'fulfillment_time', isRequired: false, sortOrder: 1 }

  it('keeps active fulfillment-time attributes in display order', () => {
    const attributes = [
      serial,
      mac,
      { code: 'speed', name: 'Speed', attributeType: 'number', resolutionTime: 'run_time' },
      { code: 'old', name: 'Old', attributeType: 'text', resolutionTime: 'fulfillment_time', isActive: false },
    ]
    expect(activeFulfillmentAttributes(attributes).map((a) => a.code)).toEqual(['mac', 'serial'])
  })

  it('lists the required attributes still empty', () => {
    expect(missingRequiredFulfillment([serial, mac], { serial: '  ' })).toEqual(['Serial'])
    expect(missingRequiredFulfillment([serial, mac], { serial: 'ZTEG1234' })).toEqual([])
  })

  it('patches only the changed values, a cleared one as null', () => {
    expect(changedFulfillmentValues([serial, mac], { serial: 'A', mac: 'M1', offeringName: 'ONT' }, { serial: 'B', mac: '', offeringName: 'ONT' })).toEqual({ serial: 'B', mac: null })
    expect(changedFulfillmentValues([serial], { serial: 'A' }, { serial: 'A' })).toEqual({})
  })

  it('sends only filled values at activation', () => {
    expect(filledFulfillmentValues({ serial: 'ZTEG1234', mac: null, note: '' })).toEqual({ serial: 'ZTEG1234' })
  })
})
