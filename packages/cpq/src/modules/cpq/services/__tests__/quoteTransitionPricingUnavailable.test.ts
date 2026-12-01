/**
 * xd-186 G-PT-7: a quote whose stored line charges include one the engine
 * could not price (V-LINE-2) cannot go to `with_customer` or `accepted`.
 * Once accepted it can no longer be recalculated, and conversion refuses it,
 * so the guard sits on the transition (422 PRICING_UNAVAILABLE).
 */
import { DefaultCpqQuotingService } from '../cpqQuotingService'
import { createMockEm, TEST_SCOPE as SCOPE } from './_helpers/mockEm'
import { CpqQuoteConfiguration, CpqQuoteLineConfiguration } from '../../data/entities'

const flagged = {
  chargeCode: 'port-mrc', chargeName: 'Port MRC', chargeType: 'mrc', pricingMethod: 'flat',
  unitPrice: 0, quantity: 1, totalPrice: 0, currencyCode: 'USD', pricingUnavailable: 'pricing_table_unavailable',
}
const priced = { ...flagged, pricingUnavailable: undefined, unitPrice: 50, totalPrice: 50 }

function arrange(charges: unknown[]) {
  const em = createMockEm()
  const quote = {
    id: 'cpq-1', quoteId: 'sq-1', cpqStatus: 'ready', quoteType: 'new', customerId: 'cust-1', currencyCode: 'USD',
    version: 1, parentQuoteId: null, validationResult: { valid: false, errors: [] }, pricingSummary: null,
  }
  em.findOne.mockImplementation(async (entity: unknown) => {
    if (entity === CpqQuoteConfiguration) return quote
    return { id: 'sq-1', currencyCode: 'USD', quoteNumber: 'Q-001' }
  })
  em.find.mockImplementation(async (entity: unknown) => {
    if (entity === CpqQuoteLineConfiguration) {
      return [{ id: 'lc-1', quoteLineId: 'L1', quoteConfigurationId: 'cpq-1', quantity: 1, action: 'add', charges, configuration: {}, nrcTotal: '0', mrcTotal: '0' }]
    }
    return []
  })
  const service = new DefaultCpqQuotingService({
    em: em as never,
    cpqPricingService: {} as never,
    cpqValidationService: {} as never,
    cpqProductService: {} as never,
    salesDocumentNumberGenerator: {} as never,
  })
  return { quote, service }
}

describe('transitionStatus refuses unpriceable charges (PRICING_UNAVAILABLE)', () => {
  it.each(['with_customer', 'accepted'])('refuses %s with 422, the charge list and the next step', async (target) => {
    const { quote, service } = arrange([priced, flagged])
    await expect(service.transitionStatus('cpq-1', target, SCOPE)).rejects.toMatchObject({
      status: 422,
      message: 'PRICING_UNAVAILABLE',
      details: {
        message: expect.stringMatching(/re-activate the pricing table.*recalculate/),
        errors: [{
          lineId: 'L1',
          chargeCode: 'port-mrc',
          chargeName: 'Port MRC',
          message: 'V-LINE-2: Charge "Port MRC" (port-mrc) cannot be priced: its pricing table is missing, inactive or deleted',
        }],
      },
    })
    expect(quote.cpqStatus).toBe('ready')
  })

  it.each(['in_approval', 'ready', 'rejected', 'cancelled'])('still allows %s (only the customer-facing steps are blocked)', async (target) => {
    const { quote, service } = arrange([flagged])
    quote.cpqStatus = target === 'ready' ? 'with_customer' : 'ready'
    await service.transitionStatus('cpq-1', target, SCOPE)
    expect(quote.cpqStatus).toBe(target)
  })

  it('allows with_customer once every charge priced', async () => {
    const { quote, service } = arrange([priced])
    await service.transitionStatus('cpq-1', 'with_customer', SCOPE)
    expect(quote.cpqStatus).toBe('with_customer')
  })
})
