/**
 * `cpq.set_line_price` (PR #153 review, finding 19): ramp deals and line
 * prices through the AI chat and MCP. Input validation, the body sent to
 * `PUT …/price-adjustments/target` (parity with the route validator), the
 * preview-first refusal (no card on a conflict), an approval card made of
 * names, and the get_quote phase labels the agent explains a ramp with.
 */
import { createAiApiOperationRunner } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner'
import { cpqTargetPriceInputSchema } from '../../data/price-adjustments'
import { CPQ_WRITE_TOOLS, cpqQuotingAssistant } from '../../ai-agents'
import { setLinePriceInput, targetBodyOfInput } from '../../ai-tools/price-adjustments-pack'
import { withPhaseLabels } from '../../ai-tools/quotes-pack'
import { CUSTOMER_ID, FakeApi, LINE_ID, QUOTE_ID, getTool, makeCtx } from './harness'

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => {
  const actual = jest.requireActual('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner')
  return { ...actual, createAiApiOperationRunner: jest.fn() }
})

const mockedCreateRunner = jest.mocked(createAiApiOperationRunner)
const approvedCtx = () => makeCtx({ approvedPendingActionId: 'pending-action-1' })
const OTHER_LINE = '99999999-9999-4999-8999-999999999999'

const quote = (dealValue: number, monthly: number[] = [100, 100, 100]) => ({
  id: QUOTE_ID, quoteNumber: 'QUOTE-7', customerName: 'Acme Sp. z o.o.', cpqStatus: 'ready', version: 1, pricingRevision: 3, currencyCode: 'USD',
  pricingSummary: { dealValue: { offer: dealValue } },
  lines: [
    { lineId: LINE_ID, offeringName: 'Internet 300', quantity: 1, configuration: {}, termMonths: 12, startDate: null, endDate: null, charges: [
      { chargeCode: 'MRC_FEE', chargeName: 'Monthly fee', chargeType: 'mrc', unitPrice: monthly[2], totalPrice: monthly[2], standardTotalPrice: 100, schedule: [
        { fromMonth: 1, toMonth: 1, unitPrice: monthly[0], totalPrice: monthly[0], standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: 'Free trial' },
        { fromMonth: 2, toMonth: 4, unitPrice: monthly[1], totalPrice: monthly[1], standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: '50% off' },
        { fromMonth: 5, toMonth: null, unitPrice: monthly[2], totalPrice: monthly[2], standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: null },
      ] },
    ] },
    { lineId: OTHER_LINE, offeringName: 'Static IP', quantity: 1, configuration: {}, termMonths: 12, startDate: null, endDate: null, charges: [
      { chargeCode: 'IP_FEE', chargeName: 'IP fee', chargeType: 'mrc', unitPrice: 10, totalPrice: 10 },
    ] },
  ],
})
const existingRow = {
  id: 'other-row', level: 'line', quoteLineId: LINE_ID, chargeTypeFilter: null, adjustmentType: 'discount_percent', value: 10, currencyCode: null,
  fromMonth: 1, toMonth: null, phaseName: null, reasonCode: 'loyalty', createdByUserId: CUSTOMER_ID, createdByName: 'Ann Rep', createdByEmail: 'ann@example.com', createdAt: '2026-11-27T10:00:00.000Z',
}
const list = (items: unknown[]) => ({ items, total: items.length, page: 1, pageSize: 100, totalPages: 1, pricingRevision: 3, enabled: true,
  reasons: [{ value: 'promotion', label: 'Promotion', active: true }, { value: 'loyalty', label: 'Loyalty', active: true }] })

const rampInput = {
  quoteId: QUOTE_ID, lineId: LINE_ID, appliesTo: 'recurring',
  phases: [{ months: 1, adjustmentType: 'free' }, { months: 3, adjustmentType: 'discount_percent', value: 50 }],
  then: { adjustmentType: 'price_override', value: 120 }, reasonCode: 'promotion',
}

let api: FakeApi
beforeEach(() => {
  api = new FakeApi()
  mockedCreateRunner.mockReset()
  mockedCreateRunner.mockImplementation(() => ({ run: api.run }) as unknown as ReturnType<typeof createAiApiOperationRunner>)
})

const tool = () => getTool('cpq.set_line_price')

describe('cpq.set_line_price: input', () => {
  const parse = (patch: Record<string, unknown>) => setLinePriceInput.safeParse({ ...rampInput, ...patch })

  it('accepts a ramp, a one price and a removal', () => {
    expect(parse({}).success).toBe(true)
    expect(parse({ phases: [], then: { adjustmentType: 'discount_percent', value: 10 } }).success).toBe(true)
    expect(setLinePriceInput.safeParse({ quoteId: QUOTE_ID, lineId: LINE_ID, appliesTo: 'recurring', phases: [], then: null }).success).toBe(true)
  })

  it('refuses what the target cannot hold, with a reason the agent can act on', () => {
    expect(parse({ appliesTo: 'charge' }).success).toBe(false) // chargeCode missing
    expect(parse({ chargeCode: 'MRC_FEE' }).success).toBe(false) // chargeCode without appliesTo charge
    expect(parse({ appliesTo: 'one_time' }).success).toBe(false) // phases on one-time
    expect(parse({ phases: [{ months: 1, adjustmentType: 'discount_percent', value: 150 }] }).success).toBe(false)
    expect(parse({ phases: [{ months: 2, adjustmentType: 'price_override' }] }).success).toBe(false) // value missing
    expect(parse({ phases: [{ months: 2, adjustmentType: 'regular' }], then: null }).success).toBe(false) // nothing priced
    expect(parse({ reasonCode: undefined }).success).toBe(false)
    expect(parse({ reasonCode: 'other' }).success).toBe(false) // note missing
    expect(parse({ phases: Array.from({ length: 13 }, () => ({ months: 1, adjustmentType: 'free' })) }).success).toBe(false)
    expect(parse({ extra: true }).success).toBe(false)
  })

  it('builds the route body with the typed names only (billing names unnamed phases in the invoice language), valid for the route validator', () => {
    const body = targetBodyOfInput(setLinePriceInput.parse({ ...rampInput, phases: [...rampInput.phases, { months: 2, adjustmentType: 'discount_absolute', value: 15, name: 'Rabat startowy' }] }), 'USD')
    expect(body.phases).toEqual([
      { months: 1, adjustmentType: 'price_override', value: 0 },
      { months: 3, adjustmentType: 'discount_percent', value: 50 },
      { months: 2, adjustmentType: 'discount_absolute', value: 15, name: 'Rabat startowy' },
    ])
    expect(cpqTargetPriceInputSchema.safeParse({ ...body, expectedRevision: 3 }).success).toBe(true)
    const removal = targetBodyOfInput(setLinePriceInput.parse({ quoteId: QUOTE_ID, lineId: LINE_ID, appliesTo: 'charge', chargeCode: 'MRC_FEE', phases: [], then: null }), 'USD')
    expect(removal).toEqual({ target: { level: 'charge', quoteLineId: LINE_ID, chargeCode: 'MRC_FEE' }, phases: [], then: null, currencyCode: 'USD' })
    expect(cpqTargetPriceInputSchema.safeParse(removal).success).toBe(true)
  })

  it('is a destructive mutation allowlisted on the quoting assistant', () => {
    expect(tool().isMutation).toBe(true)
    expect(tool().isDestructive).toBe(true)
    expect(CPQ_WRITE_TOOLS).toContain('cpq.set_line_price')
    expect(cpqQuotingAssistant.allowedTools).toContain('cpq.set_line_price')
    expect(cpqQuotingAssistant.systemPrompt).toContain('cpq.set_line_price')
  })
})

describe('cpq.set_line_price: preview first, card by name', () => {
  it('shows an approval card with names, every phase with its price, the deal value change, the reason and warnings', async () => {
    api.on('GET', `/cpq/quotes/${QUOTE_ID}`, quote(1200, [100, 100, 100]))
      .on('GET', `/cpq/quotes/${QUOTE_ID}/price-adjustments`, list([]))
      .on('POST', `/cpq/quotes/${QUOTE_ID}/price-adjustments/target/preview`, { quote: quote(1110, [0, 50, 120]), errors: [] })
    const card = await tool().loadBeforeRecord!(setLinePriceInput.parse(rampInput), approvedCtx())
    expect(card).toMatchObject({ recordId: QUOTE_ID, entityType: 'cpq:cpq_quote_configuration', recordVersion: expect.any(String) })
    expect(card!.before).toEqual({ price: 'Standard price (no negotiated price)', dealValue: '$1,200.00' })
    expect(card!.after).toEqual({
      quote: 'QUOTE-7',
      customer: 'Acme Sp. z o.o.',
      line: 'Internet 300',
      appliesTo: 'Whole line · recurring',
      price: ['Month 1: Free trial $0.00', 'Months 2-4: 50% off $50.00', 'From month 5: Set price $120.00'],
      dealValue: '$1,110.00 (-$90.00)',
      reason: 'Promotion',
      warnings: ['Monthly fee: priced above the standard price'],
    })
    // Nothing on the card is an id or a raw code.
    expect(JSON.stringify(card!.after)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}|price_override|discount_percent|promotion\b|MRC_FEE/)
    expect(api.writes()).toHaveLength(0)
  })

  it('refuses before any card when the preview reports a conflict, naming the other target', async () => {
    api.on('GET', `/cpq/quotes/${QUOTE_ID}`, quote(1200))
      .on('GET', `/cpq/quotes/${QUOTE_ID}/price-adjustments`, list([existingRow]))
      .on('POST', `/cpq/quotes/${QUOTE_ID}/price-adjustments/target/preview`, {
        quote: quote(1200), errors: [{ adjustmentId: 'draft-1', code: 'ADJUSTMENT_OVERLAP', conflictsWith: 'other-row', fromMonth: 1, toMonth: 1 }],
      })
    await expect(tool().loadBeforeRecord!(setLinePriceInput.parse(rampInput), approvedCtx()))
      .rejects.toThrow('Not proposed: This price overlaps another negotiated price: Internet 300 · Whole line · all charges (10% off). Remove that one first, or change it instead.')
  })

  it('names the charge and the phase of a pricing error instead of its code', async () => {
    api.on('GET', `/cpq/quotes/${QUOTE_ID}`, quote(1200))
      .on('GET', `/cpq/quotes/${QUOTE_ID}/price-adjustments`, list([]))
      .on('POST', `/cpq/quotes/${QUOTE_ID}/price-adjustments/target/preview`, {
        quote: quote(1200), errors: [{ adjustmentId: 'draft-2', code: 'TYPE_NOT_ALLOWED', chargeCode: 'MRC_FEE', fromMonth: 2, toMonth: 4 }],
      })
    const error = await tool().loadBeforeRecord!(setLinePriceInput.parse(rampInput), approvedCtx()).catch((caught: Error) => caught)
    expect((error as Error).message).toBe('Not proposed: Monthly fee, Months 2-4: This kind of adjustment is not allowed for this charge')
  })

  it('refuses a line that is not on the quote', async () => {
    api.on('GET', `/cpq/quotes/${QUOTE_ID}`, quote(1200))
    await expect(tool().loadBeforeRecord!(setLinePriceInput.parse({ ...rampInput, lineId: '12121212-1212-4212-8212-121212121212' }), approvedCtx()))
      .rejects.toThrow(/is not on quote QUOTE-7/)
  })

  it('previews again on confirm and writes nothing when a conflict appeared meanwhile', async () => {
    api.on('GET', `/cpq/quotes/${QUOTE_ID}`, quote(1200))
      .on('GET', `/cpq/quotes/${QUOTE_ID}/price-adjustments`, list([existingRow]))
      .on('POST', `/cpq/quotes/${QUOTE_ID}/price-adjustments/target/preview`, {
        quote: quote(1200), errors: [{ adjustmentId: 'draft-1', code: 'ADJUSTMENT_OVERLAP', conflictsWith: 'other-row' }],
      })
    await expect(tool().handler(setLinePriceInput.parse(rampInput), approvedCtx())).rejects.toThrow(/overlaps/)
    expect(api.writes()).toHaveLength(0)
  })

  it('relays a refused write in plain words, not its code', async () => {
    api.on('GET', `/cpq/quotes/${QUOTE_ID}`, quote(1200))
      .on('GET', `/cpq/quotes/${QUOTE_ID}/price-adjustments`, list([]))
      .on('POST', `/cpq/quotes/${QUOTE_ID}/price-adjustments/target/preview`, 'ADJUSTMENT_LOCKED', 409)
    await expect(tool().loadBeforeRecord!(setLinePriceInput.parse(rampInput), approvedCtx())).rejects.toThrow('Adjustments are locked for this quote')
  })
})

describe('cpq.get_quote: phase labels', () => {
  it('names every phase of a phased charge so the agent can explain a ramp', () => {
    const labelled = withPhaseLabels({ ...quote(1200), lines: [{ lineId: LINE_ID, charges: [{ chargeCode: 'MRC_FEE', schedule: [
      { fromMonth: 1, toMonth: 1, unitPrice: 0, totalPrice: 0, standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: null, adjustmentType: 'price_override', adjustmentValue: 0 },
      { fromMonth: 2, toMonth: 4, unitPrice: 50, totalPrice: 50, standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: null, adjustmentType: 'discount_percent', adjustmentValue: 50 },
      { fromMonth: 5, toMonth: 6, unitPrice: 100, totalPrice: 100, standardUnitPrice: 100, standardTotalPrice: 100, source: 'list', name: null },
      { fromMonth: 7, toMonth: null, unitPrice: 110, totalPrice: 110, standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: 'Year 2', adjustmentType: 'price_override', adjustmentValue: 110 },
    ] }] }] }) as { lines: Array<{ charges: Array<{ schedule: Array<{ label: string }> }> }> }
    expect(labelled.lines[0].charges[0].schedule.map((segment) => segment.label)).toEqual(['Free trial', '50% off', 'Regular price', 'Year 2'])
    const plain = { id: QUOTE_ID, lines: [{ lineId: LINE_ID, charges: [{ chargeCode: 'X' }] }] }
    expect(withPhaseLabels(plain)).toBe(plain)
  })
})
