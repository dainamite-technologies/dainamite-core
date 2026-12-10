/**
 * Gateway top-up capture as a payment for the funding rules (spec
 * 2026-12-10, UC-B3 / UC-B4): the subscriber dates the decision today and
 * emits the funding events the capture returns, after the capture committed.
 */
const mockOrder: string[] = []
const mockEm = {
  findOne: jest.fn(),
  fork: jest.fn((): unknown => mockEm),
}
const mockContainer = { resolve: jest.fn(() => mockEm) }
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))
jest.mock('../../lib/topupCapture', () => ({ captureTopup: jest.fn() }))
jest.mock('../../lib/prepaidConfig', () => ({ getTopupTaxRate: jest.fn(async () => 0) }))
jest.mock('../../events', () => ({
  emitBillingEvent: jest.fn(async (id: string) => {
    mockOrder.push(`emit:${id}`)
  }),
}))

import { BillingAccount, BillingTopup } from '../../data/entities'
import { emitBillingEvent } from '../../events'
import { captureTopup } from '../../lib/topupCapture'
import captured from '../../subscribers/prepaid-topup-captured'

const scope = { tenantId: 'ten-1', organizationId: 'org-1' }
const reactivated = { id: 'billing.account.funding_reactivated', payload: { ...scope, accountId: 'acct-1', restoredOn: '2027-01-06' } }

beforeEach(() => {
  jest.clearAllMocks()
  mockOrder.length = 0
  mockEm.findOne.mockImplementation(async (entity: unknown) => {
    if (entity === BillingTopup) return { id: 'topup-1', status: 'pending', amount: '59900.0000', billAccountId: 'acct-1', ...scope }
    if (entity === BillingAccount) return { id: 'acct-1', currencyCode: 'COP', ...scope }
    return null
  })
})

describe('prepaid-topup-captured and the funding state', () => {
  it('emits the funding events of the capture after it committed', async () => {
    ;(captureTopup as jest.Mock).mockImplementation(async () => {
      mockOrder.push('commit')
      return { status: 'captured', balanceAfter: '59900.0000', fundingEvents: [reactivated] }
    })
    await captured({ paymentId: 'pay-1', ...scope })
    expect(emitBillingEvent).toHaveBeenCalledWith(reactivated.id, reactivated.payload, { persistent: true })
    expect(mockOrder.indexOf('commit')).toBeLessThan(mockOrder.indexOf(`emit:${reactivated.id}`))
  })

  it('a deduplicated capture still emits the due lapse it applied first', async () => {
    const lapsed = { id: 'billing.account.funding_lapsed', payload: { ...scope, accountId: 'acct-1', lapsedOn: '2027-01-06' } }
    ;(captureTopup as jest.Mock).mockResolvedValue({ status: 'already_captured', fundingEvents: [lapsed] })
    await captured({ paymentId: 'pay-1', ...scope })
    expect((emitBillingEvent as jest.Mock).mock.calls.map(([id]) => id)).toEqual([lapsed.id])
  })

  it('off mode: no funding events, nothing extra emitted', async () => {
    ;(captureTopup as jest.Mock).mockResolvedValue({ status: 'captured', balanceAfter: '100.0000' })
    await captured({ paymentId: 'pay-1', ...scope })
    expect((emitBillingEvent as jest.Mock).mock.calls.map(([id]) => id)).toEqual(['billing.balance.topped_up'])
  })
})
