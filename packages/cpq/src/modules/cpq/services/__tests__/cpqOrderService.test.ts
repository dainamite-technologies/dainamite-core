jest.mock('../../lib/salesListCache', () => {
  const actual = jest.requireActual('../../lib/salesListCache')
  return { ...actual, invalidateSalesListCache: jest.fn(async () => undefined) }
})

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitCpqEvent: jest.fn(async () => undefined) }
})

import { invalidateSalesListCache } from '../../lib/salesListCache'
import { emitCpqEvent } from '../../events'
import {
  CpqOrderConfiguration,
  CpqOrderLineConfiguration,
  CpqProductOffering,
  CpqQuoteConfiguration,
  CpqQuoteLineConfiguration,
  CpqQuoteTargetSubscription,
  CpqProductSpecification,
  CpqInventorySubscription,
  CpqInventorySubscriptionItem,
  CpqSettings,
} from '../../data/entities'
import { SalesOrder } from '@open-mercato/core/modules/sales/data/entities'
import { DefaultCpqOrderService, OrderError, arcOrderLineNames } from '../cpqOrderService'
import { CpqCatalogRuleError } from '../catalogRuleError'
import type { TenantScope } from '../types'

interface MockEm {
  fork: jest.MockedFunction<() => MockEm>
  transactional: jest.MockedFunction<(callback: (em: MockEm) => Promise<unknown>) => Promise<unknown>>
  findOne: jest.MockedFunction<(entity: unknown, where: Record<string, unknown>) => Promise<unknown>>
  find: jest.MockedFunction<
    (entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown[]>
  >
  findAndCount: jest.MockedFunction<
    (entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => Promise<[unknown[], number]>
  >
  create: jest.MockedFunction<(entity: unknown, data: Record<string, unknown>) => unknown>
  persist: jest.MockedFunction<(entity: unknown) => unknown>
  flush: jest.MockedFunction<() => Promise<void>>
}

interface MockInventoryService {
  withEntityManager: jest.MockedFunction<(em: unknown) => MockInventoryService>
  createSubscription: jest.MockedFunction<(input: unknown, scope: unknown) => Promise<unknown>>
  createAsset: jest.MockedFunction<(input: unknown, scope: unknown) => Promise<unknown>>
  transitionSubscriptionStatus: jest.MockedFunction<(id: string, status: string, scope: unknown, options?: unknown) => Promise<unknown>>
  captureFulfillmentValues: jest.MockedFunction<(asset: unknown, patch: unknown, scope: unknown, options?: unknown) => Promise<unknown>>
}

function createMockInventoryService(): MockInventoryService {
  const inventoryService: MockInventoryService = {
    withEntityManager: jest.fn(),
    createSubscription: jest.fn(),
    createAsset: jest.fn(),
    transitionSubscriptionStatus: jest.fn().mockResolvedValue({}),
    captureFulfillmentValues: jest.fn<Promise<unknown>, [unknown, unknown, unknown, unknown?]>(async (asset) => asset),
  }
  // The activation binds the service to its transaction; the mock stays itself.
  inventoryService.withEntityManager.mockReturnValue(inventoryService)
  return inventoryService
}

interface MockNumberGenerator {
  generate: jest.MockedFunction<(input: unknown) => Promise<{ number: string }>>
}

function createMockEm(): MockEm {
  const em: MockEm = {
    fork: jest.fn(),
    transactional: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
    findAndCount: jest.fn(),
    create: jest.fn().mockImplementation((_e, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation((callback) => callback(em))
  return em
}

function createService(): {
  em: MockEm
  inventoryService: MockInventoryService
  numberGenerator: MockNumberGenerator
  service: DefaultCpqOrderService
} {
  const em = createMockEm()
  const inventoryService = createMockInventoryService()
  const numberGenerator: MockNumberGenerator = {
    generate: jest.fn().mockResolvedValue({ number: 'ORD-0001' }),
  }
  const service = new DefaultCpqOrderService({
    em: em as unknown as never,
    cpqInventoryService: inventoryService as unknown as never,
    salesDocumentNumberGenerator: numberGenerator as unknown as never,
  })
  return { em, inventoryService, numberGenerator, service }
}

const SCOPE: TenantScope = {
  tenantId: '00000000-0000-0000-0000-000000000001',
  organizationId: '00000000-0000-0000-0000-000000000002',
}

describe('OrderError', () => {
  it('carries status code and message', () => {
    const err = new OrderError(409, 'Cannot transition')
    expect(err.status).toBe(409)
    expect(err.message).toBe('Cannot transition')
    expect(err.name).toBe('OrderError')
    expect(err).toBeInstanceOf(Error)
  })
})

describe('DefaultCpqOrderService.convertQuoteToOrder — guard rails', () => {
  it('throws 404 when neither id nor quoteId match', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce(null) // first lookup by id
    em.findOne.mockResolvedValueOnce(null) // fallback by quoteId

    await expect(service.convertQuoteToOrder('missing', SCOPE)).rejects.toMatchObject({
      status: 404,
      message: 'Quote not found',
    })
  })

  it('throws 409 when quote is in cancelled status', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce({
      id: 'q1',
      cpqStatus: 'cancelled',
      pricingSummary: null,
      currencyCode: 'USD',
      customerId: 'cust',
    })

    await expect(service.convertQuoteToOrder('q1', SCOPE)).rejects.toMatchObject({
      status: 409,
      message: "Cannot convert a quote in 'cancelled' status",
    })
  })

  it('throws 409 when quote is in rejected status', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce({
      id: 'q1',
      cpqStatus: 'rejected',
      pricingSummary: null,
      currencyCode: 'USD',
      customerId: 'cust',
    })

    await expect(service.convertQuoteToOrder('q1', SCOPE)).rejects.toMatchObject({
      status: 409,
    })
  })

  it('throws 422 when quote has no line items', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce({
      id: 'q1',
      cpqStatus: 'accepted',
      pricingSummary: null,
      currencyCode: 'USD',
      customerId: 'cust',
    })
    em.find.mockResolvedValueOnce([]) // no lines

    await expect(service.convertQuoteToOrder('q1', SCOPE)).rejects.toMatchObject({
      status: 422,
      message: 'Cannot convert a quote with no line items',
    })
  })

  it('throws 409 when quote has already been converted (existing CpqOrderConfiguration)', async () => {
    const { em, service } = createService()
    em.findOne
      .mockResolvedValueOnce({
        id: 'q1',
        cpqStatus: 'accepted',
        pricingSummary: null,
        currencyCode: 'USD',
        customerId: 'cust',
      })
      // The guard: there's already an order for this quote
      .mockResolvedValueOnce({
        id: 'existing-order-config',
        orderId: 'existing-sales-order-id',
      })

    await expect(service.convertQuoteToOrder('q1', SCOPE)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('existing-sales-order-id'),
    })
    // Conversion never proceeds past the guard — no `find` for quote lines.
    expect(em.find).not.toHaveBeenCalled()
  })

  it('falls back to lookup-by-quoteId when lookup-by-id misses', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce(null) // id miss
    em.findOne.mockResolvedValueOnce({
      id: 'q1',
      cpqStatus: 'cancelled', // we re-throw so we don't have to mock the full happy path
      pricingSummary: null,
      currencyCode: 'USD',
      customerId: 'cust',
    })

    await expect(service.convertQuoteToOrder('quote-number-1', SCOPE)).rejects.toMatchObject({
      status: 409,
    })

    // Two lookups: by id, then by quoteId
    expect(em.findOne).toHaveBeenCalledTimes(2)
    const [, secondWhere] = em.findOne.mock.calls[1]
    expect(secondWhere).toMatchObject({ quoteId: 'quote-number-1' })
  })
})

describe('DefaultCpqOrderService.transitionOrderStatus — state machine guard', () => {
  beforeEach(() => (invalidateSalesListCache as jest.Mock).mockClear())

  it('throws 409 when target is not in CPQ_ORDER_TRANSITIONS for current status', async () => {
    const { em, service } = createService()
    em.findOne
      .mockResolvedValueOnce({
        id: 'oc1',
        orderId: 'o1',
        cpqStatus: 'draft',
        pricingSummary: null,
      })
      .mockResolvedValueOnce({ id: 'o1', status: 'draft' })

    await expect(service.transitionOrderStatus('oc1', 'fulfilled', SCOPE)).rejects.toMatchObject({
      status: 409,
      message: "Cannot transition from 'draft' to 'fulfilled'",
    })
    expect(invalidateSalesListCache).not.toHaveBeenCalled()
  })

  it('throws 409 from a terminal status (cancelled has empty transitions)', async () => {
    const { em, service } = createService()
    em.findOne
      .mockResolvedValueOnce({ id: 'oc1', orderId: 'o1', cpqStatus: 'cancelled' })
      .mockResolvedValueOnce({ id: 'o1', status: 'cancelled' })

    await expect(service.transitionOrderStatus('oc1', 'active', SCOPE)).rejects.toMatchObject({
      status: 409,
    })
  })

  it('throws 409 from fulfilled (also terminal)', async () => {
    const { em, service } = createService()
    em.findOne
      .mockResolvedValueOnce({ id: 'oc1', orderId: 'o1', cpqStatus: 'fulfilled' })
      .mockResolvedValueOnce({ id: 'o1', status: 'fulfilled' })

    await expect(service.transitionOrderStatus('oc1', 'active', SCOPE)).rejects.toMatchObject({
      status: 409,
    })
  })

  it('persists draft → cancelled and maps the sales-order status', async () => {
    const { em, service } = createService()
    const orderConfig: { id: string; orderId: string; cpqStatus: string; pricingSummary: null; customerId: string; currencyCode: string; sourceQuoteId: null; activatedAt: null; createdAt: Date } = {
      id: 'oc1',
      orderId: 'o1',
      cpqStatus: 'draft',
      pricingSummary: null,
      customerId: 'cust',
      currencyCode: 'USD',
      sourceQuoteId: null,
      activatedAt: null,
      createdAt: new Date(),
    }
    const salesOrder: { id: string; status: string; orderNumber: string } = { id: 'o1', status: 'draft', orderNumber: 'ORD-0001' }

    em.findOne
      .mockResolvedValueOnce(orderConfig)
      .mockResolvedValueOnce(salesOrder)
    em.find.mockResolvedValueOnce([]) // no lines

    const result = await service.transitionOrderStatus('oc1', 'cancelled', SCOPE)

    expect(orderConfig.cpqStatus).toBe('cancelled')
    expect(salesOrder.status).toBe('cancelled')
    expect(em.flush).toHaveBeenCalled()
    expect(result.cpqStatus).toBe('cancelled')
    // The core SalesOrder status changed: the cached /api/sales/orders pages go, after the flush.
    const clear = invalidateSalesListCache as jest.MockedFunction<typeof invalidateSalesListCache>
    expect(clear).toHaveBeenCalledWith('sales.order', [{ id: 'o1', tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId }], 'order_status')
    expect(em.flush.mock.invocationCallOrder[0]).toBeLessThan(clear.mock.invocationCallOrder[clear.mock.calls.length - 1])
  })

  it('persists draft → pending_activation', async () => {
    const { em, service } = createService()
    const orderConfig = {
      id: 'oc1',
      orderId: 'o1',
      cpqStatus: 'draft',
      pricingSummary: null,
      customerId: 'cust',
      currencyCode: 'USD',
      sourceQuoteId: null,
      activatedAt: null,
      createdAt: new Date(),
    }
    const salesOrder = { id: 'o1', status: 'draft', orderNumber: 'ORD-0001' }
    em.findOne.mockResolvedValueOnce(orderConfig).mockResolvedValueOnce(salesOrder)
    em.find.mockResolvedValueOnce([])

    const result = await service.transitionOrderStatus('oc1', 'pending_activation', SCOPE)

    expect(orderConfig.cpqStatus).toBe('pending_activation')
    expect(salesOrder.status).toBe('pending') // mapped via CPQ_TO_SALES_ORDER_STATUS
    expect(result.cpqStatus).toBe('pending_activation')
  })

  it('persists active → fulfilled and maps the sales-order status', async () => {
    const { em, service } = createService()
    const orderConfig = {
      id: 'oc1',
      orderId: 'o1',
      cpqStatus: 'active',
      pricingSummary: null,
      customerId: 'cust',
      currencyCode: 'USD',
      sourceQuoteId: null,
      activatedAt: new Date(),
      createdAt: new Date(),
    }
    const salesOrder = { id: 'o1', status: 'active', orderNumber: 'ORD-0001' }
    em.findOne.mockResolvedValueOnce(orderConfig).mockResolvedValueOnce(salesOrder)
    em.find.mockResolvedValueOnce([])

    const result = await service.transitionOrderStatus('oc1', 'fulfilled', SCOPE)

    expect(orderConfig.cpqStatus).toBe('fulfilled')
    expect(salesOrder.status).toBe('fulfilled')
    expect(result.cpqStatus).toBe('fulfilled')
  })

  it('throws 404 when order config lookup fails (both id and orderId)', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null)

    await expect(service.transitionOrderStatus('missing', 'cancelled', SCOPE)).rejects.toMatchObject({
      status: 404,
      message: 'Order not found',
    })
  })
})

describe('DefaultCpqOrderService.activateOrder — guard rails', () => {
  it('throws 409 when current status is not draft or pending_activation', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce({
      id: 'oc1',
      orderId: 'o1',
      cpqStatus: 'active',
    })

    await expect(service.activateOrder('oc1', SCOPE)).rejects.toMatchObject({
      status: 409,
      message: "Cannot activate order in 'active' status",
    })
  })

  it('throws 409 from cancelled', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce({
      id: 'oc1',
      orderId: 'o1',
      cpqStatus: 'cancelled',
    })

    await expect(service.activateOrder('oc1', SCOPE)).rejects.toMatchObject({
      status: 409,
    })
  })

  it('skips inventory creation when there are no eligible lines', async () => {
    const { em, inventoryService, service } = createService()
    em.findOne
      .mockResolvedValueOnce({
        id: 'oc1',
        orderId: 'o1',
        cpqStatus: 'draft',
        pricingSummary: { nrcTotal: 0, mrcTotal: 0, currencyCode: 'USD' },
        customerId: 'cust',
        currencyCode: 'USD',
        sourceQuoteId: null,
        activatedAt: null,
        createdAt: new Date(),
      })
      .mockResolvedValueOnce({ id: 'o1', status: 'draft', orderNumber: 'ORD-1' })
    em.find.mockResolvedValueOnce([]) // no order lines (twice — initial + after activate)
    em.find.mockResolvedValueOnce([])

    const result = await service.activateOrder('oc1', SCOPE)

    expect(inventoryService.createSubscription).not.toHaveBeenCalled()
    expect(inventoryService.createAsset).not.toHaveBeenCalled()
    expect(result.cpqStatus).toBe('active')
  })
})

describe('DefaultCpqOrderService.listOrders', () => {
  it('clamps pageSize to [1, 100]', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([[], 0])

    await service.listOrders({ pageSize: 500 }, SCOPE)
    const [, , options] = em.findAndCount.mock.calls[0]
    expect(options).toMatchObject({ limit: 100 })
  })

  it('clamps page to >= 1', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([[], 0])

    const result = await service.listOrders({ page: -5 }, SCOPE)
    expect(result.page).toBe(1)
    const [, , options] = em.findAndCount.mock.calls[0]
    expect(options).toMatchObject({ offset: 0 })
  })

  it('uses default page=1 and pageSize=50 when not specified', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([[], 0])

    const result = await service.listOrders({}, SCOPE)
    expect(result.page).toBe(1)
    expect(result.pageSize).toBe(50)
  })

  it('applies customerId filter', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([[], 0])

    await service.listOrders({ customerId: 'cust-1' }, SCOPE)
    const [, where] = em.findAndCount.mock.calls[0]
    expect(where).toMatchObject({ customerId: 'cust-1' })
  })

  it('applies sourceQuoteId filter', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([[], 0])

    await service.listOrders({ sourceQuoteId: 'q-1' }, SCOPE)
    const [, where] = em.findAndCount.mock.calls[0]
    expect(where).toMatchObject({ sourceQuoteId: 'q-1' })
  })

  it('maps salesOrderId filter to the orderId column on CpqOrderConfiguration', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([[], 0])

    await service.listOrders({ salesOrderId: 'sales-1' }, SCOPE)
    const [, where] = em.findAndCount.mock.calls[0]
    expect(where).toMatchObject({ orderId: 'sales-1' })
  })

  it('passes a single cpqStatus as a scalar', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([[], 0])

    await service.listOrders({ cpqStatus: 'active' }, SCOPE)
    const [, where] = em.findAndCount.mock.calls[0]
    expect(where).toMatchObject({ cpqStatus: 'active' })
  })

  it('translates an array cpqStatus into a $in filter', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([[], 0])

    await service.listOrders({ cpqStatus: ['active', 'fulfilled'] }, SCOPE)
    const [, where] = em.findAndCount.mock.calls[0]
    expect(where).toMatchObject({ cpqStatus: { $in: ['active', 'fulfilled'] } })
  })

  it('searches by order number and customer name, never with text on the uuid columns', async () => {
    const { em, service } = createService()
    em.find.mockResolvedValueOnce([{ id: 'o1' }])
    em.findAndCount.mockResolvedValueOnce([[], 0])

    await service.listOrders({ search: 'Carlos', searchCustomerIds: ['cust-1'] }, SCOPE)
    const [, where] = em.findAndCount.mock.calls[0]
    expect(where.$or).toEqual([
      { orderId: { $in: ['o1'] } },
      { customerId: { $in: ['cust-1'] } },
    ])
  })

  it('looks up sales orders for the page and merges orderNumber into items', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([
      [
        { id: 'oc1', orderId: 'o1', cpqStatus: 'active' },
        { id: 'oc2', orderId: 'o2', cpqStatus: 'draft' },
      ],
      2,
    ])
    em.find.mockResolvedValueOnce([
      { id: 'o1', orderNumber: 'ORD-001' },
      { id: 'o2', orderNumber: 'ORD-002' },
    ])

    const result = await service.listOrders({}, SCOPE)
    expect(result.items[0]).toMatchObject({ orderNumber: 'ORD-001' })
    expect(result.items[1]).toMatchObject({ orderNumber: 'ORD-002' })
    expect(result.total).toBe(2)
    expect(result.totalPages).toBe(1)
  })

  it('returns null orderNumber when sales order is missing for a config', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([
      [{ id: 'oc1', orderId: 'o1', cpqStatus: 'active' }],
      1,
    ])
    em.find.mockResolvedValueOnce([]) // no sales orders matching

    const result = await service.listOrders({}, SCOPE)
    expect(result.items[0].orderNumber).toBeNull()
  })

  it('skips the sales-order lookup when no configs were returned', async () => {
    const { em, service } = createService()
    em.findAndCount.mockResolvedValueOnce([[], 0])

    const result = await service.listOrders({}, SCOPE)
    expect(em.find).not.toHaveBeenCalled()
    expect(result.items).toEqual([])
  })
})

describe('DefaultCpqOrderService.getOrder', () => {
  it('throws 404 when order config is not found', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null)

    await expect(service.getOrder('missing', SCOPE)).rejects.toMatchObject({
      status: 404,
      message: 'Order not found',
    })
  })

  it('throws 404 when sales order is missing (orphan config)', async () => {
    const { em, service } = createService()
    em.findOne
      .mockResolvedValueOnce({ id: 'oc1', orderId: 'o-missing', cpqStatus: 'draft' })
      .mockResolvedValueOnce(null) // sales order missing

    await expect(service.getOrder('oc1', SCOPE)).rejects.toMatchObject({
      status: 404,
      message: 'Sales order not found',
    })
  })

  it('builds an OrderResult and resolves offering names per line', async () => {
    const { em, service } = createService()
    const now = new Date('2026-04-01T00:00:00Z')
    em.findOne
      .mockResolvedValueOnce({
        id: 'oc1',
        orderId: 'o1',
        cpqStatus: 'active',
        customerId: 'cust',
        currencyCode: 'USD',
        sourceQuoteId: 'q1',
        pricingSummary: { nrcTotal: 100, mrcTotal: 50 },
        activatedAt: now,
        createdAt: now,
      })
      .mockResolvedValueOnce({ id: 'o1', orderNumber: 'ORD-0042' })
      // resolveOfferingInfo (called once per line):
      .mockResolvedValueOnce({ name: 'GIX Access Port', offeringType: 'simple' })

    em.find.mockResolvedValueOnce([
      {
        orderLineId: 'line-1',
        offeringId: 'off-1',
        productId: null,
        specId: 'spec-1',
        action: 'add',
        parentLineId: null,
        quantity: 2,
        configuration: { dc: 'eu' },
        startDate: null,
        termMonths: 12,
        endDate: null,
        nrcTotal: 100,
        mrcTotal: 50,
        charges: null,
        sourceQuoteLineId: 'ql-1',
      },
    ])

    const result = await service.getOrder('oc1', SCOPE)

    expect(result).toMatchObject({
      id: 'oc1',
      orderId: 'o1',
      orderNumber: 'ORD-0042',
      cpqStatus: 'active',
      customerId: 'cust',
      currencyCode: 'USD',
      pricingSummary: { nrcTotal: 100, mrcTotal: 50, currencyCode: 'USD' },
    })
    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]).toMatchObject({
      lineId: 'line-1',
      offeringId: 'off-1',
      offeringName: 'GIX Access Port',
      offeringType: 'simple',
      quantity: 2,
      termMonths: 12,
      nrcTotal: 100,
      mrcTotal: 50,
    })
  })

  it.each([
    [{ id: 'q1', quoteType: 'new', isInternal: true }, true],
    [{ id: 'q1', quoteType: 'new', isInternal: false }, false],
    [null, false],
  ])('returns sourceQuoteInternal from the source quote (spec 2026-12-15, C1): %j -> %s', async (sourceQuote, expected) => {
    const { em, service } = createService()
    em.findOne.mockImplementation(async (entity: unknown) => {
      if (entity === CpqOrderConfiguration) {
        return { id: 'oc1', orderId: 'o1', cpqStatus: 'draft', customerId: 'cust', currencyCode: 'USD', sourceQuoteId: 'q1', pricingSummary: null, activatedAt: null, createdAt: new Date() }
      }
      if (entity === SalesOrder) return { id: 'o1', orderNumber: 'ORD-0001' }
      if (entity === CpqQuoteConfiguration) return sourceQuote
      return null
    })

    const result = await service.getOrder('oc1', SCOPE)

    expect(result.sourceQuoteId).toBe('q1')
    expect(result.sourceQuoteInternal).toBe(expected)
  })

  it('reports sourceQuoteInternal false for an order without a source quote', async () => {
    const { em, service } = createService()
    em.findOne
      .mockResolvedValueOnce({ id: 'oc1', orderId: 'o1', cpqStatus: 'draft', customerId: 'cust', currencyCode: 'USD', sourceQuoteId: null, pricingSummary: null, activatedAt: null, createdAt: new Date() })
      .mockResolvedValueOnce({ id: 'o1', orderNumber: 'ORD-0001' })

    const result = await service.getOrder('oc1', SCOPE)

    expect(result.sourceQuoteInternal).toBe(false)
  })

  it('falls back to "Configured Item" when offering is null on a line', async () => {
    const { em, service } = createService()
    em.findOne
      .mockResolvedValueOnce({
        id: 'oc1',
        orderId: 'o1',
        cpqStatus: 'draft',
        customerId: 'cust',
        currencyCode: 'USD',
        sourceQuoteId: null,
        pricingSummary: null,
        activatedAt: null,
        createdAt: new Date(),
      })
      .mockResolvedValueOnce({ id: 'o1', orderNumber: 'ORD-0001' })
    em.find.mockResolvedValueOnce([
      {
        orderLineId: 'line-1',
        offeringId: null,
        productId: null,
        specId: null,
        action: 'add',
        parentLineId: null,
        quantity: 1,
        configuration: {},
        startDate: null,
        termMonths: null,
        endDate: null,
        nrcTotal: 0,
        mrcTotal: 0,
        charges: null,
        sourceQuoteLineId: null,
      },
    ])

    const result = await service.getOrder('oc1', SCOPE)
    expect(result.lines[0].offeringName).toBe('Configured Item')
    expect(result.lines[0].offeringType).toBeNull()
  })
})


describe('conversion stored-adjustment baseline', () => {
  it.each([false, true])('converts valid stored offers and refuses invalid snapshots (invalid=%s)', async (invalid) => {
    const { em, service } = createService()
    const charges = [{ chargeCode: 'fee', chargeType: 'mrc', pricingMethod: 'flat', quantity: 1, unitPrice: 80, totalPrice: 80,
      listUnitPrice: 120, listTotalPrice: 120, standardUnitPrice: 100, standardTotalPrice: 100, currencyCode: 'USD',
      adjustmentErrors: invalid ? [{ adjustmentId: 'a', quoteLineId: 'line', code: 'ABOVE_STANDARD' }] : [] }]
    em.findOne.mockResolvedValueOnce({ id: 'quote', quoteId: 'sales', cpqStatus: 'accepted', currencyCode: 'USD', customerId: 'customer', pricingSummary: { nrcTotal: 0, mrcTotal: 80 } })
      .mockResolvedValueOnce(null) // no existing order
    em.find.mockResolvedValueOnce([{ quoteLineId: 'line', quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '80', charges,
      configuration: { _arcPriceFrozen: true, _arcRepriced: true }, offeringId: null }]).mockResolvedValueOnce([])
    em.create.mockImplementation((_entity, values: Record<string, unknown>) => ({ createdAt: new Date(), ...values }))
    if (invalid) {
      await expect(service.convertQuoteToOrder('quote', SCOPE)).rejects.toMatchObject({ status: 422, message: 'ADJUSTMENT_INVALID', details: { lineId: 'line', code: 'ABOVE_STANDARD' } })
      expect(em.create).not.toHaveBeenCalled()
      return
    }
    await service.convertQuoteToOrder('quote', SCOPE)
    expect(em.create).toHaveBeenCalledWith(CpqOrderLineConfiguration, expect.objectContaining({ charges, mrcTotal: '80' }))
    const orderLine = em.create.mock.calls.find(([entity]) => entity === CpqOrderLineConfiguration)?.[1]
    expect(orderLine?.configuration).not.toHaveProperty('_arcPriceFrozen')
    expect(orderLine?.configuration).not.toHaveProperty('_arcRepriced')
  })
})

describe('conversion of a quote with an incomplete bundle (#124)', () => {
  const quoteWith = (errors: unknown[]) => ({
    id: 'quote', quoteId: 'sales', cpqStatus: 'accepted', currencyCode: 'USD', customerId: 'customer',
    pricingSummary: { nrcTotal: 0, mrcTotal: 0 }, validationResult: { valid: errors.length === 0, errors },
  })
  const bundleLine = { quoteLineId: 'L1', quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '0', charges: [], configuration: {}, offeringId: 'b' }

  it('refuses with 422 BUNDLE_INCOMPLETE and lists the stored V-QBUN errors', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce(quoteWith([
      { lineId: 'L1', type: 'bundle_slot', slotGroup: 'cpe', slotName: 'CPE', message: 'V-QBUN-1: CPE requires at least 1 component(s) (0 selected)' },
    ])).mockResolvedValueOnce(null) // no existing order
    em.find.mockResolvedValueOnce([bundleLine]).mockResolvedValueOnce([])

    await expect(service.convertQuoteToOrder('quote', SCOPE)).rejects.toMatchObject({
      status: 422,
      message: 'BUNDLE_INCOMPLETE',
      details: { errors: [{ lineId: 'L1', slotGroup: 'cpe', slotName: 'CPE', message: expect.stringMatching(/^V-QBUN-1/) }] },
    })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('does not block on other stored validation errors (unchanged behaviour)', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce(quoteWith([{ lineId: 'L1', type: 'attribute', message: 'speed is required' }]))
      .mockResolvedValueOnce(null)
    em.find.mockResolvedValueOnce([bundleLine]).mockResolvedValueOnce([])
    em.create.mockImplementation((_entity, values: Record<string, unknown>) => ({ createdAt: new Date(), ...values }))

    await expect(service.convertQuoteToOrder('quote', SCOPE)).resolves.toBeDefined()
  })
})

describe('conversion of a quote with a component-only offering (#133)', () => {
  const quote = {
    id: 'quote', quoteId: 'sales', cpqStatus: 'accepted', currencyCode: 'USD', customerId: 'customer',
    pricingSummary: { nrcTotal: 0, mrcTotal: 0 }, validationResult: { valid: true, errors: [] },
  }
  const line = (overrides: Record<string, unknown>) => ({
    quoteLineId: 'L1', quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '0', charges: [], configuration: {}, offeringId: 'ont', ...overrides,
  })
  const ont = { id: 'ont', code: 'ONT', isSellable: false }

  function arrange(lines: unknown[]) {
    const ctx = createService()
    ctx.em.findOne.mockResolvedValueOnce(quote).mockResolvedValueOnce(null) // no existing order
    ctx.em.find.mockImplementation(async (entity) => {
      if (entity === CpqQuoteLineConfiguration) return lines
      if (entity === CpqProductOffering) return [ont]
      return []
    })
    return ctx
  }

  it('refuses a top-level line with 422 V-QLINE-1', async () => {
    const { em, service } = arrange([line({})])
    await expect(service.convertQuoteToOrder('quote', SCOPE)).rejects.toMatchObject({
      status: 422,
      message: 'V-QLINE-1',
      details: { errors: [{ lineId: 'L1', offeringId: 'ont', message: 'V-QLINE-1: Offering ONT can only be sold as part of a bundle' }] },
    })
    expect(em.create).not.toHaveBeenCalled()
  })

  const bundleLine = line({ quoteLineId: 'B1', offeringId: 'bundle' })

  it.each([
    ['a child line under a bundle line of the quote', [bundleLine, line({ parentLineId: 'B1' })]],
    ['a line bound to a subscription item', [line({ sourceSubscriptionItemId: 'item-1', action: 'modify' })]],
    ['a server-made ARC mirror line', [line({ action: 'cancel', configuration: { _arcMirroredFromItemId: 'item-1' } })]],
  ])('does not refuse %s', async (_label, lines) => {
    const { service } = arrange(lines)
    // The mocks are minimal, so conversion may fail later; it must not fail on sellability.
    const outcome = await service.convertQuoteToOrder('quote', SCOPE).catch((err: unknown) => err)
    expect((outcome as { message?: string } | undefined)?.message).not.toBe('V-QLINE-1')
  })

  it.each([
    ['a child line whose parent is not on the quote', line({ parentLineId: 'missing' })],
    ['a line that only claims a non-add action', line({ action: 'cancel' })],
  ])('refuses %s', async (_label, candidate) => {
    const { service } = arrange([candidate])
    await expect(service.convertQuoteToOrder('quote', SCOPE)).rejects.toMatchObject({ status: 422, message: 'V-QLINE-1' })
  })
})


describe('getOrderCustomerFields', () => {
  it('names the customer from the customer record when the sales order has no snapshot (API-created order)', async () => {
    const { em, service } = createService()
    em.findOne.mockImplementation(async (entity: unknown) => {
      const name = (entity as { name?: string }).name
      if (name === 'CpqOrderConfiguration') return { id: 'order', orderId: 'sales-order', customerId: 'cust-1' }
      if (name === 'SalesOrder') return { id: 'sales-order', customerSnapshot: null }
      if (name === 'CustomerEntity') return { id: 'cust-1', displayName: '  Ramp Demo Sp. z o.o. ' }
      return null
    })
    await expect(service.getOrderCustomerFields('order', SCOPE)).resolves.toMatchObject({ customerName: 'Ramp Demo Sp. z o.o.' })
  })

  it('keeps the snapshot name and never reads the customer record when the snapshot has one', async () => {
    const { em, service } = createService()
    em.findOne.mockImplementation(async (entity: unknown) => {
      const name = (entity as { name?: string }).name
      if (name === 'CpqOrderConfiguration') return { id: 'order', orderId: 'sales-order', customerId: 'cust-1' }
      if (name === 'SalesOrder') return { id: 'sales-order', customerSnapshot: { customer: { displayName: 'Snapshot Co' } } }
      return null
    })
    const fields = await service.getOrderCustomerFields('order', SCOPE)
    expect(fields.customerName).toBe('Snapshot Co')
    expect(em.findOne.mock.calls.some(([entity]) => (entity as { name?: string }).name === 'CustomerEntity')).toBe(false)
  })
})

describe('unpriceable charges block conversion and activation (PRICING_UNAVAILABLE, xd-186 G-PT-7)', () => {
  const flagged = {
    chargeCode: 'port-mrc', chargeName: 'Port MRC', chargeType: 'mrc', pricingMethod: 'flat', quantity: 1,
    unitPrice: 0, totalPrice: 0, currencyCode: 'USD', pricingUnavailable: 'pricing_table_unavailable',
  }
  const priced = { ...flagged, chargeCode: 'setup', chargeName: 'Setup', chargeType: 'nrc', unitPrice: 100, totalPrice: 100, pricingUnavailable: undefined }
  const expectedError = {
    lineId: 'L1',
    chargeCode: 'port-mrc',
    chargeName: 'Port MRC',
    message: 'V-LINE-2: Charge "Port MRC" (port-mrc) cannot be priced: its pricing table is missing, inactive or deleted',
  }

  it('refuses conversion with 422 PRICING_UNAVAILABLE naming the charge, and creates nothing', async () => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce({
      id: 'quote', quoteId: 'sales', cpqStatus: 'accepted', currencyCode: 'USD', customerId: 'customer',
      pricingSummary: { nrcTotal: 100, mrcTotal: 0 }, validationResult: { valid: false, errors: [] },
    }).mockResolvedValueOnce(null) // no existing order
    em.find.mockResolvedValueOnce([
      { quoteLineId: 'L1', quantity: 1, action: 'add', nrcTotal: '100', mrcTotal: '0', charges: [priced, flagged], configuration: {}, offeringId: null },
    ]).mockResolvedValueOnce([])

    await expect(service.convertQuoteToOrder('quote', SCOPE)).rejects.toMatchObject({
      status: 422,
      message: 'PRICING_UNAVAILABLE',
      details: { message: expect.stringMatching(/move the quote back to ready, recalculate it, and send it to the customer again/), errors: [expectedError] },
    })
    expect(em.create).not.toHaveBeenCalled()
  })

  function arrangeActivation(opts: { orderLineCharges: unknown[]; sourceQuote?: Record<string, unknown>; quoteLineCharges?: unknown[] }) {
    const ctx = createService()
    const order = {
      id: 'oc1', orderId: 'o1', cpqStatus: 'draft', customerId: 'cust', currencyCode: 'USD',
      pricingSummary: { nrcTotal: 0, mrcTotal: 0, currencyCode: 'USD' }, sourceQuoteId: opts.sourceQuote ? 'quote' : null,
      activatedAt: null, createdAt: new Date(),
    }
    ctx.em.findOne.mockImplementation(async (entity) => {
      if (entity === CpqOrderConfiguration) return order
      if (entity === CpqQuoteConfiguration) return opts.sourceQuote ?? null
      return { id: 'o1', status: 'draft', orderNumber: 'ORD-1' } // SalesOrder
    })
    ctx.em.find.mockImplementation(async (entity) => {
      if (entity === CpqOrderLineConfiguration) {
        return [{ orderLineId: 'L1', quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '0', charges: opts.orderLineCharges, configuration: {} }]
      }
      if (entity === CpqQuoteTargetSubscription) return [{ id: 't1', subscriptionId: 'sub-1' }]
      if (entity === CpqQuoteLineConfiguration) {
        return [{ quoteLineId: 'L1', quantity: 1, action: 'modify', nrcTotal: '0', mrcTotal: '0', charges: opts.quoteLineCharges ?? [], configuration: {}, targetSubscriptionId: 'sub-1' }]
      }
      return []
    })
    return ctx
  }

  it('refuses activation of a new-sale order line with an unpriceable charge (defence in depth)', async () => {
    const { em, inventoryService, service } = arrangeActivation({ orderLineCharges: [flagged] })
    await expect(service.activateOrder('oc1', SCOPE)).rejects.toMatchObject({
      status: 422,
      message: 'PRICING_UNAVAILABLE',
      details: { errors: [expectedError] },
    })
    expect(inventoryService.createSubscription).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses ARC activation when a source quote line (the re-rate input) carries an unpriceable charge', async () => {
    const { em, service } = arrangeActivation({
      orderLineCharges: [priced],
      sourceQuote: { id: 'quote', quoteType: 'renew' },
      quoteLineCharges: [flagged],
    })
    await expect(service.activateOrder('oc1', SCOPE)).rejects.toMatchObject({
      status: 422,
      message: 'PRICING_UNAVAILABLE',
      details: { errors: [expectedError] },
    })
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('activateOrder with an installation date (spec 2026-12-10 UC-C1, CD6, CA1)', () => {
  const NOW = new Date('2026-12-09T10:30:00.000Z')

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'] })
    ;(invalidateSalesListCache as jest.Mock).mockClear()
    ;(emitCpqEvent as jest.Mock).mockClear()
  })
  afterEach(() => jest.useRealTimers())

  /** A new-sale order with one service line (MRC 50) and one ONT device line (NRC 100) under it. */
  function arrangeNewSale(opts: { allowFutureProcessingDates?: boolean; allowActivationBeforeOrderDate?: boolean; subscriptionNaming?: 'lines' | 'code' } = {}) {
    const ctx = createService()
    const order = {
      id: 'oc1', orderId: 'o1', cpqStatus: 'pending_activation', customerId: 'cust', currencyCode: 'EUR',
      pricingSummary: { nrcTotal: 100, mrcTotal: 50, currencyCode: 'EUR' }, sourceQuoteId: null,
      activatedAt: null as Date | null, createdAt: new Date('2026-12-01T08:00:00.000Z'),
    }
    const salesOrder = { id: 'o1', status: 'draft', orderNumber: 'ORD-1', placedAt: null as Date | null }
    const lines = [
      { orderLineId: 'L1', specId: 'spec-svc', offeringId: null, parentLineId: null, quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '50', charges: [], configuration: { offeringName: 'Fiber 300' }, startDate: null },
      { orderLineId: 'L2', specId: 'spec-ont', offeringId: null, parentLineId: 'L1', quantity: 1, action: 'add', nrcTotal: '100', mrcTotal: '0', charges: [], configuration: { offeringName: 'ONT' }, startDate: null },
    ]
    ctx.em.findOne.mockImplementation(async (entity) => {
      if (entity === CpqOrderConfiguration) return order
      if (entity === SalesOrder) return salesOrder
      // Activation reads the settings for the subscription naming (and a dated activation for its date rules).
      if (entity === CpqSettings) {
        return {
          id: 's-1',
          allowFutureProcessingDates: opts.allowFutureProcessingDates ?? false,
          allowActivationBeforeOrderDate: opts.allowActivationBeforeOrderDate ?? false,
          subscriptionNaming: opts.subscriptionNaming ?? 'lines',
        }
      }
      return null
    })
    ctx.em.find.mockImplementation(async (entity) => {
      if (entity === CpqOrderLineConfiguration) return lines
      if (entity === CpqProductSpecification) return [{ id: 'spec-svc', isAssetizable: false }, { id: 'spec-ont', isAssetizable: true }]
      if (entity === CpqInventorySubscriptionItem) return [{ id: 'item-1', parentItemId: null }]
      return []
    })
    ctx.inventoryService.createSubscription.mockResolvedValue({ id: 'sub-1' })
    ctx.inventoryService.createAsset.mockResolvedValue({ id: 'asset-1' })
    return { ...ctx, order, salesOrder }
  }

  function activatedEventPayload(): Record<string, unknown> {
    const call = (emitCpqEvent as jest.Mock).mock.calls.find(([id]) => id === 'cpq.subscription.activated')
    if (!call) throw new Error('cpq.subscription.activated was not emitted')
    return call[1] as Record<string, unknown>
  }

  it('without options activates today and leaves the subscription pending (unchanged behaviour)', async () => {
    const { em, inventoryService, service, order, salesOrder } = arrangeNewSale()

    const result = await service.activateOrder('oc1', SCOPE)

    expect(result.cpqStatus).toBe('active')
    expect(order.activatedAt).toEqual(NOW)
    expect(salesOrder.placedAt).toEqual(NOW)
    expect(inventoryService.createAsset).toHaveBeenCalledWith(expect.objectContaining({ purchaseDate: '2026-12-09' }), SCOPE)
    expect(inventoryService.transitionSubscriptionStatus).not.toHaveBeenCalled()
    expect(activatedEventPayload()).toMatchObject({ subscriptionId: 'sub-1', activationDate: '2026-12-09' })
    // CA1: one transaction on a clean fork.
    expect(em.transactional).toHaveBeenCalledWith(expect.any(Function), { clear: true })
    // The default naming keeps the offerings' name.
    expect(inventoryService.createSubscription).toHaveBeenCalledWith(expect.objectContaining({ nameFromCode: false }), SCOPE)
  })

  it('names the subscription by its code when the CPQ settings say so', async () => {
    const { inventoryService, service } = arrangeNewSale({ subscriptionNaming: 'code' })

    await service.activateOrder('oc1', SCOPE)

    expect(inventoryService.createSubscription).toHaveBeenCalledWith(expect.objectContaining({ nameFromCode: true }), SCOPE)
  })

  it('accepts a date before the order date when the CPQ settings allow it', async () => {
    const { inventoryService, service } = arrangeNewSale({ allowActivationBeforeOrderDate: true })

    await service.activateOrder('oc1', SCOPE, { activationDate: '2026-11-30' })

    expect(inventoryService.createAsset).toHaveBeenCalledWith(expect.objectContaining({ purchaseDate: '2026-11-30' }), SCOPE)
  })

  it('a backdated activation stamps the order, the event, the assets and the subscription (CD6)', async () => {
    const { inventoryService, service, order, salesOrder } = arrangeNewSale()

    await service.activateOrder('oc1', SCOPE, { activationDate: '2026-12-05', activateSubscription: true })

    const installedAt = new Date('2026-12-05T00:00:00.000Z')
    expect(order.cpqStatus).toBe('active')
    expect(order.activatedAt).toEqual(installedAt)
    // The sales order records when it was placed in the system, not the installation.
    expect(salesOrder.placedAt).toEqual(NOW)
    expect(inventoryService.createAsset).toHaveBeenCalledWith(expect.objectContaining({ purchaseDate: '2026-12-05' }), SCOPE)
    expect(inventoryService.transitionSubscriptionStatus).toHaveBeenCalledWith('sub-1', 'active', SCOPE, { activatedAt: installedAt })
    expect(activatedEventPayload()).toMatchObject({ subscriptionId: 'sub-1', activationDate: '2026-12-05' })
    // The subscription moves inside the transaction, before the order is flushed.
    const moved = inventoryService.transitionSubscriptionStatus.mock.invocationCallOrder[0]
    expect(moved).toBeLessThan((emitCpqEvent as jest.Mock).mock.invocationCallOrder[0])
  })

  it('refuses a date before the order date and creates nothing', async () => {
    const { em, inventoryService, service, order } = arrangeNewSale()

    await expect(service.activateOrder('oc1', SCOPE, { activationDate: '2026-11-30' })).rejects.toMatchObject({
      code: 'cpq.order.activation_date_out_of_range',
      status: 422,
      params: { activationDate: '2026-11-30', orderDate: '2026-12-01', today: '2026-12-09', reason: 'before_order_date' },
    })
    expect(inventoryService.createSubscription).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(order.cpqStatus).toBe('pending_activation')
    expect(emitCpqEvent).not.toHaveBeenCalled()
  })

  it('refuses a future date without allowFutureProcessingDates (CD2)', async () => {
    const { em, inventoryService, service } = arrangeNewSale({ allowFutureProcessingDates: false })

    await expect(service.activateOrder('oc1', SCOPE, { activationDate: '2026-12-20' })).rejects.toMatchObject({
      code: 'cpq.order.activation_date_out_of_range',
      status: 422,
      params: { reason: 'after_today', today: '2026-12-09' },
    })
    expect(inventoryService.createSubscription).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(invalidateSalesListCache).not.toHaveBeenCalled()
  })

  it('accepts a future date with allowFutureProcessingDates', async () => {
    const { service, order } = arrangeNewSale({ allowFutureProcessingDates: true })

    await service.activateOrder('oc1', SCOPE, { activationDate: '2026-12-20' })

    expect(order.activatedAt).toEqual(new Date('2026-12-20T00:00:00.000Z'))
    expect(activatedEventPayload()).toMatchObject({ activationDate: '2026-12-20' })
  })

  it('CA1: a refusal half-way rolls the whole activation back and emits nothing', async () => {
    const { em, inventoryService, service, order } = arrangeNewSale()
    // The transaction runs on its own EntityManager; the outer one must see no write.
    const transaction = createMockEm()
    transaction.findOne.mockImplementation(em.findOne.getMockImplementation()!)
    transaction.find.mockImplementation(em.find.getMockImplementation()!)
    let rolledBack = false
    em.transactional.mockImplementation(async (callback) => {
      try {
        return await callback(transaction)
      } catch (err) {
        rolledBack = true
        throw err
      }
    })
    const bound = createMockInventoryService()
    bound.createSubscription.mockResolvedValue({ id: 'sub-1' })
    // For example a device serial already installed elsewhere (UC-C2): refused after the subscription exists.
    bound.createAsset.mockRejectedValue(new OrderError(422, 'Serial ZTEG1234 is already installed'))
    inventoryService.withEntityManager.mockReturnValue(bound)

    await expect(service.activateOrder('oc1', SCOPE, { activationDate: '2026-12-05', activateSubscription: true })).rejects.toMatchObject({ status: 422 })

    expect(rolledBack).toBe(true)
    expect(inventoryService.withEntityManager).toHaveBeenCalledWith(transaction)
    // Every write went through the transaction: the subscription was created there, then rolled back.
    expect(bound.createSubscription).toHaveBeenCalledTimes(1)
    expect(inventoryService.createSubscription).not.toHaveBeenCalled()
    expect(bound.transitionSubscriptionStatus).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(order.cpqStatus).toBe('pending_activation')
    expect(order.activatedAt).toBeNull()
    expect(emitCpqEvent).not.toHaveBeenCalled()
    expect(invalidateSalesListCache).not.toHaveBeenCalled()
  })
})

describe('activateOrder with device details (spec 2026-12-10 UC-C2, rules 7a, 8, 9)', () => {
  const NOW = new Date('2026-12-09T10:30:00.000Z')

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'] })
    ;(invalidateSalesListCache as jest.Mock).mockClear()
    ;(emitCpqEvent as jest.Mock).mockClear()
  })
  afterEach(() => jest.useRealTimers())

  /** A new-sale order: a Fiber 300 service line (L1) and an ONT device line (L2) under it. */
  function arrangeNewSale(opts: { quoteType?: string } = {}) {
    const ctx = createService()
    const order = {
      id: 'oc1', orderId: 'o1', cpqStatus: 'pending_activation', customerId: 'cust', currencyCode: 'EUR',
      pricingSummary: { nrcTotal: 100, mrcTotal: 50, currencyCode: 'EUR' }, sourceQuoteId: opts.quoteType ? 'qc1' : null,
      activatedAt: null as Date | null, createdAt: new Date('2026-12-01T08:00:00.000Z'),
    }
    const salesOrder = { id: 'o1', status: 'draft', orderNumber: 'ORD-1', placedAt: null as Date | null }
    const lines = [
      { orderLineId: 'L1', specId: 'spec-svc', offeringId: null, parentLineId: null, quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '50', charges: [], configuration: { offeringName: 'Fiber 300' }, startDate: null },
      { orderLineId: 'L2', specId: 'spec-ont', offeringId: null, parentLineId: 'L1', quantity: 1, action: 'add', nrcTotal: '100', mrcTotal: '0', charges: [], configuration: { offeringName: 'ONT' }, startDate: null },
    ]
    ctx.em.findOne.mockImplementation(async (entity) => {
      if (entity === CpqOrderConfiguration) return order
      if (entity === SalesOrder) return salesOrder
      if (entity === CpqQuoteConfiguration && opts.quoteType) return { id: 'qc1', quoteType: opts.quoteType }
      if (entity === CpqSettings) return { id: 's-1', subscriptionNaming: 'lines' }
      return null
    })
    ctx.em.find.mockImplementation(async (entity) => {
      if (entity === CpqOrderLineConfiguration) return lines
      if (entity === CpqProductSpecification) return [{ id: 'spec-svc', isAssetizable: false }, { id: 'spec-ont', isAssetizable: true }]
      if (entity === CpqInventorySubscriptionItem) return [{ id: 'item-1', parentItemId: null }]
      return []
    })
    const ont = { id: 'asset-1', name: 'ONT', configuration: {} }
    ctx.inventoryService.createSubscription.mockResolvedValue({ id: 'sub-1' })
    ctx.inventoryService.createAsset.mockResolvedValue(ont)
    return { ...ctx, order, ont }
  }

  it('captures the ONT serial on the asset the activation creates, inside the transaction', async () => {
    const { em, inventoryService, service, order, ont } = arrangeNewSale()

    await service.activateOrder('oc1', SCOPE, { fulfillmentValues: { L2: { serial: 'ZTEG1234' } } })

    expect(inventoryService.captureFulfillmentValues).toHaveBeenCalledTimes(1)
    expect(inventoryService.captureFulfillmentValues).toHaveBeenCalledWith(ont, { serial: 'ZTEG1234' }, SCOPE, {
      requireAll: true,
      orderLineId: 'L2',
      sourceOrderId: 'oc1',
      performedByUserId: null,
      initial: true,
    })
    // Captured on the bound (transaction) service, before the order is flushed active.
    expect(inventoryService.withEntityManager).toHaveBeenCalledWith(em)
    expect(order.cpqStatus).toBe('active')
    const captured = inventoryService.captureFulfillmentValues.mock.invocationCallOrder[0]
    expect(captured).toBeLessThan((emitCpqEvent as jest.Mock).mock.invocationCallOrder[0])
  })

  it('checks every new asset even without a body, so a required device detail is enforced (rule 8)', async () => {
    const { inventoryService, service, ont } = arrangeNewSale()

    await service.activateOrder('oc1', SCOPE)

    expect(inventoryService.captureFulfillmentValues).toHaveBeenCalledWith(ont, {}, SCOPE, expect.objectContaining({ requireAll: true, orderLineId: 'L2' }))
  })

  it('refuses values for a line that does not become an asset before anything is written', async () => {
    const { em, inventoryService, service, order } = arrangeNewSale()

    await expect(service.activateOrder('oc1', SCOPE, { fulfillmentValues: { L1: { serial: 'ZTEG1234' } } })).rejects.toMatchObject({
      code: 'cpq.asset.fulfillment_value_invalid',
      status: 422,
      params: { reason: 'not_asset_line', orderLineId: 'L1' },
    })
    expect(inventoryService.createSubscription).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(order.cpqStatus).toBe('pending_activation')
    expect(emitCpqEvent).not.toHaveBeenCalled()
  })

  it('ignores an empty value map for a non-asset line', async () => {
    const { service, order } = arrangeNewSale()
    await service.activateOrder('oc1', SCOPE, { fulfillmentValues: { L1: {} } })
    expect(order.cpqStatus).toBe('active')
  })

  it('refuses device details on an ARC order (captured later through the asset update) and applies nothing', async () => {
    const { em, service, order } = arrangeNewSale({ quoteType: 'amend' })

    await expect(service.activateOrder('oc1', SCOPE, { fulfillmentValues: { L2: { serial: 'ZTEG1234' } } })).rejects.toMatchObject({
      code: 'cpq.asset.fulfillment_value_invalid',
      params: { reason: 'not_asset_line', orderLineId: 'L2' },
    })
    // Refused before the ARC branch reads its targets.
    expect(em.find).not.toHaveBeenCalledWith(CpqQuoteTargetSubscription, expect.anything())
    expect(order.cpqStatus).toBe('pending_activation')
  })

  it('a second activation with a serial already installed is refused and activates nothing (rollback)', async () => {
    const { em, inventoryService, service, order } = arrangeNewSale()
    const transaction = createMockEm()
    transaction.findOne.mockImplementation(em.findOne.getMockImplementation()!)
    transaction.find.mockImplementation(em.find.getMockImplementation()!)
    let rolledBack = false
    em.transactional.mockImplementation(async (callback) => {
      try {
        return await callback(transaction)
      } catch (err) {
        rolledBack = true
        throw err
      }
    })
    const bound = createMockInventoryService()
    bound.createSubscription.mockResolvedValue({ id: 'sub-1' })
    bound.createAsset.mockResolvedValue({ id: 'asset-2', name: 'ONT', configuration: {} })
    bound.captureFulfillmentValues.mockRejectedValue(
      new CpqCatalogRuleError('cpq.asset.attribute_value_taken', 'Serial ZTEG1234 is already held by the device AST-1 (ONT) on subscription SUB-1 (Fiber 300).', 422, undefined, {
        attributeKey: 'serial', attributeName: 'Serial', value: 'ZTEG1234', assetCode: 'AST-1', subscriptionCode: 'SUB-1',
      }),
    )
    inventoryService.withEntityManager.mockReturnValue(bound)

    await expect(
      service.activateOrder('oc1', SCOPE, { activationDate: '2026-12-05', activateSubscription: true, fulfillmentValues: { L2: { serial: 'ZTEG1234' } } }),
    ).rejects.toMatchObject({ code: 'cpq.asset.attribute_value_taken', status: 422, params: { assetCode: 'AST-1', subscriptionCode: 'SUB-1' } })

    expect(rolledBack).toBe(true)
    // The subscription and the asset were written in the transaction, then rolled back with it.
    expect(bound.createSubscription).toHaveBeenCalledTimes(1)
    expect(bound.createAsset).toHaveBeenCalledTimes(1)
    expect(bound.transitionSubscriptionStatus).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(order.cpqStatus).toBe('pending_activation')
    expect(order.activatedAt).toBeNull()
    expect(emitCpqEvent).not.toHaveBeenCalled()
    expect(invalidateSalesListCache).not.toHaveBeenCalled()
  })
})

describe('amend with an effective date and the performer (spec 2026-12-10 UC-C5, CD2, CD3)', () => {
  const NOW = new Date('2026-12-10T09:00:00.000Z')
  const USER = '77777777-7777-4777-8777-777777777777'

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'clearImmediate', 'queueMicrotask'] })
    ;(emitCpqEvent as jest.Mock).mockClear()
  })
  afterEach(() => jest.useRealTimers())

  type ArcInventory = MockInventoryService & {
    applyAmendment: jest.Mock
    applyCancel: jest.Mock
    applyRenewal: jest.Mock
  }

  /** An amend (or cancel) order on SUB-1 (started 1 Nov): one modify line. */
  function arrangeArc(opts: {
    quoteType?: 'amend' | 'cancel' | 'renew'
    effectiveDate?: string | null
    allowFutureProcessingDates?: boolean
    subscriptionStartDate?: string
  } = {}) {
    const ctx = createService()
    const inventoryService = ctx.inventoryService as ArcInventory
    const arcResult = (input: { effectiveAt?: Date | null }) => ({
      changeLog: { effectiveAt: input.effectiveAt ?? new Date(), lineChanges: [] },
      subscription: { id: 'sub-1', customerId: 'cust', currentTermStart: '2026-11-01', currentTermEnd: '2027-10-31' },
    })
    inventoryService.applyAmendment = jest.fn(async (input) => arcResult(input))
    inventoryService.applyCancel = jest.fn(async (input) => arcResult(input))
    inventoryService.applyRenewal = jest.fn(async (input) => arcResult(input))
    const order = {
      id: 'oc1', orderId: 'o1', cpqStatus: 'pending_activation', customerId: 'cust', currencyCode: 'EUR',
      pricingSummary: { nrcTotal: 0, mrcTotal: 60, currencyCode: 'EUR' }, sourceQuoteId: 'q1',
      activatedAt: null as Date | null, createdAt: new Date('2026-12-01T08:00:00.000Z'),
      arcEffectiveDate: opts.effectiveDate ?? null,
    }
    const salesOrder = { id: 'o1', status: 'draft', orderNumber: 'ORD-1', placedAt: null as Date | null }
    const quoteType = opts.quoteType ?? 'amend'
    ctx.em.findOne.mockImplementation(async (entity) => {
      if (entity === CpqOrderConfiguration) return order
      if (entity === SalesOrder) return salesOrder
      if (entity === CpqQuoteConfiguration) return { id: 'q1', quoteType, arcReasonCode: 'customer_request' }
      if (entity === CpqSettings && opts.allowFutureProcessingDates !== undefined) {
        return { id: 's-1', allowFutureProcessingDates: opts.allowFutureProcessingDates }
      }
      return null
    })
    ctx.em.find.mockImplementation(async (entity) => {
      if (entity === CpqOrderLineConfiguration) {
        return [{ orderLineId: 'OL1', quantity: 1, action: 'modify', nrcTotal: '0', mrcTotal: '60', charges: [], configuration: {} }]
      }
      if (entity === CpqQuoteTargetSubscription) {
        return [{ id: 't1', subscriptionId: 'sub-1', mergeAction: quoteType === 'renew' ? 'standalone' : null, newTermStart: '2027-11-01', newTermEnd: '2028-10-31' }]
      }
      if (entity === CpqQuoteLineConfiguration) {
        return [{ quoteLineId: 'L1', quantity: 1, action: 'modify', nrcTotal: '0', mrcTotal: '60', charges: [], configuration: {}, targetSubscriptionId: 'sub-1', sourceSubscriptionItemId: 'item-1' }]
      }
      if (entity === CpqInventorySubscription) {
        return [{ id: 'sub-1', code: 'SUB-1', startDate: opts.subscriptionStartDate ?? '2026-11-01' }]
      }
      return []
    })
    return { ...ctx, inventoryService, order }
  }

  function amendedPayload(): Record<string, unknown> {
    const call = (emitCpqEvent as jest.Mock).mock.calls.find(([id]) => id === 'cpq.subscription.amended')
    if (!call) throw new Error('cpq.subscription.amended was not emitted')
    return call[1] as Record<string, unknown>
  }

  it('without an effective date takes effect now, as before, and reads no settings', async () => {
    const { em, inventoryService, service } = arrangeArc()

    await service.activateOrder('oc1', SCOPE)

    expect(inventoryService.applyAmendment).toHaveBeenCalledWith(expect.objectContaining({ effectiveAt: NOW, performedByUserId: null }), SCOPE)
    expect(amendedPayload()).toMatchObject({ subscriptionId: 'sub-1', effectiveDate: '2026-12-10' })
    expect(em.findOne).not.toHaveBeenCalledWith(CpqSettings, expect.anything())
    expect(em.find).not.toHaveBeenCalledWith(CpqInventorySubscription, expect.anything())
  })

  it('records the performer on the amendment change log (rule 12)', async () => {
    const { inventoryService, service } = arrangeArc()
    await service.activateOrder('oc1', SCOPE, { performedByUserId: USER })
    expect(inventoryService.applyAmendment).toHaveBeenCalledWith(expect.objectContaining({ performedByUserId: USER }), SCOPE)
  })

  it('records the performer on a cancel order too, which keeps taking effect now', async () => {
    const { inventoryService, service } = arrangeArc({ quoteType: 'cancel' })
    await service.activateOrder('oc1', SCOPE, { performedByUserId: USER })
    expect(inventoryService.applyCancel).toHaveBeenCalledWith(expect.objectContaining({ performedByUserId: USER }), SCOPE)
    expect(inventoryService.applyCancel.mock.calls[0][0]).not.toHaveProperty('effectiveAt')
  })

  it('an effective date of today takes effect now', async () => {
    const { inventoryService, service } = arrangeArc({ effectiveDate: '2026-12-10' })
    await service.activateOrder('oc1', SCOPE)
    expect(inventoryService.applyAmendment).toHaveBeenCalledWith(expect.objectContaining({ effectiveAt: NOW }), SCOPE)
    expect(amendedPayload()).toMatchObject({ effectiveDate: '2026-12-10' })
  })

  it('a future effective date with allowFutureProcessingDates becomes effectiveAt and the event date (rule 11)', async () => {
    const { inventoryService, service, order } = arrangeArc({ effectiveDate: '2026-12-20', allowFutureProcessingDates: true })

    await service.activateOrder('oc1', SCOPE)

    expect(inventoryService.applyAmendment).toHaveBeenCalledWith(
      expect.objectContaining({ effectiveAt: new Date('2026-12-20T00:00:00.000Z') }),
      SCOPE,
    )
    // Billing switches on 20 Dec: the connector ends the old line on 19 Dec.
    expect(amendedPayload()).toMatchObject({ effectiveDate: '2026-12-20' })
    // The order itself is still activated now.
    expect(order.activatedAt).toEqual(NOW)
  })

  it('refuses a future effective date without allowFutureProcessingDates and changes nothing (CD2)', async () => {
    const { em, inventoryService, service, order } = arrangeArc({ effectiveDate: '2026-12-20', allowFutureProcessingDates: false })

    await expect(service.activateOrder('oc1', SCOPE)).rejects.toMatchObject({
      code: 'cpq.arc.effective_date_out_of_range',
      status: 422,
      params: { effectiveDate: '2026-12-20', today: '2026-12-10', reason: 'after_today' },
    })
    expect(inventoryService.applyAmendment).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(order.cpqStatus).toBe('pending_activation')
    expect(emitCpqEvent).not.toHaveBeenCalled()
  })

  it('refuses an effective date before the processing date, even with future dates allowed (CD3, no backdating)', async () => {
    const { inventoryService, service } = arrangeArc({ effectiveDate: '2026-12-08', allowFutureProcessingDates: true })

    await expect(service.activateOrder('oc1', SCOPE)).rejects.toMatchObject({
      code: 'cpq.arc.effective_date_out_of_range',
      params: { effectiveDate: '2026-12-08', processingDate: '2026-12-10', reason: 'before_processing_date' },
    })
    expect(inventoryService.applyAmendment).not.toHaveBeenCalled()
  })

  it('uses a later activation date as the processing date', async () => {
    const { inventoryService, service } = arrangeArc({ effectiveDate: '2026-12-15', allowFutureProcessingDates: true })

    await expect(service.activateOrder('oc1', SCOPE, { activationDate: '2026-12-18' })).rejects.toMatchObject({
      params: { processingDate: '2026-12-18', reason: 'before_processing_date' },
    })
    expect(inventoryService.applyAmendment).not.toHaveBeenCalled()
  })

  it('refuses an effective date before the start of a target subscription (CD3)', async () => {
    const { inventoryService, service } = arrangeArc({ effectiveDate: '2026-12-12', allowFutureProcessingDates: true, subscriptionStartDate: '2026-12-15' })

    await expect(service.activateOrder('oc1', SCOPE)).rejects.toMatchObject({
      code: 'cpq.arc.effective_date_out_of_range',
      params: { reason: 'before_subscription_start', subscriptionCode: 'SUB-1', subscriptionStartDate: '2026-12-15' },
    })
    expect(inventoryService.applyAmendment).not.toHaveBeenCalled()
  })

  it('an effectiveDate override replaces a stale order date, stamps the change log and event, and is stored on the order', async () => {
    const { em, inventoryService, service, order } = arrangeArc({ effectiveDate: '2026-12-08', allowFutureProcessingDates: true })

    await service.activateOrder('oc1', SCOPE, { effectiveDate: '2026-12-12' })

    expect(inventoryService.applyAmendment).toHaveBeenCalledWith(
      expect.objectContaining({ effectiveAt: new Date('2026-12-12T00:00:00.000Z') }),
      SCOPE,
    )
    expect(amendedPayload()).toMatchObject({ effectiveDate: '2026-12-12' })
    expect(order.arcEffectiveDate).toBe('2026-12-12')
    expect(order.cpqStatus).toBe('active')
    expect(em.flush).toHaveBeenCalled()
  })

  it('refuses an out-of-range override like the order date: nothing activated, the order date kept', async () => {
    const { em, inventoryService, service, order } = arrangeArc({ effectiveDate: '2026-12-15', allowFutureProcessingDates: true })

    await expect(service.activateOrder('oc1', SCOPE, { effectiveDate: '2026-12-09' })).rejects.toMatchObject({
      code: 'cpq.arc.effective_date_out_of_range',
      status: 422,
      params: { effectiveDate: '2026-12-09', processingDate: '2026-12-10', reason: 'before_processing_date' },
    })
    expect(inventoryService.applyAmendment).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(order.cpqStatus).toBe('pending_activation')
    expect(order.arcEffectiveDate).toBe('2026-12-15')
    expect(emitCpqEvent).not.toHaveBeenCalled()
  })

  it('refuses a future override without allowFutureProcessingDates (same reasons as the quote date)', async () => {
    const { inventoryService, service } = arrangeArc({ allowFutureProcessingDates: false })
    await expect(service.activateOrder('oc1', SCOPE, { effectiveDate: '2026-12-20' })).rejects.toMatchObject({
      code: 'cpq.arc.effective_date_out_of_range',
      params: { effectiveDate: '2026-12-20', reason: 'after_today' },
    })
    expect(inventoryService.applyAmendment).not.toHaveBeenCalled()
  })

  it('an override of null clears the order date: the amendment takes effect now and no settings are read', async () => {
    const { em, inventoryService, service, order } = arrangeArc({ effectiveDate: '2026-12-08' })

    await service.activateOrder('oc1', SCOPE, { effectiveDate: null })

    expect(inventoryService.applyAmendment).toHaveBeenCalledWith(expect.objectContaining({ effectiveAt: NOW }), SCOPE)
    expect(amendedPayload()).toMatchObject({ effectiveDate: '2026-12-10' })
    expect(order.arcEffectiveDate).toBeNull()
    expect(em.findOne).not.toHaveBeenCalledWith(CpqSettings, expect.anything())
  })

  it('without an override keeps the order date on the order', async () => {
    const { service, order } = arrangeArc({ effectiveDate: '2026-12-20', allowFutureProcessingDates: true })
    await service.activateOrder('oc1', SCOPE)
    expect(order.arcEffectiveDate).toBe('2026-12-20')
    expect(amendedPayload()).toMatchObject({ effectiveDate: '2026-12-20' })
  })

  it('refuses an effectiveDate on an order that is not an amendment with 400 and writes nothing', async () => {
    for (const quoteType of ['cancel', 'renew'] as const) {
      const { em, inventoryService, service, order } = arrangeArc({ quoteType })
      await expect(service.activateOrder('oc1', SCOPE, { effectiveDate: '2026-12-10' })).rejects.toMatchObject({ status: 400 })
      expect(inventoryService.applyCancel).not.toHaveBeenCalled()
      expect(inventoryService.applyRenewal).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(order.cpqStatus).toBe('pending_activation')
    }
  })

  it('getActivationGuardContext: the amend effective date for the guards (CA2)', async () => {
    const dated = arrangeArc({ effectiveDate: '2026-12-20' })
    await expect(dated.service.getActivationGuardContext('oc1', SCOPE)).resolves.toEqual({ quoteType: 'amend', effectiveDate: '2026-12-20' })
    const cancel = arrangeArc({ quoteType: 'cancel', effectiveDate: '2026-12-20' })
    await expect(cancel.service.getActivationGuardContext('oc1', SCOPE)).resolves.toEqual({ quoteType: 'cancel', effectiveDate: null })
    const missing = createService()
    missing.em.findOne.mockResolvedValue(null)
    await expect(missing.service.getActivationGuardContext('nope', SCOPE)).resolves.toBeNull()
  })
})

describe('an item added by an amend is named like a new sale (offering name, Walix L18)', () => {
  beforeEach(() => (emitCpqEvent as jest.Mock).mockClear())

  /** Plan change on SUB-1: the old plan line is removed, a new plan (spec "Internet 900 Mbps") is added. */
  function arrangePlanChange(orderLineConfiguration: Record<string, unknown>) {
    const ctx = createService()
    const inventoryService = ctx.inventoryService as MockInventoryService & { applyAmendment: jest.Mock }
    inventoryService.applyAmendment = jest.fn(async () => ({
      changeLog: { effectiveAt: new Date(), lineChanges: [] },
      subscription: { id: 'sub-1', customerId: 'cust', currentTermStart: '2026-11-01', currentTermEnd: '2027-10-31' },
    }))
    const order = {
      id: 'oc1', orderId: 'o1', cpqStatus: 'pending_activation', customerId: 'cust', currencyCode: 'COP',
      pricingSummary: { nrcTotal: 0, mrcTotal: 90, currencyCode: 'COP' }, sourceQuoteId: 'q1',
      activatedAt: null as Date | null, createdAt: new Date('2026-12-01T08:00:00.000Z'), arcEffectiveDate: null,
    }
    ctx.em.findOne.mockImplementation(async (entity) => {
      if (entity === CpqOrderConfiguration) return order
      if (entity === SalesOrder) return { id: 'o1', status: 'draft', orderNumber: 'ORD-1', placedAt: null }
      if (entity === CpqQuoteConfiguration) return { id: 'q1', quoteType: 'amend', arcReasonCode: 'customer_request' }
      return null
    })
    ctx.em.find.mockImplementation(async (entity) => {
      if (entity === CpqOrderLineConfiguration) {
        return [
          { orderLineId: 'OL-OLD', sourceQuoteLineId: 'L-OLD', quantity: 1, action: 'cancel', nrcTotal: '0', mrcTotal: '0', charges: [], configuration: { offeringName: 'Walix Plus 600 Mbps' } },
          { orderLineId: 'OL-NEW', sourceQuoteLineId: 'L-NEW', quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '90', charges: [], configuration: orderLineConfiguration },
        ]
      }
      if (entity === CpqQuoteTargetSubscription) return [{ id: 't1', subscriptionId: 'sub-1', mergeAction: null }]
      if (entity === CpqQuoteLineConfiguration) {
        return [
          { quoteLineId: 'L-OLD', quantity: 1, action: 'cancel', nrcTotal: '0', mrcTotal: '0', charges: [], configuration: {}, targetSubscriptionId: 'sub-1', sourceSubscriptionItemId: 'item-old' },
          { quoteLineId: 'L-NEW', quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '90', charges: [], configuration: { speed: 900 }, targetSubscriptionId: 'sub-1', specId: 'spec-900', offeringId: 'off-900' },
        ]
      }
      if (entity === CpqProductSpecification) return [{ id: 'spec-900', name: 'Internet 900 Mbps' }]
      return []
    })
    return { ...ctx, inventoryService }
  }

  function addedItemName(inventoryService: { applyAmendment: jest.Mock }): unknown {
    const changes = inventoryService.applyAmendment.mock.calls[0][0].lineChanges as Array<{ action: string; itemInput?: { name: string } }>
    return changes.find((change) => change.action === 'add')?.itemInput?.name
  }

  it('takes the offering name the order line got at conversion, not the specification name', async () => {
    const { inventoryService, service } = arrangePlanChange({ speed: 900, offeringName: 'Walix Plus 900 Mbps' })
    await service.activateOrder('oc1', SCOPE)
    expect(addedItemName(inventoryService)).toBe('Walix Plus 900 Mbps')
  })

  it('falls back to the specification name when the order line has no offering name', async () => {
    const generic = arrangePlanChange({ speed: 900, offeringName: 'Configured Item' })
    await generic.service.activateOrder('oc1', SCOPE)
    expect(addedItemName(generic.inventoryService)).toBe('Internet 900 Mbps')

    const none = arrangePlanChange({ speed: 900 })
    await none.service.activateOrder('oc1', SCOPE)
    expect(addedItemName(none.inventoryService)).toBe('Internet 900 Mbps')
  })
})

describe('arcOrderLineNames', () => {
  it('maps quote line ids to the order line names, skipping unnamed and generic lines', () => {
    const names = arcOrderLineNames([
      { sourceQuoteLineId: 'L1', configuration: { offeringName: 'Walix Plus 900 Mbps' } },
      { sourceQuoteLineId: 'L2', configuration: { _arcMirroredName: 'ONT de fibra', offeringName: 'ONT' } },
      { sourceQuoteLineId: 'L3', configuration: { offeringName: 'Configured Item' } },
      { sourceQuoteLineId: 'L4', configuration: null },
      { sourceQuoteLineId: null, configuration: { offeringName: 'No source' } },
    ] as never)
    expect([...names.entries()]).toEqual([
      ['L1', 'Walix Plus 900 Mbps'],
      ['L2', 'ONT de fibra'],
    ])
  })
})

describe('conversion carries the amend effective date to the order (UC-C5)', () => {
  it.each([
    ['amend', '2026-12-20', '2026-12-20'],
    ['renew', '2026-12-20', null],
  ])('a %s quote with %s gives the order %s', async (quoteType, stored, expected) => {
    const { em, service } = createService()
    em.findOne.mockResolvedValueOnce({
      id: 'quote', quoteId: 'sales', cpqStatus: 'accepted', currencyCode: 'USD', customerId: 'customer', quoteType,
      pricingSummary: { nrcTotal: 0, mrcTotal: 0 }, validationResult: { valid: true, errors: [] }, arcEffectiveDate: stored,
    }).mockResolvedValueOnce(null) // no existing order
    em.find.mockResolvedValueOnce([{ quoteLineId: 'L1', quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '0', charges: [], configuration: {}, offeringId: null }])
      .mockResolvedValueOnce([])
    em.create.mockImplementation((_entity, values: Record<string, unknown>) => ({ createdAt: new Date(), ...values }))

    await service.convertQuoteToOrder('quote', SCOPE)

    expect(em.create).toHaveBeenCalledWith(CpqOrderConfiguration, expect.objectContaining({ arcEffectiveDate: expected }))
  })
})

describe('conversion writes the customer snapshot on the sales order (B4)', () => {
  it('copies the sales quote snapshot so the sales order page and the New orders widget name the person', async () => {
    const { em, service } = createService()
    const customerSnapshot = { customer: { id: 'customer', kind: 'person', displayName: 'Ana Gómez' }, contact: null }
    em.findOne.mockResolvedValueOnce({
      id: 'quote', quoteId: 'sales', cpqStatus: 'accepted', currencyCode: 'USD', customerId: 'customer',
      pricingSummary: { nrcTotal: 0, mrcTotal: 0 }, validationResult: { valid: true, errors: [] },
    }).mockResolvedValueOnce(null) // no existing order
    em.find.mockResolvedValueOnce([{ quoteLineId: 'L1', quantity: 1, action: 'add', nrcTotal: '0', mrcTotal: '0', charges: [], configuration: {}, offeringId: null }])
      .mockResolvedValueOnce([])
    em.findOne.mockImplementation(async (entity: unknown) =>
      (entity as { name?: string })?.name === 'SalesQuote' ? { id: 'sales', customerEntityId: 'customer', customerSnapshot } : null)
    em.create.mockImplementation((_entity, values: Record<string, unknown>) => ({ createdAt: new Date(), ...values }))

    await service.convertQuoteToOrder('quote', SCOPE)

    expect(em.create).toHaveBeenCalledWith(SalesOrder, expect.objectContaining({
      customerEntityId: 'customer',
      customerSnapshot,
    }))
  })
})
