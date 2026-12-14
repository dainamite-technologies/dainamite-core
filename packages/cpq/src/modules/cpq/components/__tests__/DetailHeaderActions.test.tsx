import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { registerComponentOverrides } from '@open-mercato/shared/modules/widgets/component-registry'
import { DetailHeaderActions } from '../DetailHeaderActions'
import { CPQ_ORDER_HEADER_ACTIONS, CPQ_SUBSCRIPTION_HEADER_ACTIONS, detailHeaderActionsComponentId, hideHeaderActions, replaceHeaderAction } from '../../lib/detailHeaderActions'
import { SUBSCRIPTION_STATUS_ACTIONS } from '../../lib/subscriptionStatusActions'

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
      spotId="cpq.quote.detail:header-actions"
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
  expect(useInjectionWidgets).toHaveBeenCalledWith('cpq.quote.detail:header-actions', { context, triggerOnLoad: true })
})

it('places injected buttons by priority between page buttons and keeps the trailing menu last', () => {
  injected = [widget('Pdf', 450), widget('Default'), widget('First', 900), widget('Second', 420)]
  const html = renderToStaticMarkup(
    <DetailHeaderActions
      spotId="cpq.quote.detail:header-actions"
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
      spotId="cpq.quote.detail:header-actions"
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
    renderToStaticMarkup(<DetailHeaderActions spotId="cpq.asset.detail:header-actions" context={context} actions={[]} />),
  ).toBe('')
})

describe('UMES component handle of the row', () => {
  const SPOT = 'cpq.order.detail:header-actions'
  const rowActions = [
    { id: 'view', priority: 500, node: button('View') },
    { id: 'activate', priority: 300, node: button('Activate') },
    { id: 'cancel', priority: 200, node: button('Cancel') },
  ]

  afterEach(() => registerComponentOverrides([]))

  it('is the spot id with ":" turned into "."', () => {
    expect(detailHeaderActionsComponentId(SPOT)).toBe('section:cpq.order.detail.header-actions')
  })

  it('renders as before without an override', () => {
    const html = renderToStaticMarkup(<DetailHeaderActions spotId={SPOT} context={context} actions={rowActions} />)
    expect(order(html)).toEqual(['View', 'Activate', 'Cancel'])
  })

  it('lets a propsTransform hide a built-in button by id, keeping widgets and the trailing menu', () => {
    injected = [widget('Injected', 250)]
    registerComponentOverrides([
      { target: { componentId: detailHeaderActionsComponentId(SPOT) }, priority: 10, propsTransform: hideHeaderActions('activate') },
    ])
    const html = renderToStaticMarkup(
      <DetailHeaderActions spotId={SPOT} context={context} actions={rowActions} trailing={button('More')} />,
    )
    expect(order(html)).toEqual(['View', 'Injected', 'Cancel', 'More'])
  })

  it('lets a propsTransform replace a built-in button in its place, with the record at hand', () => {
    registerComponentOverrides([
      {
        target: { componentId: detailHeaderActionsComponentId(SPOT) },
        priority: 10,
        propsTransform: replaceHeaderAction<typeof record>('activate', (action, props) =>
          action.node ? button(`Install ${props.context.record.id}`) : null,
        ),
      },
    ])
    const html = renderToStaticMarkup(<DetailHeaderActions spotId={SPOT} context={context} actions={rowActions} />)
    expect(order(html)).toEqual(['View', 'Install q1', 'Cancel'])
  })

  it('does not touch the rows of other spots', () => {
    registerComponentOverrides([
      { target: { componentId: detailHeaderActionsComponentId('other.entity.detail:header-actions') }, priority: 10, propsTransform: hideHeaderActions('activate') },
    ])
    const html = renderToStaticMarkup(<DetailHeaderActions spotId={SPOT} context={context} actions={rowActions} />)
    expect(order(html)).toEqual(['View', 'Activate', 'Cancel'])
  })
})

describe('header action transforms', () => {
  it('leave props without an actions array unchanged', () => {
    const props = { spotId: 'x' }
    expect(hideHeaderActions('a')(props)).toBe(props)
    expect(replaceHeaderAction('a', () => null)(props)).toBe(props)
  })

  it('replaceHeaderAction keeps the id and priority and can hide the button', () => {
    const result = replaceHeaderAction('a', () => null)({ actions: [{ id: 'a', priority: 300, node: 'A' }, { id: 'b', priority: 200, node: 'B' }] })
    expect(result.actions).toEqual([{ id: 'a', priority: 300, node: null }, { id: 'b', priority: 200, node: 'B' }])
  })
})

it('publishes the order row handle and the Activate action id', () => {
  expect(CPQ_ORDER_HEADER_ACTIONS.componentId).toBe('section:cpq.order.detail.header-actions')
  expect(CPQ_ORDER_HEADER_ACTIONS.actionIds).toEqual({
    viewSalesOrder: 'view-sales-order',
    sourceQuote: 'source-quote',
    activate: 'activate',
    cancel: 'cancel',
  })
})

it('publishes the subscription row handle and the ids of its buttons', () => {
  expect(CPQ_SUBSCRIPTION_HEADER_ACTIONS.componentId).toBe('section:cpq.subscription.detail.header-actions')
  expect(CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds).toEqual({ amend: 'amend', renew: 'renew', cancel: 'cancel' })
  // One id per status transition the page can show.
  expect(Object.keys(CPQ_SUBSCRIPTION_HEADER_ACTIONS.statusActionIds).sort()).toEqual([...SUBSCRIPTION_STATUS_ACTIONS].sort())
  for (const action of SUBSCRIPTION_STATUS_ACTIONS) {
    expect(CPQ_SUBSCRIPTION_HEADER_ACTIONS.statusActionIds[action]).toBe(`status-${action}`)
  }
})
