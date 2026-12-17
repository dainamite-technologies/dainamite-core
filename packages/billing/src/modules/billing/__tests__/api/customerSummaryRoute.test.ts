/**
 * `GET /api/billing/customers/[id]/summary` (spec 2026-12-15 iteration 3, B4):
 * the invoice and payment counts follow their own ACL features.
 */

const execute = jest.fn()
const userHasAllFeatures = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { fork: () => ({ execute }) }
      if (name === 'rbacService') return { userHasAllFeatures }
      throw new Error(`unexpected ${name}`)
    },
  })),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'u-1', tenantId: 't-1', orgId: 'o-1' })),
}))
jest.mock('@open-mercato/shared/lib/auth/organizationScope', () => ({
  resolveActiveOrganizationId: jest.fn(() => 'o-1'),
  organizationScopeRequiredResponse: jest.fn(),
}))
const getCustomerBillingSummary = jest.fn(async (..._args: unknown[]) => ({ totals: [] }))
jest.mock('../../lib/customerSummary', () => ({
  getCustomerBillingSummary: (...args: unknown[]) => getCustomerBillingSummary(...args),
}))

import { GET, metadata, openApi } from '../../api/customers/[id]/summary/route'

const call = (id: string, query = '') =>
  GET(new Request(`http://localhost/api/billing/customers/x/summary${query}`), { params: Promise.resolve({ id }) })

beforeEach(() => {
  jest.clearAllMocks()
  userHasAllFeatures.mockResolvedValue(true)
})

describe('GET /api/billing/customers/[id]/summary', () => {
  it('is guarded by billing.account.view and documented', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['billing.account.view'] })
    expect(openApi.methods.GET.summary).toBeTruthy()
  })

  it('reads the customer in the caller scope', async () => {
    const res = await call('cust-1', '?customerKind=person')
    expect(res.status).toBe(200)
    const [, scope, customer, options] = getCustomerBillingSummary.mock.calls[0]
    expect(scope).toEqual({ tenantId: 't-1', organizationId: 'o-1' })
    expect(customer).toEqual({ customerId: 'cust-1', customerKind: 'person' })
    expect(options).toEqual({ includeInvoices: true, includePayments: true })
  })

  it('leaves out the count of a feature the caller lacks', async () => {
    userHasAllFeatures.mockImplementation(async (_sub: string, features: string[]) => !features.includes('billing.payment.view'))
    await call('cust-1')
    expect(getCustomerBillingSummary.mock.calls[0][3]).toEqual({ includeInvoices: true, includePayments: false })
    expect(userHasAllFeatures).toHaveBeenCalledWith('u-1', ['billing.invoice.view'], { tenantId: 't-1', organizationId: 'o-1' })
  })

  it('answers 400 for an unknown kind or a blank id', async () => {
    expect((await call('cust-1', '?customerKind=lead')).status).toBe(400)
    expect((await call('  ')).status).toBe(400)
    expect(getCustomerBillingSummary).not.toHaveBeenCalled()
  })
})
