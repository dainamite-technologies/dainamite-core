import { reviewTargetStatus, submitReviewStatus, type StatusCall } from '../reviewSubmit'
import { englishText } from '../../../lib/viewText'
import { findUnpricedCharges, pricingUnavailableDetails } from '../../../lib/unpricedCharges'

function fakeCall(response: { ok: boolean; status: number; result: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const call: StatusCall = async (url, init) => {
    calls.push({ url, init })
    return response
  }
  return { call, calls }
}

describe('reviewTargetStatus', () => {
  it.each([
    ['submit_for_approval', 'in_approval'],
    ['send_to_customer', 'with_customer'],
    ['save', null],
    ['none', null],
  ])('%s -> %s', (action, status) => {
    expect(reviewTargetStatus(action)).toBe(status)
  })
})

describe('submitReviewStatus', () => {
  it('posts the target status and succeeds on 2xx', async () => {
    const { call, calls } = fakeCall({ ok: true, status: 200, result: {} })
    await expect(submitReviewStatus(call, englishText, 'q1', 'send_to_customer')).resolves.toEqual({ ok: true })
    expect(calls).toEqual([
      { url: '/api/cpq/quotes/q1/status', init: expect.objectContaining({ method: 'POST', body: JSON.stringify({ targetStatus: 'with_customer' }) }) },
    ])
  })

  it('returns the translated refusal on 422 PRICING_UNAVAILABLE, so the wizard does not complete', async () => {
    const unpriced = findUnpricedCharges([{ lineId: 'L1', charges: [{ chargeCode: 'port-mrc', chargeName: 'Port MRC', pricingUnavailable: true }] }])
    const { call } = fakeCall({ ok: false, status: 422, result: { error: 'PRICING_UNAVAILABLE', ...pricingUnavailableDetails('transition', unpriced) } })
    const seen: string[] = []
    const t = (key: string, fallback: string, params?: Record<string, string | number>) => {
      seen.push(key)
      return englishText(key, fallback, params)
    }
    const outcome = await submitReviewStatus(call, t, 'q1', 'send_to_customer')
    expect(outcome).toEqual({ ok: false, message: expect.stringContaining('V-LINE-2: Charge "Port MRC" (port-mrc) cannot be priced') })
    expect(seen).toEqual(expect.arrayContaining([
      'cpq.quotes.errors.pricingUnavailable',
      'cpq.quotes.errors.vLine2',
      'cpq.quotes.errors.pricingUnavailableHint.restoreAndRecalculate',
    ]))
  })

  it('returns the server error for other refusals', async () => {
    const { call } = fakeCall({ ok: false, status: 409, result: { error: 'Transition not allowed' } })
    await expect(submitReviewStatus(call, englishText, 'q1', 'submit_for_approval')).resolves.toEqual({ ok: false, message: 'Transition not allowed' })
  })

  it('makes no call without a quote or a status-changing action', async () => {
    const { call, calls } = fakeCall({ ok: false, status: 500, result: null })
    await expect(submitReviewStatus(call, englishText, null, 'send_to_customer')).resolves.toEqual({ ok: true })
    await expect(submitReviewStatus(call, englishText, 'q1', 'save')).resolves.toEqual({ ok: true })
    expect(calls).toEqual([])
  })
})
