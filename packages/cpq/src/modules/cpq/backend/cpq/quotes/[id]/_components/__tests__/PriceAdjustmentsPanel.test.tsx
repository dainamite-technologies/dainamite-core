import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { PriceAdjustmentsPanel, PRICE_ADJUSTMENTS_SPOT_ID } from '../PriceAdjustmentsPanel'
import { AdjustPriceAction, PriceAdjustmentProvider, type PriceAdjustmentUi } from '../priceAdjustmentContext'
import { adjustmentAccess } from '../../../../../../lib/priceAdjustmentView'
import { OrderPriceAdjustmentsPanel } from '../../../../orders/[id]/_components/OrderPriceAdjustmentsPanel'
import { ChargeBreakdownTable } from '../../../../../../components/ChargeBreakdownTable'
import { LineActionBadge } from '../../../../../../components/ArcLineDiff'

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: ({ spotId }: { spotId: string }) => <div data-spot={spotId} />,
}))

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
const line = { lineId: 'l1', offeringName: 'Fiber 1G', offeringId: 'o1', configuration: {}, charges: [{ chargeCode: 'fee', chargeName: 'Monthly fee' }] }
const item = {
  id: 'a1', level: 'charge' as const, quoteLineId: 'l1', chargeCode: 'fee', adjustmentType: 'price_override' as const, value: 80,
  currencyCode: 'USD', reasonCode: 'competitive_match', reasonNote: 'Beat rival', createdByUserId: '77777777-7777-4777-8777-777777777777', createdAt: '2026-11-10T10:00:00.000Z',
  createdByName: 'Ann Rep', createdByEmail: 'ann@example.com',
}

function ui(patch: Partial<Parameters<typeof adjustmentAccess>[0]> = {}, extra: Partial<PriceAdjustmentUi> = {}): PriceAdjustmentUi {
  const input = { enabled: true, canAdjust: true, cpqStatus: 'ready', convertedOrderId: null, ...patch }
  return {
    access: adjustmentAccess(input), quoteType: 'new', cpqStatus: input.cpqStatus, reasonLabels: { competitive_match: 'Competitive match' },
    invalidIds: new Set(), canDeleteInvalid: false, openPrice: jest.fn(), edit: jest.fn(), remove: jest.fn(), reload: jest.fn(), ...extra,
  }
}
const render = (value: PriceAdjustmentUi, node: React.ReactNode) =>
  renderToStaticMarkup(<I18nProvider locale="en" dict={{}}><PriceAdjustmentProvider value={value}>{node}</PriceAdjustmentProvider></I18nProvider>)
const panel = (errors = new Map<string, string>()) => <PriceAdjustmentsPanel quoteId="q1" items={[item]} total={1} lines={[line]} currency="USD" errorsById={errors} />

it('lists one row per target with its price, reason label, note, author name and edit/delete, plus the injection spot', () => {
  const html = render(ui(), panel())
  const content = text(html)
  expect(content).toContain('Fiber 1G · Charge · Monthly fee')
  expect(content).toContain('Set price $80.00')
  expect(content).toContain('Competitive match Beat rival')
  expect(content).toContain('Ann Rep')
  // The tooltip carries the email, never the user id.
  expect(html).toContain('title="ann@example.com"')
  expect(html).not.toContain('77777777')
  expect(html).toContain('aria-label="Edit adjustment"')
  expect(html).toContain('aria-label="Delete adjustment"')
  expect(html).toContain(`data-spot="${PRICE_ADJUSTMENTS_SPOT_ID}"`)
})

it('when locked, explains why and offers no edit or delete for valid rows', () => {
  const html = render(ui({ cpqStatus: 'in_approval' }), panel())
  // The translated status label, not the raw status code.
  expect(text(html)).toContain('Adjustments are locked in status In Approval')
  expect(text(html)).not.toContain('in_approval')
  expect(html).not.toContain('Edit adjustment')
  expect(html).not.toContain('Delete adjustment')
})

it('keeps Delete for an invalid row while locked and names the error in text', () => {
  const html = render(ui({ cpqStatus: 'in_approval' }, { invalidIds: new Set(['a1']), canDeleteInvalid: true }), panel(new Map([['a1', 'ABOVE_STANDARD']])))
  expect(text(html)).toContain('Invalid: The price is above the standard price')
  expect(html).toContain('Delete adjustment')
  expect(html).not.toContain('Edit adjustment')
})

it('stays visible but read-only when the toggle is off and adjustments exist', () => {
  const html = render(ui({ enabled: false }), panel())
  expect(text(html)).toContain('Manual price adjustments are turned off')
  expect(text(html)).toContain('Competitive match')
  expect(html).not.toContain('Edit adjustment')
  expect(html).not.toContain('Delete adjustment')
})

it('renders nothing when the toggle is off and nothing is stored', () => {
  expect(render(ui({ enabled: false }), <PriceAdjustmentsPanel quoteId="q1" items={[]} total={0} lines={[line]} currency="USD" errorsById={new Map()} />)).toBe('')
})

it('groups phases of one target into one row: "2 phases: Free trial (month 1) → 50% off (months 2-4), then regular"', () => {
  const phase = (id: string, patch: object) => ({ ...item, id, level: 'line' as const, chargeCode: null, chargeTypeFilter: 'mrc' as const, ...patch })
  const items = [phase('p2', { adjustmentType: 'discount_percent', value: 50, fromMonth: 2, toMonth: 4, phaseName: '50% off', createdByName: null, createdByEmail: 'bob@example.com', updatedAt: '2026-11-12T10:00:00.000Z' }),
    phase('p1', { value: 0, fromMonth: 1, toMonth: 1, phaseName: 'Free trial' })]
  const html = render(ui(), <PriceAdjustmentsPanel quoteId="q1" items={items} total={2} lines={[line]} errorsById={new Map()} />)
  expect(html.match(/data-testid="cpq-price-adjustment-row"/g)).toHaveLength(1)
  expect(text(html)).toContain('2 phases: Free trial (month 1) → 50% off (months 2-4), then regular')
  // The header counts targets (one row), not the two stored rows.
  expect(html).toMatch(/data-testid="cpq-price-adjustments-count"[^>]*>1</)
  // The set shows the author of its latest change; no name falls back to the email.
  expect(text(html)).toContain('bob@example.com')
})

it('hides the % action without permission and disables it with a tooltip on ARC mirror lines', () => {
  const charge = { chargeCode: 'fee', chargeName: 'Monthly fee', chargeType: 'mrc' as const, unitPrice: 100, totalPrice: 100 }
  expect(render(ui({ canAdjust: false }), <><AdjustPriceAction line={line} /><AdjustPriceAction line={line} charge={charge} /></>)).toBe('')
  const mirror = { ...line, configuration: { _arcMirroredFromItemId: 'item' } }
  const html = render(ui({}, { quoteType: 'amend' }), <AdjustPriceAction line={mirror} charge={charge} />)
  expect(html).toContain('disabled')
  expect(html).toContain('Price changes on existing subscription items arrive with a later release')
  expect(render(ui(), <AdjustPriceAction line={line} charge={{ ...charge, chargeType: 'usage' }} />)).toBe('')
})

it('shows one icon-only Adjust price button on the line and on a charge', () => {
  const charge = { chargeCode: 'fee', chargeName: 'Monthly fee', chargeType: 'mrc' as const, unitPrice: 100, totalPrice: 100 }
  const html = render(ui(), <><AdjustPriceAction line={line} /><AdjustPriceAction line={line} charge={charge} /></>)
  expect(html).toContain('data-testid="cpq-adjust-price-line"')
  expect(html).toContain('data-testid="cpq-adjust-price-charge"')
  expect(html.match(/aria-label="Adjust price"/g)).toHaveLength(2)
  expect(text(html)).not.toContain('Adjust price')
  const mirror = render(ui({}, { quoteType: 'amend' }), <AdjustPriceAction line={{ ...line, configuration: { _arcMirroredFromItemId: 'item' } }} />)
  expect(mirror).toContain('disabled')
})

it('shows an error with Retry when the adjustment list failed to load, instead of hiding the panel', () => {
  const reload = jest.fn()
  const html = render(ui({ loadFailed: true }, { reload }), <PriceAdjustmentsPanel quoteId="q1" items={[]} lines={[line]} errorsById={new Map()} />)
  expect(html).toContain('data-testid="cpq-price-adjustments-load-error"')
  expect(text(html)).toContain('Price adjustments could not be loaded')
  expect(text(html)).toContain('Retry')
  // The % action stays visible, disabled with the reason.
  const action = render(ui({ loadFailed: true }), <AdjustPriceAction line={line} />)
  expect(action).toContain('disabled')
  expect(action).toContain('Price adjustments could not be loaded')
})

it('names an unknown author, a removed charge and a removed line, and disables Edit on a removed line', () => {
  const orphan = { ...item, id: 'a2', quoteLineId: 'gone-line', chargeCode: 'OLD_FEE', createdByName: null, createdByEmail: null }
  const removedCharge = { ...item, id: 'a3', chargeCode: 'OLD_SETUP' }
  const html = render(ui(), <PriceAdjustmentsPanel quoteId="q1" items={[removedCharge, orphan]} lines={[line]} errorsById={new Map()} />)
  const content = text(html)
  expect(content).toContain('Fiber 1G · Removed charge')
  expect(content).toContain('Removed line · Removed charge')
  expect(content).toContain('Unknown user')
  expect(content).not.toMatch(/OLD_FEE|OLD_SETUP|77777777/)
  expect(html).toContain('The line was removed from the quote: delete this adjustment instead')
})

it('shows reason labels in the UI language and never the raw code', () => {
  const pl = { 'cpq.priceAdjustments.reasons.promotion': 'Promocja', 'cpq.priceAdjustments.reasons.unknown': 'Nieznany powód' }
  const rows = [{ ...item, reasonCode: 'promotion' }, { ...item, id: 'a9', chargeCode: 'fee2', reasonCode: 'custom_code' }]
  const html = renderToStaticMarkup(<I18nProvider locale="pl" dict={pl}><PriceAdjustmentProvider value={ui({}, { reasonLabels: {} })}>
    <PriceAdjustmentsPanel quoteId="q1" items={rows} lines={[line]} errorsById={new Map()} />
  </PriceAdjustmentProvider></I18nProvider>)
  expect(text(html)).toContain('Promocja')
  expect(text(html)).toContain('Nieznany powód')
  expect(text(html)).not.toContain('custom_code')
})

it('order panel: counts targets, names reasons and authors, never ids', () => {
  const phase = (id: string, patch: object) => ({ ...item, id, level: 'line' as const, chargeCode: null, chargeTypeFilter: 'mrc' as const, reasonCode: 'promotion', reasonLabel: 'Promotion', ...patch })
  const adjustments = [phase('o1', { value: 0, fromMonth: 1, toMonth: 1, phaseName: 'Free trial' }), phase('o2', { adjustmentType: 'discount_percent', value: 50, fromMonth: 2, toMonth: 4, phaseName: null, createdByName: null, createdByEmail: null })]
  const html = renderToStaticMarkup(<I18nProvider locale="en" dict={{}}>
    <OrderPriceAdjustmentsPanel orderId="o" adjustments={adjustments} lines={[{ lineId: 'ol1', sourceQuoteLineId: 'l1', offeringName: 'Fiber 1G', charges: [] }]} />
  </I18nProvider>)
  expect(html).toMatch(/data-testid="cpq-order-price-adjustments-count"[^>]*>1</)
  expect(text(html)).toContain('2 phases: Free trial (month 1) → 50% off (months 2-4), then regular')
  expect(text(html)).toContain('Promotion')
  expect(html).not.toContain('77777777')
})

it('charge breakdown: one phase count, a translated pricing method and term marks; line action badge translated', () => {
  const charge = {
    chargeCode: 'fee', chargeName: 'Monthly fee', chargeType: 'mrc' as const, pricingMethod: 'flat', unitPrice: 100, totalPrice: 100,
    schedule: [
      { fromMonth: 1, toMonth: 1, unitPrice: 0, totalPrice: 0, standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual' as const, name: null, adjustmentType: 'price_override' as const, adjustmentValue: 0 },
      { fromMonth: 2, toMonth: 3, unitPrice: 100, totalPrice: 100, standardUnitPrice: 100, standardTotalPrice: 100, source: 'list' as const, name: null },
      { fromMonth: 4, toMonth: 6, unitPrice: 50, totalPrice: 50, standardUnitPrice: 100, standardTotalPrice: 100, source: 'manual' as const, name: null, adjustmentType: 'discount_percent' as const, adjustmentValue: 50 },
      { fromMonth: 7, toMonth: null, unitPrice: 100, totalPrice: 100, standardUnitPrice: 100, standardTotalPrice: 100, source: 'list' as const, name: null },
    ],
  }
  const html = renderToStaticMarkup(<I18nProvider locale="en" dict={{}}>
    <ChargeBreakdownTable charges={[charge]} currency="USD" termMonths={5} openDetailIndex={0} onToggleDetail={jest.fn()} />
    <LineActionBadge action="add" />
  </I18nProvider>)
  // Two priced phases: the regular gap (months 2-3) and the regular tail do not count.
  expect(html).toMatch(/data-testid="cpq-charge-phases"[^>]*>(<span[^>]*>)?2 phases</)
  expect(text(html)).toContain('Flat Fee')
  expect(html).not.toMatch(/>flat</)
  // Unnamed phases read by what they do, the same as the panel.
  expect(text(html)).toContain('Free trial')
  expect(text(html)).toContain('50% off')
  expect(text(html)).toContain('after the term')
  expect(html).toMatch(/data-testid="cpq-line-action"[^>]*>(<span[^>]*>)?new</)
})
