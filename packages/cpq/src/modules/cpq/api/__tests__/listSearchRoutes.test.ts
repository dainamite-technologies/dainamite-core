/** `?search=` on the CPQ lists also finds the customer name (Walix iteration 5, C1). */
const service: Record<string, jest.Mock> = {}
const query = jest.fn()
const em = { find: jest.fn(), findAndCount: jest.fn() }
const ctx = {
  auth: { sub: 'user', tenantId: 'tenant' },
  tenantId: 'tenant',
  organizationId: 'org',
  em,
  container: { resolve: (name: string) => (name === 'queryEngine' ? { query } : service) },
}
jest.mock('../context', () => ({
  cpqContextError: jest.requireActual('../context').cpqContextError,
  resolveCpqRouteContext: jest.fn(async () => ctx),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/i18n/server'),
  loadDictionary: jest.fn(async () => ({})),
}))

import { GET as getSubscriptions } from '../inventory/subscriptions/route'
import { GET as getOrders } from '../orders/route'
import { GET as getQuotes } from '../quotes/route'

const EMPTY = { items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 }

beforeEach(() => {
  query.mockReset().mockResolvedValue({ items: [{ id: 'c-1' }] })
  em.find.mockReset().mockResolvedValue([])
  em.findAndCount.mockReset().mockResolvedValue([[], 0])
  service.listSubscriptions = jest.fn(async () => EMPTY)
  service.listOrders = jest.fn(async () => EMPTY)
})

it.each([
  ['inventory/subscriptions', getSubscriptions, 'listSubscriptions'],
  ['orders', getOrders, 'listOrders'],
] as const)('%s passes the customers found by name to the service', async (path, GET, method) => {
  expect((await GET(new Request(`http://localhost/api/cpq/${path}?search=Carlos`))).status).toBe(200)
  expect(service[method].mock.calls[0][0]).toMatchObject({ search: 'Carlos', searchCustomerIds: ['c-1'] })
  expect(query.mock.calls[0][1]).toMatchObject({ tenantId: 'tenant', organizationIds: ['org'] })
})

describe('quotes', () => {
  const list = (search: string) => getQuotes(new Request(`http://localhost/api/cpq/quotes?search=${encodeURIComponent(search)}`))

  it('joins the customer, the quote number and the visible columns', async () => {
    em.find.mockResolvedValueOnce([{ id: 'q-1' }])
    expect((await list('active')).status).toBe(200)
    const where = em.findAndCount.mock.calls[0][1]
    expect(where).toMatchObject({ organizationId: 'org', tenantId: 'tenant', deletedAt: null, isInternal: false })
    expect(where.$or).toEqual(expect.arrayContaining([{ customerId: { $in: ['c-1'] } }, { quoteId: { $in: ['q-1'] } }]))
  })

  it('matches totals', async () => {
    await list('79,900.00')
    expect(em.findAndCount.mock.calls[0][1].$or).toContainEqual({ pricingSummary: { mrcTotal: 79900 } })
  })

  it('answers an empty page when the term fits nothing', async () => {
    query.mockResolvedValue({ items: [] })
    expect(await (await list('zzzz')).json()).toMatchObject({ items: [], total: 0 })
    expect(em.findAndCount).not.toHaveBeenCalled()
  })
})
