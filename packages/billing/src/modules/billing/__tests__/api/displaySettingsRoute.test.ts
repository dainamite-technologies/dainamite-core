/** `GET /api/billing/display-settings` (Walix iteration 5): only the two display settings, scoped to the caller. */
const mockAuth = jest.fn()
const mockSettings = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: () => ({ fork: () => 'em' }) })),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: () => mockAuth() }))
jest.mock('../../lib/billingSettings', () => ({
  ...jest.requireActual('../../lib/billingSettings'),
  getBillingSettings: (...args: unknown[]) => mockSettings(...args),
}))

import { GET, metadata } from '../../api/display-settings/route'

const request = () => new Request('http://localhost/api/billing/display-settings')

beforeEach(() => jest.clearAllMocks())

it('answers the two settings and no seller or bank data', async () => {
  mockAuth.mockResolvedValue({ tenantId: 'tenant-1', orgId: 'org-1', sub: 'user-1' })
  mockSettings.mockResolvedValue({ servicePeriodEndDisplay: 'next_day', allowFutureProcessingDates: true, seller: { iban: 'secret' } })
  const response = await GET(request())
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ servicePeriodEndDisplay: 'next_day', allowFutureProcessingDates: true })
  expect(mockSettings).toHaveBeenCalledWith('em', { tenantId: 'tenant-1', organizationId: 'org-1' })
})

it('needs a signed-in user and no billing feature', async () => {
  expect(metadata.GET).toEqual({ requireAuth: true })
  mockAuth.mockResolvedValue(null)
  expect((await GET(request())).status).toBe(401)
  expect(mockSettings).not.toHaveBeenCalled()
})
