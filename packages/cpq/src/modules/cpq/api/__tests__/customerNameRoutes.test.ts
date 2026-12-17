/**
 * The order and asset detail GETs name the customer for a person and a
 * company alike (`customerName`, `customerKind`), so the detail pages never ask the
 * companies list for a person's id and fall back to the raw UUID.
 */
const service: Record<string, jest.Mock> = {}
const ctx = {
  auth: { sub: 'user', tenantId: 'tenant' },
  tenantId: 'tenant',
  organizationId: 'org',
  container: { resolve: () => service },
}
jest.mock('../context', () => ({
  cpqContextError: jest.requireActual('../context').cpqContextError,
  resolveCpqRouteContext: jest.fn(async () => ctx),
}))

import { GET as getOrder } from '../orders/[orderId]/route'
import { GET as getAssets } from '../inventory/assets/route'

const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const PERSON_ID = '22222222-2222-4222-8222-222222222222'
const scope = { organizationId: 'org', tenantId: 'tenant' }

beforeEach(() => {
  for (const key of Object.keys(service)) delete service[key]
})

describe('GET /api/cpq/orders/:orderId', () => {
  it('adds the customer display name to the order', async () => {
    service.getOrder = jest.fn().mockResolvedValue({ id: ORDER_ID, customerId: PERSON_ID, lines: [] })
    service.resolveCustomer = jest.fn().mockResolvedValue({ name: 'Ana Gómez', kind: 'person' })
    const response = await getOrder(new Request(`http://localhost/api/cpq/orders/${ORDER_ID}`), {
      params: Promise.resolve({ orderId: ORDER_ID }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ id: ORDER_ID, customerId: PERSON_ID, lines: [], customerName: 'Ana Gómez', customerKind: 'person' })
    expect(service.resolveCustomer).toHaveBeenCalledWith(PERSON_ID, scope)
  })

  it('answers customerName null when the customer cannot be read', async () => {
    service.getOrder = jest.fn().mockResolvedValue({ id: ORDER_ID, customerId: PERSON_ID, lines: [] })
    service.resolveCustomer = jest.fn().mockResolvedValue(null)
    const response = await getOrder(new Request(`http://localhost/api/cpq/orders/${ORDER_ID}`), {
      params: Promise.resolve({ orderId: ORDER_ID }),
    })
    const body = await response.json()
    expect(body.customerName).toBeNull()
    expect(body.customerKind).toBeNull()
  })
})

describe('GET /api/cpq/inventory/assets?id=', () => {
  it('adds the customer display name to a single asset', async () => {
    service.getAsset = jest.fn().mockResolvedValue({ id: 'a1', customerId: PERSON_ID, name: 'ONT' })
    service.resolveCustomer = jest.fn().mockResolvedValue({ name: 'Ana Gómez', kind: 'person' })
    service.isInternalQuote = jest.fn().mockResolvedValue(false)
    const response = await getAssets(new Request(`http://localhost/api/cpq/inventory/assets?id=${ORDER_ID}`))
    expect(await response.json()).toEqual({ id: 'a1', customerId: PERSON_ID, name: 'ONT', customerName: 'Ana Gómez', customerKind: 'person', sourceQuoteInternal: false })
    expect(service.resolveCustomer).toHaveBeenCalledWith(PERSON_ID, scope)
  })
})
