/**
 * Review #1: CPQ refuses what billing cannot bill, when it is defined, instead
 * of the connector refusing the charge after the sale.
 *   - charge billing period: up to every 24 months (36 / 48 / 60 as years) or 5 years;
 *   - merged price phases per billing item: at most 12.
 */
import {
  CHARGE_BILLING_PERIOD_MAX_INTERVAL,
  isSupportedBillingPeriod,
  maxMergedPhaseCount,
} from '../chargeBillingPeriod'
import { MAX_PRICE_PHASES_PER_CHARGE } from '../payloadPhases'
import { cpqProductChargeCreateSchema, cpqProductChargeUpdateSchema } from '../../data/validators'
import { MERGED_PHASES_TOO_MANY, linesOverPhaseLimit } from '../../services/priceAdjustments/phaseLimit'

describe('isSupportedBillingPeriod', () => {
  it.each([
    ['month', 1, true], ['month', 24, true], ['month', 25, false], ['month', 36, true], ['month', 60, true],
    ['month', 72, false], ['month', 30, false], ['year', 5, true], ['year', 6, false], ['month', 0, false],
  ])('%s × %i → %s', (unit, interval, expected) => {
    expect(isSupportedBillingPeriod({ unit, interval: interval as number })).toBe(expected)
  })

  it('the interval bound is 60 (5 years of months)', () => {
    expect(CHARGE_BILLING_PERIOD_MAX_INTERVAL).toBe(60)
  })
})

describe('charge validators (V-CHG-3)', () => {
  const base = { offeringId: '11111111-1111-4111-8111-111111111111', code: 'FEE', name: 'Fee', chargeType: 'mrc', pricingMethod: 'fixed', fixedPrice: '10', currencyCode: 'EUR' }

  it('refuses a period billing cannot bill, on the interval field', () => {
    const result = cpqProductChargeCreateSchema.safeParse({ ...base, billingPeriodUnit: 'month', billingPeriodInterval: 30 })
    expect(result.success).toBe(false)
    expect(result.error?.issues.some((issue) => issue.path.join('.') === 'billingPeriodInterval' && issue.message.startsWith('V-CHG-3'))).toBe(true)
  })

  it('accepts 36 months and 5 years', () => {
    expect(cpqProductChargeCreateSchema.safeParse({ ...base, billingPeriodUnit: 'month', billingPeriodInterval: 36 }).success).toBe(true)
    expect(cpqProductChargeCreateSchema.safeParse({ ...base, billingPeriodUnit: 'year', billingPeriodInterval: 5 }).success).toBe(true)
    expect(cpqProductChargeCreateSchema.safeParse({ ...base, billingPeriodUnit: 'year', billingPeriodInterval: 6 }).success).toBe(false)
  })

  it('an update checks the period when it sends both fields', () => {
    const id = '22222222-2222-4222-8222-222222222222'
    expect(cpqProductChargeUpdateSchema.safeParse({ id, billingPeriodUnit: 'year', billingPeriodInterval: 10 }).success).toBe(false)
    expect(cpqProductChargeUpdateSchema.safeParse({ id, name: 'Renamed' }).success).toBe(true)
  })
})

function segment(fromMonth: number, toMonth: number | null, totalPrice: number) {
  return { fromMonth, toMonth, unitPrice: totalPrice, totalPrice, standardUnitPrice: 100, standardTotalPrice: 100, name: `M${fromMonth}` }
}

/** An MRC charge with `phases` one-month phases at different prices, then the regular price. */
function phasedCharge(phases: number, offset = 0, billingPeriod?: { unit: 'month' | 'year'; interval: number }) {
  const schedule = Array.from({ length: phases }, (_, i) => segment(i + 1 + offset, i + 1 + offset, 10 + i))
  schedule.push(segment(phases + 1 + offset, null, 100))
  if (offset > 0) schedule.unshift(segment(1, offset, 100))
  return { chargeType: 'mrc', totalPrice: 100, schedule, ...(billingPeriod ? { billingPeriod } : {}) }
}

describe('merged phase cap', () => {
  it('counts the merged schedule per billing period', () => {
    expect(MAX_PRICE_PHASES_PER_CHARGE).toBe(12)
    expect(maxMergedPhaseCount([phasedCharge(12)], 1)).toBe(12)
    // Two charges of one period whose phases do not line up merge into more phases.
    expect(maxMergedPhaseCount([phasedCharge(8), phasedCharge(8, 6)], 1)).toBeGreaterThan(12)
    // Different periods are different billing items: each counted on its own.
    const yearly = phasedCharge(8, 6, { unit: 'year', interval: 1 })
    expect(maxMergedPhaseCount([phasedCharge(8), yearly], 1)).toBe(maxMergedPhaseCount([yearly], 1))
    expect(maxMergedPhaseCount([phasedCharge(8), yearly], 1)).toBeLessThanOrEqual(12)
    expect(maxMergedPhaseCount([{ chargeType: 'nrc', totalPrice: 5 }], 1)).toBe(0)
  })

  it('linesOverPhaseLimit names only the checked lines over the cap', () => {
    const quote = {
      lines: [
        { lineId: 'l1', quantity: 1, charges: [phasedCharge(13)] },
        { lineId: 'l2', quantity: 1, charges: [phasedCharge(12)] },
        { lineId: 'l3', quantity: 1, charges: [phasedCharge(13)] },
      ],
    }
    expect(linesOverPhaseLimit(quote as never, ['l1', 'l2'])).toEqual(['l1'])
    expect(MERGED_PHASES_TOO_MANY).toBe('MERGED_PHASES_TOO_MANY')
  })
})
