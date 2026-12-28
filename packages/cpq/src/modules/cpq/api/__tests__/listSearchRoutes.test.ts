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
import { GET as getSpecifications } from '../product-specifications/route'
import { GET as getOfferings } from '../product-offerings/route'
import { GET as getPricingTables } from '../pricing-tables/route'
import { GET as getPriceRules } from '../price-rules/route'
import { textCondition } from '../../lib/listSearch'
import { CpqProductCharge, CpqProductOffering } from '../../data/entities'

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
    expect(em.findAndCount.mock.calls[0][1].$or).toContainEqual({ pricingSummary: { mrcTotal: { $gte: 79899.995, $lt: 79900.005 } } })
  })

  it('answers an empty page when the term fits nothing', async () => {
    query.mockResolvedValue({ items: [] })
    expect(await (await list('zzzz')).json()).toMatchObject({ items: [], total: 0 })
    expect(em.findAndCount).not.toHaveBeenCalled()
  })
})

describe('catalog lists', () => {
  const routes = {
    'product-specifications': getSpecifications,
    'product-offerings': getOfferings,
    'pricing-tables': getPricingTables,
    'price-rules': getPriceRules,
  }
  type Route = keyof typeof routes
  async function whereOf(route: Route, search: string) {
    const res = await routes[route](new Request(`http://localhost/api/cpq/${route}?search=${encodeURIComponent(search)}`))
    expect(res.status).toBe(200)
    return em.findAndCount.mock.calls[0][1]
  }

  it.each<[Route, string, Record<string, unknown>]>([
    ['product-specifications', 'v2', { version: 2 }],
    ['product-specifications', 'deprecated', { lifecycleStatus: { $in: ['deprecated'] } }],
    ['product-specifications', 'bundle', { specType: { $in: ['bundle'] } }],
    ['product-specifications', 'asset', { isAssetizable: { $in: [true] } }],
    ['product-offerings', 'draft', { lifecycleStatus: { $in: ['draft'] } }],
    ['product-offerings', 'bundle', { offeringType: { $in: ['bundle'] } }],
    ['product-offerings', 'component only', { isSellable: { $in: [false] } }],
    ['pricing-tables', 'cop', { currencyCodeList: { $hasKey: 'COP' } }],
    ['pricing-tables', 'inactive', { isActive: { $in: [false] } }],
    ['price-rules', 'surcharge', { ruleType: { $in: ['surcharge_percent', 'surcharge_absolute'] } }],
    ['price-rules', '10', { value: 10 }],
    ['price-rules', '10%', { value: 10, ruleType: { $in: ['discount_percent', 'surcharge_percent'] } }],
    ['price-rules', '= 500', { value: 500, ruleType: 'price_override' }],
    ['price-rules', 'global', { productOfferingId: null }],
    ['price-rules', 'mrc', { chargeTypeFilter: { $in: ['mrc'] } }],
    ['price-rules', 'active', { isActive: { $in: [true] } }],
  ])('%s: "%s" reaches a visible column', async (route, search, condition) => {
    const where = await whereOf(route, search)
    expect(where).toMatchObject({ organizationId: 'org', tenantId: 'tenant', deletedAt: null })
    expect(where.$or).toContainEqual(condition)
  })

  it.each<Route>(['product-specifications', 'product-offerings', 'pricing-tables', 'price-rules'])('%s: finds the name and the code', async (route) => {
    const where = await whereOf(route, 'fiber')
    expect(where.$or).toEqual(expect.arrayContaining([textCondition('code', 'fiber'), textCondition('name', 'fiber')]))
  })

  it('offerings: a charge type or name finds the offerings with that charge, inside the scope', async () => {
    em.find.mockImplementation(async (entity: unknown) =>
      entity === CpqProductCharge ? [{ offeringId: 'o-1' }, { offeringId: 'o-1' }, { offeringId: 'o-2' }] : [],
    )
    expect((await whereOf('product-offerings', 'MRC')).$or).toContainEqual({ id: { $in: ['o-1', 'o-2'] } })
    const [, where] = em.find.mock.calls.find(([entity]) => entity === CpqProductCharge)!
    expect(where).toMatchObject({ organizationId: 'org', tenantId: 'tenant', deletedAt: null, offeringId: { $ne: null } })
    expect(where.$or).toContainEqual({ chargeType: { $in: ['mrc'] } })
  })

  it('price rules: the name of the offering finds its rules, inside the scope', async () => {
    em.find.mockImplementation(async (entity: unknown) => (entity === CpqProductOffering ? [{ id: 'o-1' }] : []))
    expect((await whereOf('price-rules', 'fiber')).$or).toContainEqual({ productOfferingId: { $in: ['o-1'] } })
    expect(em.find.mock.calls[0][1]).toMatchObject({ organizationId: 'org', tenantId: 'tenant', deletedAt: null })
  })

  it.each<Route>(['product-specifications', 'product-offerings', 'pricing-tables', 'price-rules'])('%s: a blank search adds no condition', async (route) => {
    expect(await whereOf(route, ' \u0000 ')).not.toHaveProperty('$or')
  })
})
