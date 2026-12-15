/**
 * Spec 2026-12-15 Walix iteration 2, C1: the subscription, asset and
 * change-log reads answer `sourceQuoteInternal`, so the pages hide the link
 * to a quote an order-entry flow created in the background.
 */
import { CpqQuoteConfiguration } from '../../data/entities'

const service: Record<string, jest.Mock> = {}
const em = { find: jest.fn() }
const ctx = {
  auth: { sub: 'user', tenantId: 'tenant' },
  tenantId: 'tenant',
  organizationId: 'org',
  em,
  container: { resolve: () => service },
}
jest.mock('../context', () => ({
  cpqContextError: jest.requireActual('../context').cpqContextError,
  resolveCpqRouteContext: jest.fn(async () => ctx),
}))

import { GET as getSubscriptions } from '../inventory/subscriptions/route'
import { GET as getAssets } from '../inventory/assets/route'
import { GET as getChangeLog } from '../inventory/subscriptions/[subscriptionId]/change-log/route'

const SUB_ID = '11111111-1111-4111-8111-111111111111'
const INTERNAL_QUOTE = '22222222-2222-4222-8222-222222222222'
const STANDARD_QUOTE = '33333333-3333-4333-8333-333333333333'
const SCOPE = { organizationId: 'org', tenantId: 'tenant' }

beforeEach(() => {
  for (const key of Object.keys(service)) delete service[key]
  em.find.mockReset()
  service.resolveCustomer = jest.fn().mockResolvedValue(null)
})

it.each([true, false])('GET /api/cpq/inventory/subscriptions?id= answers sourceQuoteInternal=%s', async (internal) => {
  service.getSubscription = jest.fn().mockResolvedValue({ id: SUB_ID, customerId: null, sourceQuoteId: INTERNAL_QUOTE })
  service.isInternalQuote = jest.fn().mockResolvedValue(internal)

  const res = await getSubscriptions(new Request(`http://localhost/api/cpq/inventory/subscriptions?id=${SUB_ID}`))

  expect(res.status).toBe(200)
  expect((await res.json()).sourceQuoteInternal).toBe(internal)
  expect(service.isInternalQuote).toHaveBeenCalledWith(INTERNAL_QUOTE, SCOPE)
})

it('GET /api/cpq/inventory/assets?id= answers sourceQuoteInternal', async () => {
  service.getAsset = jest.fn().mockResolvedValue({ id: 'a1', customerId: null, sourceQuoteId: INTERNAL_QUOTE })
  service.isInternalQuote = jest.fn().mockResolvedValue(true)

  const res = await getAssets(new Request(`http://localhost/api/cpq/inventory/assets?id=${SUB_ID}`))

  expect((await res.json()).sourceQuoteInternal).toBe(true)
  expect(service.isInternalQuote).toHaveBeenCalledWith(INTERNAL_QUOTE, SCOPE)
})

it('GET change-log marks each row from one batched, scoped quote read', async () => {
  service.listChangeLog = jest.fn(async () => ({
    items: [
      { id: 'log-1', changeType: 'created', sourceQuoteId: INTERNAL_QUOTE, performedByUserId: null },
      { id: 'log-2', changeType: 'amend', sourceQuoteId: STANDARD_QUOTE, performedByUserId: null },
      { id: 'log-3', changeType: 'status', sourceQuoteId: null, performedByUserId: null },
    ],
    total: 3, page: 1, pageSize: 50, totalPages: 1,
  }))
  em.find.mockImplementation(async (entity: unknown) => (entity === CpqQuoteConfiguration ? [{ id: INTERNAL_QUOTE }] : []))

  const res = await getChangeLog(
    new Request(`http://localhost/api/cpq/inventory/subscriptions/${SUB_ID}/change-log`),
    { params: Promise.resolve({ subscriptionId: SUB_ID }) },
  )

  expect(res.status).toBe(200)
  const body = await res.json()
  expect(body.items.map((row: { sourceQuoteInternal: boolean }) => row.sourceQuoteInternal)).toEqual([true, false, false])
  const quoteReads = em.find.mock.calls.filter(([entity]) => entity === CpqQuoteConfiguration)
  expect(quoteReads).toHaveLength(1)
  expect(quoteReads[0][1]).toEqual({ id: { $in: [INTERNAL_QUOTE, STANDARD_QUOTE] }, organizationId: 'org', tenantId: 'tenant', isInternal: true })
})
