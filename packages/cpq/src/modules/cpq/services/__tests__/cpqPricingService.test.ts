import { DefaultCpqPricingService } from '../cpqPricingService'
import {
  CpqProductCharge,
  CpqPricingTable,
  CpqPricingTableEntry,
  CpqPriceRule,
} from '../../data/entities'

type EntityCtor =
  | typeof CpqProductCharge
  | typeof CpqPricingTable
  | typeof CpqPricingTableEntry
  | typeof CpqPriceRule

interface MockEm {
  findOne: jest.MockedFunction<
    (entity: EntityCtor, where: Record<string, unknown>) => Promise<unknown>
  >
  find: jest.MockedFunction<
    (
      entity: EntityCtor,
      where: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) => Promise<unknown[]>
  >
}

function createMockEm(): MockEm {
  return {
    findOne: jest.fn(),
    find: jest.fn(),
  }
}

const SCOPE = {
  tenantId: '00000000-0000-0000-0000-000000000001',
  organizationId: '00000000-0000-0000-0000-000000000002',
}

interface ChargeStub {
  code: string
  name: string
  description?: string | null
  chargeType: 'nrc' | 'mrc' | 'usage'
  pricingMethod: 'flat' | 'fixed' | 'tiered' | 'per_unit' | 'table'
  pricingTableId?: string | null
  priceColumnKey?: string | null
  fixedPrice?: string | null
  currencyCode?: string | null
  quantityAttributeCode?: string | null
  applicabilityCondition?: Record<string, unknown> | null
}

function makeCharge(overrides: Partial<ChargeStub> & Pick<ChargeStub, 'code' | 'name' | 'chargeType' | 'pricingMethod'>): ChargeStub {
  return {
    description: null,
    pricingTableId: null,
    priceColumnKey: null,
    fixedPrice: null,
    currencyCode: 'USD',
    quantityAttributeCode: null,
    applicabilityCondition: null,
    ...overrides,
  }
}

describe('DefaultCpqPricingService.resolveProductCharges — entry point', () => {
  let em: MockEm
  let service: DefaultCpqPricingService

  beforeEach(() => {
    em = createMockEm()
    service = new DefaultCpqPricingService(em as unknown as never)
  })

  it('returns [] when neither offeringId nor productId is provided', async () => {
    const result = await service.resolveProductCharges({
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result).toEqual([])
    expect(em.find).not.toHaveBeenCalled()
  })

  it('queries charges by offeringId when provided', async () => {
    em.find
      .mockResolvedValueOnce([]) // charges
      .mockResolvedValueOnce([]) // rules

    await service.resolveProductCharges({
      offeringId: 'offering-1',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    const [, chargeWhere] = em.find.mock.calls[0]
    expect(chargeWhere).toMatchObject({
      offeringId: 'offering-1',
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
      isActive: true,
      deletedAt: null,
    })
    expect(chargeWhere).not.toHaveProperty('productId')
  })

  it('falls back to productId when offeringId is not provided', async () => {
    em.find.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await service.resolveProductCharges({
      productId: 'product-1',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    const [, chargeWhere] = em.find.mock.calls[0]
    expect(chargeWhere).toMatchObject({ productId: 'product-1' })
    expect(chargeWhere).not.toHaveProperty('offeringId')
  })

  it('overrides resolved currencyCode with the quote-level currencyCode (R-CPRICE-8)', async () => {
    em.find
      .mockResolvedValueOnce([
        makeCharge({
          code: 'setup',
          name: 'Setup Fee',
          chargeType: 'nrc',
          pricingMethod: 'flat',
          fixedPrice: '100',
          currencyCode: 'EUR',
        }),
      ])
      .mockResolvedValueOnce([]) // no rules

    const result = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      currencyCode: 'USD',
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result).toHaveLength(1)
    expect(result[0].currencyCode).toBe('USD')
  })

  it('skips charges whose applicability condition does not match', async () => {
    em.find
      .mockResolvedValueOnce([
        makeCharge({
          code: 'gold-only',
          name: 'Gold Surcharge',
          chargeType: 'nrc',
          pricingMethod: 'flat',
          fixedPrice: '50',
          applicabilityCondition: { attribute: 'tier', operator: 'eq', value: 'gold' },
        }),
      ])
      .mockResolvedValueOnce([])

    const result = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: { tier: 'silver' },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result).toEqual([])
  })

  it('includes charges whose applicability condition (neq) matches', async () => {
    em.find
      .mockResolvedValueOnce([
        makeCharge({
          code: 'non-gold',
          name: 'Non-Gold',
          chargeType: 'nrc',
          pricingMethod: 'flat',
          fixedPrice: '25',
          applicabilityCondition: { attribute: 'tier', operator: 'neq', value: 'gold' },
        }),
      ])
      .mockResolvedValueOnce([])

    const result = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: { tier: 'silver' },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result).toHaveLength(1)
    expect(result[0].chargeCode).toBe('non-gold')
  })
})

describe('DefaultCpqPricingService.calculateCharge — fixed price', () => {
  let em: MockEm
  let service: DefaultCpqPricingService

  beforeEach(() => {
    em = createMockEm()
    service = new DefaultCpqPricingService(em as unknown as never)
  })

  it('uses fixedPrice directly when set and no pricingTable', async () => {
    const charge = makeCharge({
      code: 'setup',
      name: 'Setup Fee',
      chargeType: 'nrc',
      pricingMethod: 'flat',
      fixedPrice: '199.99',
      currencyCode: 'USD',
    })

    const result = await service.calculateCharge({
      charge: charge as unknown as never,
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result).toMatchObject({
      chargeCode: 'setup',
      chargeType: 'nrc',
      pricingMethod: 'flat',
      unitPrice: 199.99,
      quantity: 1,
      totalPrice: 199.99,
      currencyCode: 'USD',
    })
    expect(em.find).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('returns base charge (zeros) when no pricingTableId and no fixedPrice', async () => {
    const charge = makeCharge({
      code: 'unlinked',
      name: 'Unlinked',
      chargeType: 'mrc',
      pricingMethod: 'flat',
    })

    const result = await service.calculateCharge({
      charge: charge as unknown as never,
      configuration: {},
      currencyCode: 'USD',
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(0)
    expect(result.totalPrice).toBe(0)
  })

  // Legacy seeds (demo_puffin, demo_gix) emit `pricingMethod: 'fixed'`.
  // The service must treat it identically to `'flat'`.
  it('treats legacy `fixed` pricingMethod as `flat`', async () => {
    const charge = makeCharge({
      code: 'legacy_nrc',
      name: 'Legacy NRC',
      chargeType: 'nrc',
      pricingMethod: 'fixed',
      fixedPrice: '49.50',
      currencyCode: 'USD',
    })

    const result = await service.calculateCharge({
      charge: charge as unknown as never,
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.pricingMethod).toBe('flat')
    expect(result.unitPrice).toBe(49.5)
    expect(result.totalPrice).toBe(49.5)
  })
})

describe('DefaultCpqPricingService.calculateCharge — flat pricing via table', () => {
  let em: MockEm
  let service: DefaultCpqPricingService

  beforeEach(() => {
    em = createMockEm()
    service = new DefaultCpqPricingService(em as unknown as never)
  })

  it('matches dimension and reads price for the priceColumnKey', async () => {
    em.findOne.mockResolvedValueOnce({
      id: 'table-1',
      dimensions: [{ key: 'dc' }],
    })
    em.find.mockResolvedValueOnce([
      {
        dimensionValues: { dc: 'frankfurt' },
        prices: { list: 100, partner: 80 },
        currencyCode: 'EUR',
        rangeFrom: null,
        rangeTo: null,
        tierNumber: null,
      },
      {
        dimensionValues: { dc: 'amsterdam' },
        prices: { list: 90, partner: 70 },
        currencyCode: 'EUR',
        rangeFrom: null,
        rangeTo: null,
        tierNumber: null,
      },
    ])

    const charge = makeCharge({
      code: 'port',
      name: 'Port',
      chargeType: 'mrc',
      pricingMethod: 'flat',
      pricingTableId: 'table-1',
      priceColumnKey: 'list',
    })

    const result = await service.calculateCharge({
      charge: charge as unknown as never,
      configuration: { dc: 'frankfurt' },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(100)
    expect(result.totalPrice).toBe(100)
    expect(result.currencyCode).toBe('EUR')
  })

  it('matches case-insensitively on dimension values', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'dc' }] })
    em.find.mockResolvedValueOnce([
      {
        dimensionValues: { dc: 'Frankfurt' },
        prices: { list: 100 },
        currencyCode: 'USD',
      },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'port',
        name: 'Port',
        chargeType: 'mrc',
        pricingMethod: 'flat',
        pricingTableId: 'table-1',
        priceColumnKey: 'list',
      }) as unknown as never,
      configuration: { dc: 'FRANKFURT' },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(100)
  })

  it('returns base zero when no entry matches the configured dimensions', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'dc' }] })
    em.find.mockResolvedValueOnce([
      { dimensionValues: { dc: 'frankfurt' }, prices: { list: 100 }, currencyCode: 'USD' },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'port',
        name: 'Port',
        chargeType: 'mrc',
        pricingMethod: 'flat',
        pricingTableId: 'table-1',
        priceColumnKey: 'list',
      }) as unknown as never,
      configuration: { dc: 'tokyo' },
      currencyCode: 'USD',
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(0)
    expect(result.totalPrice).toBe(0)
  })

  it('treats usage flat charges specially (totalPrice null, quantity null)', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'dc' }] })
    em.find.mockResolvedValueOnce([
      {
        dimensionValues: { dc: 'eu' },
        prices: { list: 0.05 },
        currencyCode: 'USD',
      },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'data_xfer',
        name: 'Data Transfer',
        description: 'Per GB',
        chargeType: 'usage',
        pricingMethod: 'flat',
        pricingTableId: 'table-1',
        priceColumnKey: 'list',
      }) as unknown as never,
      configuration: { dc: 'eu' },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(0.05)
    expect(result.quantity).toBeNull()
    expect(result.totalPrice).toBeNull()
    expect(result.note).toBe('Per GB')
  })
})

describe('DefaultCpqPricingService.calculateCharge — per_unit pricing', () => {
  let em: MockEm
  let service: DefaultCpqPricingService

  beforeEach(() => {
    em = createMockEm()
    service = new DefaultCpqPricingService(em as unknown as never)
  })

  it('reads quantity from configuration and multiplies by unit price', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'dc' }] })
    em.find.mockResolvedValueOnce([
      {
        dimensionValues: { dc: 'eu' },
        prices: { list: 10 },
        currencyCode: 'USD',
      },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'seats',
        name: 'Seats',
        chargeType: 'mrc',
        pricingMethod: 'per_unit',
        pricingTableId: 'table-1',
        priceColumnKey: 'list',
        quantityAttributeCode: 'seat_count',
      }) as unknown as never,
      configuration: { dc: 'eu', seat_count: 7 },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.quantity).toBe(7)
    expect(result.unitPrice).toBe(10)
    expect(result.totalPrice).toBe(70)
  })

  it('treats missing quantity attribute as quantity=0 → totalPrice=0', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'dc' }] })
    em.find.mockResolvedValueOnce([
      { dimensionValues: { dc: 'eu' }, prices: { list: 10 }, currencyCode: 'USD' },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'seats',
        name: 'Seats',
        chargeType: 'mrc',
        pricingMethod: 'per_unit',
        pricingTableId: 'table-1',
        priceColumnKey: 'list',
        quantityAttributeCode: 'seat_count',
      }) as unknown as never,
      configuration: { dc: 'eu' },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.quantity).toBe(0)
    expect(result.totalPrice).toBe(0)
  })
})

describe('DefaultCpqPricingService.calculateCharge — tiered pricing', () => {
  let em: MockEm
  let service: DefaultCpqPricingService

  beforeEach(() => {
    em = createMockEm()
    service = new DefaultCpqPricingService(em as unknown as never)
  })

  it('returns 0 when quantity is 0 (no tiers consumed)', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [] })
    em.find.mockResolvedValueOnce([
      {
        tierNumber: 1,
        rangeFrom: 0,
        rangeTo: 10,
        prices: { list: 5 },
        currencyCode: 'USD',
        dimensionValues: {},
      },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'usage_tier',
        name: 'Tiered',
        chargeType: 'mrc',
        pricingMethod: 'tiered',
        pricingTableId: 'table-1',
        priceColumnKey: 'list',
        quantityAttributeCode: 'units',
      }) as unknown as never,
      configuration: { units: 0 },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.quantity).toBe(0)
    expect(result.totalPrice).toBe(0)
  })

  it('charges across tiers in order, allocating partial quantities per tier', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [] })
    em.find.mockResolvedValueOnce([
      // tier 1: 1..10 @ 5
      {
        tierNumber: 1,
        rangeFrom: 0,
        rangeTo: 10,
        prices: { list: 5 },
        currencyCode: 'USD',
        dimensionValues: {},
      },
      // tier 2: 11..50 @ 4
      {
        tierNumber: 2,
        rangeFrom: 10,
        rangeTo: 50,
        prices: { list: 4 },
        currencyCode: 'USD',
        dimensionValues: {},
      },
      // tier 3: 51..∞ @ 3
      {
        tierNumber: 3,
        rangeFrom: 50,
        rangeTo: null,
        prices: { list: 3 },
        currencyCode: 'USD',
        dimensionValues: {},
      },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'usage_tier',
        name: 'Tiered',
        chargeType: 'mrc',
        pricingMethod: 'tiered',
        pricingTableId: 'table-1',
        priceColumnKey: 'list',
        quantityAttributeCode: 'units',
      }) as unknown as never,
      configuration: { units: 60 },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    // 10 @ 5 = 50
    // 40 @ 4 = 160
    // 10 @ 3 = 30
    // total = 240
    expect(result.totalPrice).toBe(240)
    expect(result.quantity).toBe(60)
    expect(result.unitPrice).toBeCloseTo(240 / 60)
    expect(result.breakdown?.tiers).toHaveLength(3)
    expect(result.breakdown?.tiers[2]).toMatchObject({
      tier: 3,
      quantity: 10,
      pricePerUnit: 3,
      subtotal: 30,
    })
  })

  it('caps allocation when quantity stops within a tier', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [] })
    em.find.mockResolvedValueOnce([
      {
        tierNumber: 1,
        rangeFrom: 0,
        rangeTo: 10,
        prices: { list: 5 },
        currencyCode: 'USD',
        dimensionValues: {},
      },
      {
        tierNumber: 2,
        rangeFrom: 10,
        rangeTo: 50,
        prices: { list: 4 },
        currencyCode: 'USD',
        dimensionValues: {},
      },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'usage_tier',
        name: 'Tiered',
        chargeType: 'mrc',
        pricingMethod: 'tiered',
        pricingTableId: 'table-1',
        priceColumnKey: 'list',
        quantityAttributeCode: 'units',
      }) as unknown as never,
      configuration: { units: 25 },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    // 10 @ 5 = 50, 15 @ 4 = 60 → total 110
    expect(result.totalPrice).toBe(110)
    expect(result.breakdown?.tiers).toHaveLength(2)
    expect(result.breakdown?.tiers[1].quantity).toBe(15)
  })

  it('restricts tier allocation to the dimension-matched slice (tier lookup)', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'tier' }] })
    em.find.mockResolvedValueOnce([
      // starter tiers — must be ignored when tier = enterprise
      { tierNumber: 1, rangeFrom: 0, rangeTo: 10, prices: { monthly: 19 }, currencyCode: 'EUR', dimensionValues: { tier: 'starter' } },
      { tierNumber: 2, rangeFrom: 10, rangeTo: null, prices: { monthly: 17 }, currencyCode: 'EUR', dimensionValues: { tier: 'starter' } },
      // enterprise tiers
      { tierNumber: 1, rangeFrom: 0, rangeTo: 100, prices: { monthly: 89 }, currencyCode: 'EUR', dimensionValues: { tier: 'enterprise' } },
      { tierNumber: 2, rangeFrom: 100, rangeTo: 500, prices: { monthly: 82 }, currencyCode: 'EUR', dimensionValues: { tier: 'enterprise' } },
      { tierNumber: 3, rangeFrom: 500, rangeTo: null, prices: { monthly: 76 }, currencyCode: 'EUR', dimensionValues: { tier: 'enterprise' } },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'mrc',
        name: 'Subscription Fee',
        chargeType: 'mrc',
        pricingMethod: 'tiered',
        pricingTableId: 'table-1',
        priceColumnKey: 'monthly',
        quantityAttributeCode: 'seats',
      }) as unknown as never,
      configuration: { tier: 'enterprise', seats: 200 },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    // enterprise slice only: 100 @ 89 + 100 @ 82 = 8900 + 8200 = 17100.
    // Without dimension filtering the starter rows would pollute the allocation.
    expect(result.totalPrice).toBe(17100)
    expect(result.quantity).toBe(200)
    expect(result.currencyCode).toBe('EUR')
    expect(result.breakdown?.tiers).toHaveLength(2)
    expect(result.breakdown?.tiers[0].pricePerUnit).toBe(89)
    expect(result.breakdown?.tiers[1].pricePerUnit).toBe(82)
  })

  it('returns 0 when the configured dimension value matches no entry', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'tier' }] })
    em.find.mockResolvedValueOnce([
      { tierNumber: 1, rangeFrom: 0, rangeTo: 100, prices: { monthly: 89 }, currencyCode: 'EUR', dimensionValues: { tier: 'enterprise' } },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'mrc',
        name: 'Subscription Fee',
        chargeType: 'mrc',
        pricingMethod: 'tiered',
        pricingTableId: 'table-1',
        priceColumnKey: 'monthly',
        quantityAttributeCode: 'seats',
      }) as unknown as never,
      configuration: { tier: 'pro', seats: 50 },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.totalPrice).toBe(0)
    // No dimension row matched → unpriced, falls back to the base shape
    // (quantity 1, no tier breakdown), consistent with flat / per_unit.
    expect(result.quantity).toBe(1)
    expect(result.breakdown?.tiers ?? []).toHaveLength(0)
  })

  it('requires every dimension to match (multi-dimension tiered lookup)', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'tier' }, { key: 'region' }] })
    em.find.mockResolvedValueOnce([
      // right tier, wrong region — must be excluded
      { tierNumber: 1, rangeFrom: 0, rangeTo: null, prices: { monthly: 99 }, currencyCode: 'EUR', dimensionValues: { tier: 'enterprise', region: 'us' } },
      // both dimensions match — used
      { tierNumber: 1, rangeFrom: 0, rangeTo: 100, prices: { monthly: 80 }, currencyCode: 'EUR', dimensionValues: { tier: 'enterprise', region: 'eu' } },
      { tierNumber: 2, rangeFrom: 100, rangeTo: null, prices: { monthly: 70 }, currencyCode: 'EUR', dimensionValues: { tier: 'enterprise', region: 'eu' } },
    ])

    const result = await service.calculateCharge({
      charge: makeCharge({
        code: 'mrc',
        name: 'Subscription Fee',
        chargeType: 'mrc',
        pricingMethod: 'tiered',
        pricingTableId: 'table-1',
        priceColumnKey: 'monthly',
        quantityAttributeCode: 'seats',
      }) as unknown as never,
      configuration: { tier: 'enterprise', region: 'eu', seats: 150 },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    // eu slice only: 100 @ 80 + 50 @ 70 = 11500. The tier-matching-but-region-
    // mismatching row (@99) must not leak in.
    expect(result.totalPrice).toBe(11500)
    expect(result.breakdown?.tiers).toHaveLength(2)
    expect(result.breakdown?.tiers[0].pricePerUnit).toBe(80)
    expect(result.breakdown?.tiers[1].pricePerUnit).toBe(70)
  })
})

describe('DefaultCpqPricingService.calculateCharge — charge model × pricing source (XD-297)', () => {
  let em: MockEm
  let service: DefaultCpqPricingService

  beforeEach(() => {
    em = createMockEm()
    service = new DefaultCpqPricingService(em as unknown as never)
  })

  it('per_unit + fixed price → quantity × fixedPrice (no table)', async () => {
    const result = await service.calculateCharge({
      charge: {
        ...makeCharge({ code: 'seat', name: 'Seat', chargeType: 'mrc', pricingMethod: 'fixed', fixedPrice: '5', quantityAttributeCode: 'seats' }),
        chargeModel: 'per_unit',
      } as unknown as never,
      configuration: { seats: 20 },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(em.findOne).not.toHaveBeenCalled()
    expect(result.unitPrice).toBe(5)
    expect(result.quantity).toBe(20)
    expect(result.totalPrice).toBe(100)
  })

  it('volume + table → whole quantity at the rate of the tier containing it', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [] })
    em.find.mockResolvedValueOnce([
      { tierNumber: 1, rangeFrom: 1, rangeTo: 100, prices: { rate: 10 }, currencyCode: 'USD', dimensionValues: {} },
      { tierNumber: 2, rangeFrom: 101, rangeTo: 500, prices: { rate: 8 }, currencyCode: 'USD', dimensionValues: {} },
      { tierNumber: 3, rangeFrom: 501, rangeTo: null, prices: { rate: 6 }, currencyCode: 'USD', dimensionValues: {} },
    ])

    const result = await service.calculateCharge({
      charge: {
        ...makeCharge({ code: 'vol', name: 'Vol', chargeType: 'mrc', pricingMethod: 'table', pricingTableId: 'table-1', priceColumnKey: 'rate', quantityAttributeCode: 'units' }),
        chargeModel: 'volume',
      } as unknown as never,
      configuration: { units: 150 },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    // 150 falls in tier 2 (101–500) @ 8 → ALL 150 units billed at 8 = 1200
    // (tiered would be 100@10 + 50@8 = 1400 — confirms volume ≠ tiered).
    expect(result.unitPrice).toBe(8)
    expect(result.quantity).toBe(150)
    expect(result.totalPrice).toBe(1200)
  })

  it('flat + table (new split shape) reads the single matched price', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'region' }] })
    em.find.mockResolvedValueOnce([
      { dimensionValues: { region: 'eu' }, prices: { list: 42 }, currencyCode: 'EUR', rangeFrom: null, rangeTo: null, tierNumber: null },
    ])

    const result = await service.calculateCharge({
      charge: {
        ...makeCharge({ code: 'plat', name: 'Platform', chargeType: 'mrc', pricingMethod: 'table', pricingTableId: 'table-1', priceColumnKey: 'list' }),
        chargeModel: 'flat',
      } as unknown as never,
      configuration: { region: 'eu' },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(42)
    expect(result.quantity).toBe(1)
    expect(result.totalPrice).toBe(42)
  })
})

describe('DefaultCpqPricingService.calculateCharge - inactive or soft-deleted pricing table (G-PT-7)', () => {
  let em: MockEm
  let service: DefaultCpqPricingService

  const ENTRIES = [
    { dimensionValues: { dc: 'frankfurt' }, prices: { list: 100 }, currencyCode: 'USD', rangeFrom: null, rangeTo: null, tierNumber: null },
  ]

  const TIER_ENTRIES = [
    { tierNumber: 1, rangeFrom: 1, rangeTo: 10, prices: { rate: 10 }, currencyCode: 'USD', dimensionValues: {} },
    { tierNumber: 2, rangeFrom: 11, rangeTo: null, prices: { rate: 5 }, currencyCode: 'USD', dimensionValues: {} },
  ]

  type TableRow = { id: string; dimensions: Array<{ key: string }>; isActive: boolean; deletedAt: Date | null }

  // The mock applies the `where` like the database would: every key must
  // equal the stored value. That is what makes the engine's filter matter.
  function storeTable(row: TableRow) {
    em.findOne.mockImplementation(async (entity, where) => {
      if (entity !== CpqPricingTable) return null
      const matches = Object.entries(where).every(([key, value]) => {
        if (key === 'tenantId' || key === 'organizationId') return true
        return (row as unknown as Record<string, unknown>)[key] === value
      })
      return matches ? row : null
    })
  }

  const flatCharge = () =>
    makeCharge({
      code: 'port',
      name: 'Port',
      chargeType: 'mrc',
      pricingMethod: 'flat',
      pricingTableId: 'table-1',
      priceColumnKey: 'list',
    }) as unknown as never

  const tieredCharge = () =>
    makeCharge({
      code: 'seats',
      name: 'Seats',
      chargeType: 'mrc',
      pricingMethod: 'tiered',
      pricingTableId: 'table-1',
      priceColumnKey: 'rate',
      quantityAttributeCode: 'seats',
    }) as unknown as never

  async function priceWithMissingTable(charge: never, configuration: Record<string, unknown>) {
    const fresh = createMockEm()
    fresh.findOne.mockResolvedValueOnce(null)
    const result = await new DefaultCpqPricingService(fresh as unknown as never).calculateCharge({
      charge,
      configuration,
      currencyCode: 'USD',
      ...SCOPE,
    })
    expect(fresh.find).not.toHaveBeenCalled()
    return result
  }

  beforeEach(() => {
    em = createMockEm()
    service = new DefaultCpqPricingService(em as unknown as never)
  })

  it('looks the table up with isActive: true and deletedAt: null', async () => {
    storeTable({ id: 'table-1', dimensions: [{ key: 'dc' }], isActive: true, deletedAt: null })
    em.find.mockResolvedValueOnce(ENTRIES)

    await service.calculateCharge({ charge: flatCharge(), configuration: { dc: 'frankfurt' }, currencyCode: 'USD', ...SCOPE })

    expect(em.findOne).toHaveBeenCalledWith(
      CpqPricingTable,
      expect.objectContaining({ id: 'table-1', ...SCOPE, isActive: true, deletedAt: null }),
    )
  })

  it('still prices from an active, not deleted table', async () => {
    storeTable({ id: 'table-1', dimensions: [{ key: 'dc' }], isActive: true, deletedAt: null })
    em.find.mockResolvedValueOnce(ENTRIES)

    const result = await service.calculateCharge({ charge: flatCharge(), configuration: { dc: 'frankfurt' }, currencyCode: 'USD', ...SCOPE })

    expect(result.unitPrice).toBe(100)
    expect(result.totalPrice).toBe(100)
  })

  it.each([
    ['soft-deleted', { isActive: true, deletedAt: new Date('2026-11-30T00:00:00Z') }],
    ['inactive', { isActive: false, deletedAt: null }],
  ])('ignores a %s table exactly like a missing one (flat)', async (_label, state) => {
    storeTable({ id: 'table-1', dimensions: [{ key: 'dc' }], ...state })
    em.find.mockResolvedValue(ENTRIES)

    const result = await service.calculateCharge({ charge: flatCharge(), configuration: { dc: 'frankfurt' }, currencyCode: 'USD', ...SCOPE })

    // Entries are never loaded, so the table's entries need no cascade delete.
    expect(em.find).not.toHaveBeenCalled()
    expect(result).toEqual(await priceWithMissingTable(flatCharge(), { dc: 'frankfurt' }))
    expect(result.unitPrice).toBe(0)
    expect(result.totalPrice).toBe(0)
    expect(result.pricingUnavailable).toBe('pricing_table_unavailable')
  })

  it.each([
    ['soft-deleted', { isActive: true, deletedAt: new Date('2026-11-30T00:00:00Z') }],
    ['inactive', { isActive: false, deletedAt: null }],
  ])('ignores a %s table exactly like a missing one (tiered)', async (_label, state) => {
    storeTable({ id: 'table-1', dimensions: [], ...state })
    em.find.mockResolvedValue(TIER_ENTRIES)

    const result = await service.calculateCharge({ charge: tieredCharge(), configuration: { seats: 15 }, currencyCode: 'USD', ...SCOPE })

    expect(em.find).not.toHaveBeenCalled()
    expect(result).toEqual(await priceWithMissingTable(tieredCharge(), { seats: 15 }))
    expect(result.totalPrice).toBe(0)
    expect(result.pricingUnavailable).toBe('pricing_table_unavailable')
  })

  it('flags a charge whose table does not exist at all', async () => {
    const result = await priceWithMissingTable(flatCharge(), { dc: 'frankfurt' })
    expect(result.pricingUnavailable).toBe('pricing_table_unavailable')
  })

  it('does not flag a charge priced from an active table', async () => {
    storeTable({ id: 'table-1', dimensions: [{ key: 'dc' }], isActive: true, deletedAt: null })
    em.find.mockResolvedValueOnce(ENTRIES)
    const result = await service.calculateCharge({ charge: flatCharge(), configuration: { dc: 'frankfurt' }, currencyCode: 'USD', ...SCOPE })
    expect(result.pricingUnavailable).toBeUndefined()
  })

  it('does not let a price rule turn an unpriceable charge into a price', async () => {
    storeTable({ id: 'table-1', dimensions: [{ key: 'dc' }], isActive: false, deletedAt: null })
    em.find.mockImplementation(async (entity) => {
      if (entity === CpqProductCharge) return [flatCharge()]
      if (entity === CpqPriceRule) {
        return [{ code: 'override', name: 'Override', ruleType: 'price_override', value: '50', applicabilityCondition: null, chargeCodeFilter: null, chargeTypeFilter: null }]
      }
      return []
    })

    const [resolved] = await service.resolveProductCharges({ offeringId: 'off-1', configuration: {}, currencyCode: 'USD', ...SCOPE })

    expect(resolved.pricingUnavailable).toBe('pricing_table_unavailable')
    expect(resolved.unitPrice).toBe(0)
    expect(resolved.adjustments).toEqual([])
  })

  it('resolveProductCharges (quote price, recalculation, ARC re-rate) prices a charge on a deleted table at 0', async () => {
    storeTable({ id: 'table-1', dimensions: [{ key: 'dc' }], isActive: true, deletedAt: new Date('2026-11-30T00:00:00Z') })
    em.find.mockImplementation(async (entity) => {
      if (entity === CpqProductCharge) return [flatCharge()]
      if (entity === CpqPricingTableEntry) return ENTRIES
      return []
    })

    const [resolved] = await service.resolveProductCharges({
      offeringId: 'off-1',
      configuration: { dc: 'frankfurt' },
      currencyCode: 'USD',
      ...SCOPE,
    })

    expect(em.find).not.toHaveBeenCalledWith(CpqPricingTableEntry, expect.anything())
    expect(resolved.pricingUnavailable).toBe('pricing_table_unavailable')
    expect(resolved.unitPrice).toBe(0)
    expect(resolved.listUnitPrice).toBe(0)
    expect(resolved.totalPrice).toBe(0)
  })
})

describe('DefaultCpqPricingService — price rules application', () => {
  let em: MockEm
  let service: DefaultCpqPricingService

  beforeEach(() => {
    em = createMockEm()
    service = new DefaultCpqPricingService(em as unknown as never)
  })

  function setupSingleFixedCharge(price: number) {
    em.find.mockResolvedValueOnce([
      makeCharge({
        code: 'setup',
        name: 'Setup',
        chargeType: 'nrc',
        pricingMethod: 'flat',
        fixedPrice: String(price),
        currencyCode: 'USD',
      }),
    ])
  }

  it('discount_percent reduces unitPrice by the percentage', async () => {
    setupSingleFixedCharge(100)
    em.find.mockResolvedValueOnce([
      {
        code: 'WELCOME10',
        name: 'Welcome 10',
        ruleType: 'discount_percent',
        value: 10,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
    ])

    const [result] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(90)
    expect(result.totalPrice).toBe(90)
    expect(result.adjustments).toHaveLength(1)
    expect(result.adjustments![0]).toMatchObject({
      ruleCode: 'WELCOME10',
      ruleType: 'discount_percent',
      unitPriceBefore: 100,
      unitPriceAfter: 90,
      delta: -10,
    })
  })

  it('discount_percent does not produce a negative price (floored at 0)', async () => {
    setupSingleFixedCharge(100)
    em.find.mockResolvedValueOnce([
      {
        code: 'BIG',
        name: 'Big',
        ruleType: 'discount_percent',
        value: 200,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
    ])

    const [result] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(0)
    expect(result.totalPrice).toBe(0)
  })

  it('discount_absolute subtracts a fixed amount from totalPrice (floored at 0)', async () => {
    setupSingleFixedCharge(50)
    em.find.mockResolvedValueOnce([
      {
        code: 'SAVE20',
        name: 'Save 20',
        ruleType: 'discount_absolute',
        value: 20,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
    ])

    const [result] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.totalPrice).toBe(30)
    expect(result.unitPrice).toBe(30) // qty=1 → unitPrice = totalPrice / qty
  })

  it('surcharge_percent increases unitPrice by the percentage', async () => {
    setupSingleFixedCharge(100)
    em.find.mockResolvedValueOnce([
      {
        code: 'PEAK',
        name: 'Peak',
        ruleType: 'surcharge_percent',
        value: 20,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
    ])

    const [result] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(120)
    expect(result.totalPrice).toBe(120)
  })

  it('surcharge_absolute adds a fixed amount to total', async () => {
    setupSingleFixedCharge(100)
    em.find.mockResolvedValueOnce([
      {
        code: 'INSTALL',
        name: 'Install',
        ruleType: 'surcharge_absolute',
        value: 25,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
    ])

    const [result] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.totalPrice).toBe(125)
  })

  it('price_override replaces the unit price entirely', async () => {
    setupSingleFixedCharge(100)
    em.find.mockResolvedValueOnce([
      {
        code: 'OVERRIDE',
        name: 'Override',
        ruleType: 'price_override',
        value: 7,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
    ])

    const [result] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(7)
    expect(result.totalPrice).toBe(7)
  })

  it('chargeCodeFilter scopes a rule to one charge', async () => {
    em.find.mockResolvedValueOnce([
      makeCharge({
        code: 'setup',
        name: 'Setup',
        chargeType: 'nrc',
        pricingMethod: 'flat',
        fixedPrice: '100',
        currencyCode: 'USD',
      }),
      makeCharge({
        code: 'support',
        name: 'Support',
        chargeType: 'mrc',
        pricingMethod: 'flat',
        fixedPrice: '50',
        currencyCode: 'USD',
      }),
    ])
    em.find.mockResolvedValueOnce([
      {
        code: 'SETUP_DISC',
        name: 'Setup Discount',
        ruleType: 'discount_percent',
        value: 50,
        chargeCodeFilter: 'setup',
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
    ])

    const result = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    const setup = result.find((r) => r.chargeCode === 'setup')!
    const support = result.find((r) => r.chargeCode === 'support')!
    expect(setup.unitPrice).toBe(50)
    expect(support.unitPrice).toBe(50) // unaffected
    expect(setup.adjustments).toHaveLength(1)
    expect(support.adjustments).toEqual([])
  })

  it('chargeTypeFilter scopes a rule to one charge type', async () => {
    em.find.mockResolvedValueOnce([
      makeCharge({
        code: 'setup',
        name: 'Setup',
        chargeType: 'nrc',
        pricingMethod: 'flat',
        fixedPrice: '100',
        currencyCode: 'USD',
      }),
      makeCharge({
        code: 'support',
        name: 'Support',
        chargeType: 'mrc',
        pricingMethod: 'flat',
        fixedPrice: '50',
        currencyCode: 'USD',
      }),
    ])
    em.find.mockResolvedValueOnce([
      {
        code: 'NRC_DISC',
        name: 'NRC Discount',
        ruleType: 'discount_percent',
        value: 100,
        chargeCodeFilter: null,
        chargeTypeFilter: 'nrc',
        applicabilityCondition: null,
      },
    ])

    const result = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    const nrc = result.find((r) => r.chargeType === 'nrc')!
    const mrc = result.find((r) => r.chargeType === 'mrc')!
    expect(nrc.unitPrice).toBe(0)
    expect(mrc.unitPrice).toBe(50)
  })

  it('rule applicabilityCondition gates whether the rule fires', async () => {
    setupSingleFixedCharge(100)
    em.find.mockResolvedValueOnce([
      {
        code: 'GOLD_ONLY',
        name: 'Gold-only Discount',
        ruleType: 'discount_percent',
        value: 50,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: { attribute: 'tier', operator: 'eq', value: 'gold' },
      },
    ])

    const [result] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: { tier: 'silver' }, // condition does not match
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.unitPrice).toBe(100)
    expect(result.adjustments).toEqual([])
  })

  it('multiple rules stack as adjustments in order', async () => {
    setupSingleFixedCharge(100)
    em.find.mockResolvedValueOnce([
      {
        code: 'R1',
        name: 'R1',
        ruleType: 'discount_percent',
        value: 10,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
      {
        code: 'R2',
        name: 'R2',
        ruleType: 'surcharge_percent',
        value: 20,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
    ])

    const [result] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: {},
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    // 100 → -10% → 90 → +20% → 108
    expect(result.unitPrice).toBe(108)
    expect(result.adjustments).toHaveLength(2)
    expect(result.adjustments!.map((a) => a.ruleCode)).toEqual(['R1', 'R2'])
  })

  it('rule application updates unitPrice but does not update totalPrice for usage charges (preserved from initial calc)', async () => {
    em.findOne.mockResolvedValueOnce({ id: 'table-1', dimensions: [{ key: 'dc' }] })
    em.find.mockResolvedValueOnce([
      makeCharge({
        code: 'data',
        name: 'Data',
        description: 'Per GB',
        chargeType: 'usage',
        pricingMethod: 'flat',
        pricingTableId: 'table-1',
        priceColumnKey: 'list',
        currencyCode: 'USD',
      }),
    ])
    em.find.mockResolvedValueOnce([
      // pricing-table entries
      {
        dimensionValues: { dc: 'eu' },
        prices: { list: 0.05 },
        currencyCode: 'USD',
      },
    ])
    em.find.mockResolvedValueOnce([
      // rules
      {
        code: 'OFF',
        name: 'Off',
        ruleType: 'discount_percent',
        value: 50,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: null,
      },
    ])

    const [result] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: { dc: 'eu' },
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })

    expect(result.chargeType).toBe('usage')
    expect(result.unitPrice).toBeCloseTo(0.025)
    // table-based usage path returns totalPrice: null and the rule pipeline preserves it
    expect(result.totalPrice).toBeNull()
  })
})

/** Pin legacy money calculations before adding the list/standard waterfall. */
describe('negotiated-pricing baseline — all rule types across charge models', () => {
  const models = ['flat', 'per_unit', 'volume', 'tiered'] as const
  const rules = [
    { type: 'discount_percent', value: 10, total: 90 },
    { type: 'discount_absolute', value: 20, total: 80 },
    { type: 'surcharge_percent', value: 10, total: 110 },
    { type: 'surcharge_absolute', value: 20, total: 120 },
    { type: 'price_override', value: 20, total: 80 },
    { type: 'discount_absolute', value: 200, total: 0 },
    { type: 'discount_percent', value: 100, total: 0 },
  ]
  it.each(models.flatMap((model) => rules.map((rule) => ({ model, ...rule }))))(
    '$model with $type $value preserves existing money and adjustment arithmetic',
    async ({ model, type, value, total }) => {
      const em = createMockEm()
      const charge = {
        ...makeCharge({ code: 'fee', name: 'Fee', chargeType: 'mrc', pricingMethod: 'fixed' }),
        chargeModel: model,
        fixedPrice: model === 'flat' ? '100' : '25',
        quantityAttributeCode: 'units',
        ...(model === 'volume' || model === 'tiered'
          ? { pricingMethod: 'table', pricingTableId: 'prices', priceColumnKey: 'rate' } : {}),
      }
      em.findOne.mockResolvedValue({ id: 'prices', dimensions: [] })
      em.find.mockImplementation(async (entity) => {
        if (entity === CpqProductCharge) return [charge]
        if (entity === CpqPricingTableEntry) return [
          { tierNumber: 0, rangeFrom: '1', rangeTo: '2', prices: { rate: 30 }, dimensionValues: {}, currencyCode: 'USD' },
          { tierNumber: 1, rangeFrom: '3', rangeTo: null, prices: { rate: model === 'tiered' ? 20 : 25 }, dimensionValues: {}, currencyCode: 'USD' },
        ]
        return [{ code: 'rule', name: 'Rule', ruleType: type, value: String(value) }]
      })
      const service = new DefaultCpqPricingService(em as unknown as never)
      const [result] = await service.resolveProductCharges({ offeringId: 'offer', configuration: { units: 4 }, currencyCode: 'USD', ...SCOPE })
      const quantity = model === 'flat' ? 1 : 4
      const expectedTotal = type === 'price_override' && model === 'flat' ? 20 : total
      expect(Math.round((result.totalPrice ?? 0) * 100)).toBe(expectedTotal * 100)
      expect(Math.round(result.unitPrice * quantity * 100)).toBe(expectedTotal * 100)
      expect(result.quantity).toBe(quantity)
      expect(result.currencyCode).toBe('USD')
      expect(result.listTotalPrice).toBe(100)
      expect(result.listUnitPrice).toBe(100 / quantity)
      expect(Math.round((result.standardTotalPrice ?? 0) * 100)).toBe(expectedTotal * 100)
      expect(result.standardUnitPrice).toBe(result.unitPrice)
      expect(result.adjustments?.[0].origin).toBe('rule')
      expect(result.adjustments).toHaveLength(1)
      expect(result.adjustments?.[0]).toMatchObject({ ruleCode: 'rule', ruleName: 'Rule', ruleType: type, value })
      expect(Math.round((result.adjustments?.[0].unitPriceBefore ?? 0) * quantity * 100)).toBe(10000)
      expect(Math.round((result.adjustments?.[0].delta ?? 0) * quantity * 100)).toBe((expectedTotal - 100) * 100)
      if (model === 'tiered') {
        expect(result.breakdown?.tiers.map((tier) => Math.round(tier.subtotal * 100))).toEqual([6000, 4000])
      }
    },
  )
})

describe('D5: charge billing period on resolved charges', () => {
  const resolve = async (overrides: Record<string, unknown>) => {
    const em = createMockEm()
    const service = new DefaultCpqPricingService(em as unknown as never)
    const charge = { ...makeCharge({ code: 'mob', name: 'Mobile', chargeType: 'mrc', pricingMethod: 'fixed', fixedPrice: '480000', currencyCode: 'COP' }), chargeModel: 'flat', ...overrides }
    return service.calculateCharge({ charge: charge as unknown as never, configuration: {}, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId })
  }

  it('a yearly MRC keeps its price per year and carries billingPeriod', async () => {
    const result = await resolve({ billingPeriodUnit: 'year', billingPeriodInterval: 1 })
    expect(result).toMatchObject({ unitPrice: 480000, totalPrice: 480000, billingPeriod: { unit: 'year', interval: 1 } })
  })

  it('a monthly MRC (default) carries no billingPeriod, as before', async () => {
    expect(await resolve({ billingPeriodUnit: 'month', billingPeriodInterval: 1 })).not.toHaveProperty('billingPeriod')
    expect(await resolve({})).not.toHaveProperty('billingPeriod')
  })

  it('an NRC never carries a period', async () => {
    expect(await resolve({ chargeType: 'nrc', billingPeriodUnit: 'year' })).not.toHaveProperty('billingPeriod')
  })
})
