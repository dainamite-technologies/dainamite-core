import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DetailHeaderActions } from '../DetailHeaderActions'

type FakeWidget = {
  widgetId: string
  moduleId: string
  placement?: { priority?: number }
  module: { metadata: { id: string; priority?: number }; Widget: React.ComponentType<{ context: unknown; data: unknown }> }
}

let injected: FakeWidget[] = []
const useInjectionWidgets = jest.fn<{ widgets: FakeWidget[] }, [string, unknown]>(() => ({ widgets: injected }))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionWidgets: (spotId: string, options: unknown) => useInjectionWidgets(spotId, options),
}))

const button = (label: string) => <button type="button">{label}</button>

const widget = (id: string, priority?: number): FakeWidget => ({
  widgetId: id,
  moduleId: 'acme',
  placement: priority === undefined ? undefined : { priority },
  module: {
    metadata: { id },
    Widget: ({ context, data }) => (
      <button
        type="button"
        data-record={(context as { recordId: string }).recordId}
        data-same={String(data === record)}
        data-shared={String(typeof (context as { sharedState?: { get?: unknown } }).sharedState?.get === 'function')}
      >
        {id}
      </button>
    ),
  },
})

const record = { id: 'q1', status: 'approved' }
const context = { recordId: 'q1', record }

/** Button labels in render order. */
const order = (html: string) => Array.from(html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)).map((m) => m[1])

beforeEach(() => {
  injected = []
  useInjectionWidgets.mockClear()
})

it('renders only the page buttons, in the given order, when nothing is injected', () => {
  const html = renderToStaticMarkup(
    <DetailHeaderActions
      spotId="billing.invoice.detail:header-actions"
      context={context}
      actions={[
        { id: 'view', priority: 500, node: button('View') },
        { id: 'hidden', priority: 450, node: null },
        { id: 'add', priority: 400, node: button('Add') },
      ]}
      trailing={button('More')}
    />,
  )
  expect(order(html)).toEqual(['View', 'Add', 'More'])
  expect(useInjectionWidgets).toHaveBeenCalledWith('billing.invoice.detail:header-actions', { context, triggerOnLoad: true })
})

it('places injected buttons by priority between page buttons and keeps the trailing menu last', () => {
  injected = [widget('Pdf', 450), widget('Default'), widget('First', 900), widget('Second', 420)]
  const html = renderToStaticMarkup(
    <DetailHeaderActions
      spotId="billing.invoice.detail:header-actions"
      context={context}
      actions={[
        { id: 'view', priority: 500, node: button('View') },
        { id: 'add', priority: 400, node: button('Add') },
      ]}
      trailing={button('More')}
    />,
  )
  expect(order(html)).toEqual(['First', 'View', 'Pdf', 'Second', 'Add', 'Default', 'More'])
})

it('puts the page button first on a priority tie and passes the record and shared state to widgets', () => {
  injected = [widget('Injected', 500)]
  const html = renderToStaticMarkup(
    <DetailHeaderActions
      spotId="billing.invoice.detail:header-actions"
      context={context}
      actions={[{ id: 'view', priority: 500, node: button('View') }]}
    />,
  )
  expect(order(html)).toEqual(['View', 'Injected'])
  expect(html).toContain('data-record="q1"')
  expect(html).toContain('data-same="true"')
  expect(html).toContain('data-shared="true"')
})

it('renders nothing without page buttons, widgets or a trailing menu', () => {
  expect(
    renderToStaticMarkup(<DetailHeaderActions spotId="billing.payment_import.detail:header-actions" context={context} actions={[]} />),
  ).toBe('')
})
