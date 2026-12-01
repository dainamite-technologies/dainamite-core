/**
 * V-CHG-2 (G-PT-7): POST / PUT /api/cpq/product-charges refuse a
 * `pricingTableId` that does not name a live (not soft-deleted) pricing table
 * in the caller's tenant. An inactive table is accepted.
 */
import { CpqPricingTable, CpqProductCharge } from '../../data/entities'

const em = {
  findOne: jest.fn(),
  create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'new-charge', ...data })),
  assign: jest.fn((entity: Record<string, unknown>, data: Record<string, unknown>) => Object.assign(entity, data)),
  flush: jest.fn(),
}
const ctx = {
  auth: { sub: 'user', tenantId: 'tenant' },
  tenantId: 'tenant',
  organizationId: 'org',
  em,
  container: { resolve: () => ({}) },
}
jest.mock('../context', () => ({
  cpqContextError: jest.requireActual('../context').cpqContextError,
  resolveCpqRouteContext: jest.fn(async () => ctx),
}))

import { POST, PUT } from '../product-charges/route'

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111'
const TABLE_ID = '22222222-2222-4222-8222-222222222222'
const CHARGE_ID = '33333333-3333-4333-8333-333333333333'

const request = (method: 'POST' | 'PUT', body: unknown) =>
  new Request('http://localhost/api/cpq/product-charges', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

const tableCharge = {
  productId: PRODUCT_ID,
  code: 'port',
  name: 'Port',
  chargeType: 'mrc',
  chargeModel: 'flat',
  pricingMethod: 'table',
  pricingTableId: TABLE_ID,
  priceColumnKey: 'list',
}

type TableRow = { id: string; isActive: boolean; deletedAt: Date | null }

/** Applies the `where` like the database would, so the route's filter matters. */
function mockStore(table: TableRow | null, charge: Record<string, unknown> | null = null) {
  em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === CpqProductCharge) return charge
    if (entity !== CpqPricingTable || !table) return null
    const visible = where.id === table.id && (!('deletedAt' in where) || where.deletedAt === table.deletedAt)
    return visible ? table : null
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

describe('POST /api/cpq/product-charges pricing table reference (V-CHG-2)', () => {
  it('creates a charge on a live table', async () => {
    mockStore({ id: TABLE_ID, isActive: true, deletedAt: null })
    const response = await POST(request('POST', tableCharge))
    expect(response.status).toBe(201)
    expect(em.findOne).toHaveBeenCalledWith(
      CpqPricingTable,
      expect.objectContaining({ id: TABLE_ID, organizationId: 'org', tenantId: 'tenant', deletedAt: null }),
    )
  })

  it('accepts an inactive table (it can be re-activated)', async () => {
    mockStore({ id: TABLE_ID, isActive: false, deletedAt: null })
    const response = await POST(request('POST', tableCharge))
    expect(response.status).toBe(201)
  })

  it('rejects a soft-deleted table with 400 V-CHG-2 and saves nothing', async () => {
    mockStore({ id: TABLE_ID, isActive: true, deletedAt: new Date('2026-11-30T00:00:00Z') })
    const response = await POST(request('POST', tableCharge))
    expect(response.status).toBe(400)
    expect((await response.json()).error).toMatch(/^V-CHG-2/)
    expect(em.create).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects a table id that does not exist in the tenant', async () => {
    mockStore(null)
    const response = await POST(request('POST', tableCharge))
    expect(response.status).toBe(400)
    expect((await response.json()).error).toMatch(/^V-CHG-2/)
  })

  it('does not look up a table for a fixed-price charge', async () => {
    mockStore(null)
    const response = await POST(
      request('POST', {
        productId: PRODUCT_ID,
        code: 'setup',
        name: 'Setup',
        chargeType: 'nrc',
        chargeModel: 'flat',
        pricingMethod: 'fixed',
        fixedPrice: '100',
        currencyCode: 'USD',
      }),
    )
    expect(response.status).toBe(201)
    expect(em.findOne).not.toHaveBeenCalledWith(CpqPricingTable, expect.anything())
  })
})

describe('PUT /api/cpq/product-charges pricing table reference (V-CHG-2)', () => {
  const storedCharge = () => ({ id: CHARGE_ID, ...tableCharge, chargeModel: 'flat', pricingMethod: 'table' })

  it('accepts the whole form resent with an unchanged, soft-deleted table id (rename, deactivate)', async () => {
    mockStore({ id: TABLE_ID, isActive: true, deletedAt: new Date('2026-11-30T00:00:00Z') }, storedCharge())
    const response = await PUT(request('PUT', { ...tableCharge, id: CHARGE_ID, name: 'Port (renamed)', isActive: false }))
    expect(response.status).toBe(200)
    expect(em.findOne).not.toHaveBeenCalledWith(CpqPricingTable, expect.anything())
  })

  it('rejects changing the table to a soft-deleted one', async () => {
    const OTHER_TABLE_ID = '44444444-4444-4444-8444-444444444444'
    mockStore({ id: OTHER_TABLE_ID, isActive: true, deletedAt: new Date('2026-11-30T00:00:00Z') }, storedCharge())
    const response = await PUT(request('PUT', { id: CHARGE_ID, pricingTableId: OTHER_TABLE_ID }))
    expect(response.status).toBe(400)
    expect((await response.json()).error).toMatch(/^V-CHG-2/)
    expect(em.assign).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('allows a partial update that does not send pricingTableId', async () => {
    mockStore({ id: TABLE_ID, isActive: true, deletedAt: new Date('2026-11-30T00:00:00Z') }, storedCharge())
    const response = await PUT(request('PUT', { id: CHARGE_ID, isActive: false }))
    expect(response.status).toBe(200)
    expect(em.findOne).not.toHaveBeenCalledWith(CpqPricingTable, expect.anything())
  })

  it('accepts changing to a live table', async () => {
    const OTHER_TABLE_ID = '44444444-4444-4444-8444-444444444444'
    mockStore({ id: OTHER_TABLE_ID, isActive: true, deletedAt: null }, storedCharge())
    const response = await PUT(request('PUT', { id: CHARGE_ID, pricingTableId: OTHER_TABLE_ID }))
    expect(response.status).toBe(200)
  })
})
