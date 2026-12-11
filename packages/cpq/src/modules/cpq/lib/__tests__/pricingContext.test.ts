import { DefaultCpqPricingService } from '../../services/cpqPricingService'
import { buildPricingConfiguration, QUOTE_TYPE_CONTEXT_KEY, QUOTE_TYPE_CONTEXT_VALUES } from '../pricingContext'

describe('buildPricingConfiguration', () => {
  it('adds the quote type as quote_type', () => {
    expect(buildPricingConfiguration({ quoteType: 'renew', configuration: { port_size: '1G' } })).toEqual({
      quote_type: 'renew',
      port_size: '1G',
    })
  })

  it('treats a missing quote type as new', () => {
    expect(buildPricingConfiguration({ quoteType: null })).toEqual({ quote_type: 'new' })
    expect(buildPricingConfiguration({})).toEqual({ quote_type: 'new' })
  })

  it('merges quote context, design-time values and the line configuration, later sources winning', () => {
    expect(
      buildPricingConfiguration({
        quoteType: 'amend',
        quoteContext: { region: 'eu', tier: 'context' },
        designTimeValues: { tier: 'design', speed: '1G' },
        configuration: { speed: '10G' },
      }),
    ).toEqual({ quote_type: 'amend', region: 'eu', tier: 'design', speed: '10G' })
  })

  it('lets an existing key named quote_type keep winning (backward compatible)', () => {
    expect(buildPricingConfiguration({ quoteType: 'amend', quoteContext: { quote_type: 'legacy' } }).quote_type).toBe('legacy')
    expect(buildPricingConfiguration({ quoteType: 'amend', configuration: { quote_type: 'attr' } }).quote_type).toBe('attr')
  })

  it('documents the key and its values', () => {
    expect(QUOTE_TYPE_CONTEXT_KEY).toBe('quote_type')
    expect(QUOTE_TYPE_CONTEXT_VALUES).toEqual(['new', 'amend', 'renew', 'cancel'])
  })
})

describe('a price rule conditioned on quote_type', () => {
  const SCOPE = {
    tenantId: '00000000-0000-0000-0000-000000000001',
    organizationId: '00000000-0000-0000-0000-000000000002',
  }

  async function priceWith(quoteType: string) {
    const em = { findOne: jest.fn(), find: jest.fn() }
    em.find.mockResolvedValueOnce([
      {
        code: 'monthly',
        name: 'Monthly service',
        description: null,
        chargeType: 'mrc',
        pricingMethod: 'flat',
        pricingTableId: null,
        priceColumnKey: null,
        fixedPrice: '100',
        currencyCode: 'USD',
        quantityAttributeCode: null,
        applicabilityCondition: null,
      },
    ])
    em.find.mockResolvedValueOnce([
      {
        code: 'CHANGE_DISCOUNT',
        name: 'Change discount',
        ruleType: 'discount_percent',
        value: 10,
        chargeCodeFilter: null,
        chargeTypeFilter: null,
        applicabilityCondition: { attribute: 'quote_type', operator: 'neq', value: 'new' },
      },
    ])
    const service = new DefaultCpqPricingService(em as never)
    const [charge] = await service.resolveProductCharges({
      offeringId: 'o',
      configuration: buildPricingConfiguration({ quoteType, configuration: {} }),
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })
    return charge
  }

  it('applies on an amend quote', async () => {
    const charge = await priceWith('amend')
    expect(charge.totalPrice).toBe(90)
    expect(charge.adjustments?.map((a) => a.ruleCode)).toEqual(['CHANGE_DISCOUNT'])
  })

  it('does not apply on a new quote', async () => {
    const charge = await priceWith('new')
    expect(charge.totalPrice).toBe(100)
    expect(charge.adjustments ?? []).toEqual([])
  })
})
