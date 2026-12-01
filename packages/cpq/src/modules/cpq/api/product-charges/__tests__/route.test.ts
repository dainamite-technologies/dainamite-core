/**
 * V-CHG-3 on PUT (review round 2, #2): the billing period limit is checked on
 * the stored charge merged with the update, so sending only the interval (or
 * only the unit) cannot save a period billing refuses after the sale.
 */
const em = { findOne: jest.fn(), assign: jest.fn(), flush: jest.fn().mockResolvedValue(undefined) }

jest.mock('../../context', () => ({
  cpqContextError: jest.requireActual('../../context').cpqContextError,
  resolveCpqRouteContext: jest.fn(async () => ({
    auth: { sub: '77777777-7777-4777-8777-777777777777', tenantId: 't-1' },
    organizationId: 'org-1',
    tenantId: 't-1',
    em,
  })),
}))

import { PUT } from '../route'

const CHARGE_ID = '11111111-1111-4111-8111-111111111111'

function charge(billingPeriodUnit: string, billingPeriodInterval: number) {
  return { id: CHARGE_ID, productId: 'p-1', code: 'MRC', name: 'Internet', chargeType: 'mrc', chargeModel: 'flat', pricingMethod: 'fixed', billingPeriodUnit, billingPeriodInterval }
}

function put(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/cpq/product-charges', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: CHARGE_ID, ...body }),
  })
}

beforeEach(() => {
  em.findOne.mockReset()
  em.assign.mockReset().mockImplementation((entity: Record<string, unknown>, updates: Record<string, unknown>) => Object.assign(entity, updates))
  em.flush.mockClear()
})

describe('PUT /api/cpq/product-charges: V-CHG-3 on the merged charge', () => {
  it.each([
    ['every 30 months on a monthly charge', charge('month', 1), { billingPeriodInterval: 30 }],
    ['every 12 years on a yearly charge', charge('year', 1), { billingPeriodInterval: 12 }],
    ['a switch to years on a charge billed every 12 months', charge('month', 12), { billingPeriodUnit: 'year' }],
  ])('refuses %s', async (_label, stored, update) => {
    em.findOne.mockResolvedValue(stored)
    const res = await PUT(put(update))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.details[0]).toMatchObject({ path: ['billingPeriodInterval'], message: expect.stringContaining('V-CHG-3') })
    expect(em.assign).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('saves a supported period sent alone (every 36 months)', async () => {
    const stored = charge('month', 1)
    em.findOne.mockResolvedValue(stored)
    const res = await PUT(put({ billingPeriodInterval: 36 }))
    expect(res.status).toBe(200)
    expect(stored.billingPeriodInterval).toBe(36)
  })

  it('keeps an older charge editable when the update leaves the period alone', async () => {
    const stored = charge('month', 120)
    em.findOne.mockResolvedValue(stored)
    const res = await PUT(put({ name: 'Internet Pro' }))
    expect(res.status).toBe(200)
    expect(stored.name).toBe('Internet Pro')
  })
})
