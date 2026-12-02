/**
 * The prepaid top-up subscribers hand their request container to the top-up
 * writes, so those clear the cached Top-ups / Transactions lists after commit.
 */

const mockEm = {
  findOne: jest.fn(),
  fork: jest.fn((): unknown => mockEm),
}
const mockContainer = { resolve: jest.fn(() => mockEm) }
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))
jest.mock('../../lib/topupTransition', () => ({ transitionTopupByPaymentId: jest.fn(async () => null) }))
jest.mock('../../lib/topupCapture', () => ({ captureTopup: jest.fn(async () => ({ status: 'already_captured' })) }))
jest.mock('../../lib/prepaidConfig', () => ({ getTopupTaxRate: jest.fn(async () => 23) }))
jest.mock('../../events', () => ({ emitBillingEvent: jest.fn(async () => undefined) }))

import { transitionTopupByPaymentId } from '../../lib/topupTransition'
import { captureTopup } from '../../lib/topupCapture'
import failed from '../../subscribers/prepaid-topup-failed'
import cancelled from '../../subscribers/prepaid-topup-cancelled'
import expired from '../../subscribers/prepaid-topup-expired'
import captured from '../../subscribers/prepaid-topup-captured'

const payload = { paymentId: 'pay-1', tenantId: 'ten-1', organizationId: 'org-1' }

describe('prepaid top-up subscribers pass their container to the writes', () => {
  it.each([
    ['failed', failed],
    ['cancelled', cancelled],
    ['expired', expired],
  ] as const)('%s', async (status, handle) => {
    await handle(payload)
    expect(transitionTopupByPaymentId).toHaveBeenLastCalledWith(mockEm, payload, status, mockContainer)
  })

  it('captured', async () => {
    mockEm.findOne
      .mockResolvedValueOnce({ id: 'topup-1', status: 'pending', billAccountId: 'acct-1', amount: '10.0000' })
      .mockResolvedValueOnce({ id: 'acct-1', tenantId: 'ten-1', organizationId: 'org-1', currencyCode: 'EUR' })
    await captured(payload)
    expect(captureTopup).toHaveBeenCalledWith(mockEm, expect.objectContaining({ taxRate: 23 }), mockContainer)
  })
})
