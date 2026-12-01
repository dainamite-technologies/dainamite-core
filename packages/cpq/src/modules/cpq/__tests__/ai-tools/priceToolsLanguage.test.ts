/**
 * Review round 2, #3: the price tools speak the operator's language, like the
 * inventory tools (`ai-tools/_i18n.ts`). The request resolves Polish here; the
 * card, the phase month ranges and the get_quote phase labels come out in
 * Polish, and a one-month phase reads "Miesiąc 1", not "Miesiące 1-1".
 */
import { createAiApiOperationRunner } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner'
import { setLinePriceInput } from '../../ai-tools/price-adjustments-pack'
import { LINE_ID, QUOTE_ID, CUSTOMER_ID, FakeApi, getTool, makeCtx } from './harness'

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => {
  const actual = jest.requireActual('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner')
  return { ...actual, createAiApiOperationRunner: jest.fn() }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => {
  const pl = jest.requireActual('../../i18n/pl.json') as Record<string, string>
  const fill = (text: string, params?: Record<string, unknown>) =>
    text.replace(/\{(\w+)\}/g, (match, name: string) => (params && name in params ? String(params[name]) : match))
  return {
    resolveTranslations: async () => ({
      locale: 'pl',
      translate: (key: string, fallback: string, params?: Record<string, unknown>) => fill(pl[key] ?? fallback, params),
    }),
  }
})

const mockedCreateRunner = jest.mocked(createAiApiOperationRunner)

const quote = (dealValue: number, monthly: number[]) => ({
  id: QUOTE_ID, quoteNumber: 'QUOTE-7', customerName: 'Acme Sp. z o.o.', cpqStatus: 'ready', version: 1, pricingRevision: 3, currencyCode: 'PLN',
  pricingSummary: { dealValue: { offer: dealValue } },
  lines: [{ lineId: LINE_ID, offeringName: 'Internet 300', quantity: 1, configuration: {}, termMonths: 12, startDate: null, endDate: null, charges: [
    { chargeCode: 'MRC_FEE', chargeName: 'Abonament', chargeType: 'mrc', unitPrice: monthly[1], totalPrice: monthly[1], standardTotalPrice: 100, schedule: [
      { fromMonth: 1, toMonth: 1, unitPrice: monthly[0], totalPrice: monthly[0], standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual', name: null, adjustmentType: 'price_override', adjustmentValue: 0 },
      { fromMonth: 2, toMonth: null, unitPrice: monthly[1], totalPrice: monthly[1], standardUnitPrice: 100, standardTotalPrice: 100, source: 'list', name: null },
    ] },
  ] }],
})
const freeRow = {
  id: 'row-1', level: 'line', quoteLineId: LINE_ID, chargeTypeFilter: 'mrc', adjustmentType: 'price_override', value: 0, currencyCode: 'PLN',
  fromMonth: 1, toMonth: 1, phaseName: null, reasonCode: 'promotion', createdByUserId: CUSTOMER_ID, createdByName: 'Anna', createdByEmail: null, createdAt: '2026-11-27T10:00:00.000Z',
}
const list = (items: unknown[]) => ({ items, total: items.length, page: 1, pageSize: 100, totalPages: 1, pricingRevision: 3, enabled: true,
  reasons: [{ value: 'promotion', label: 'Promotion', active: true }] })

let api: FakeApi
beforeEach(() => {
  api = new FakeApi()
  mockedCreateRunner.mockReset()
  mockedCreateRunner.mockImplementation(() => ({ run: api.run }) as unknown as ReturnType<typeof createAiApiOperationRunner>)
})

describe('price tools in the operator language', () => {
  it('cpq.set_line_price: the approval card is in Polish', async () => {
    api.on('GET', `/cpq/quotes/${QUOTE_ID}`, quote(1200, [100, 100]))
      .on('GET', `/cpq/quotes/${QUOTE_ID}/price-adjustments`, list([]))
      .on('POST', `/cpq/quotes/${QUOTE_ID}/price-adjustments/target/preview`, { quote: quote(1100, [0, 100]), errors: [] })
    const input = setLinePriceInput.parse({
      quoteId: QUOTE_ID, lineId: LINE_ID, appliesTo: 'recurring', phases: [{ months: 1, adjustmentType: 'free' }], reasonCode: 'promotion',
    })
    const card = await getTool('cpq.set_line_price').loadBeforeRecord!(input, makeCtx({ approvedPendingActionId: 'pending-1' }))
    expect(card!.before).toMatchObject({ price: 'Cena standardowa (bez ceny negocjowanej)' })
    const after = card!.after as { price: string[] }
    expect(after.price[0]).toMatch(/^Miesiąc 1: /)
    expect(after.price[1]).toMatch(/^Od miesiąca 2: Cena regularna/)
    expect((card as { display: { fieldLabels: Record<string, string> } }).display.fieldLabels).toEqual({
      quote: 'Oferta', customer: 'Klient', line: 'Pozycja', appliesTo: 'Dotyczy', price: 'Cena',
      dealValue: 'Wartość transakcji', reason: 'Powód', warnings: 'Sprawdź przed potwierdzeniem',
    })
  })

  it('cpq.list_price_adjustments: month ranges and the regular price are in Polish', async () => {
    api.on('GET', `/cpq/quotes/${QUOTE_ID}/price-adjustments`, list([freeRow]))
      .on('GET', `/cpq/quotes/${QUOTE_ID}`, quote(1100, [0, 100]))
    const result = await getTool('cpq.list_price_adjustments').handler({ quoteId: QUOTE_ID }, makeCtx()) as {
      targets: Array<{ phases: Array<{ months: string; name: string }> }>
    }
    expect(result.targets[0].phases.map((phase) => phase.months)).toEqual(['Miesiąc 1', 'Od miesiąca 2'])
    expect(result.targets[0].phases[1].name).toBe('Cena regularna')
  })

  it('cpq.get_quote: phase labels are in Polish', async () => {
    api.on('GET', `/cpq/quotes/${QUOTE_ID}`, quote(1100, [0, 100]))
    const result = await getTool('cpq.get_quote').handler({ quoteId: QUOTE_ID }, makeCtx()) as {
      quote: { lines: Array<{ charges: Array<{ schedule: Array<{ label: string }> }> }> }
    }
    expect(result.quote.lines[0].charges[0].schedule[1].label).toBe('Cena regularna')
  })
})
