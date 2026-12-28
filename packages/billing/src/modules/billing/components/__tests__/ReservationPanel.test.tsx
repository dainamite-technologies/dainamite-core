/**
 * @jest-environment node
 *
 * Funded prepaid reservation panel (spec 2026-12-10, UC-B2) on the billing
 * account page: Total, Reserved, Available, Shortfall, read only. Hidden in
 * `off` mode and without `billing.funding.view`; loading, empty and error
 * states are covered.
 */
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string>) =>
    (fallback ?? _key).replace(/\{(\w+)\}/g, (_m: string, name: string) => params?.[name] ?? `{${name}}`),
  useLocale: () => 'en',
}))
jest.mock('@open-mercato/ui/primitives/tag', () => ({
  Tag: (p: { children: React.ReactNode }) => <span data-tag="">{p.children}</span>,
}))
jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: (p: { children: React.ReactNode }) => <button type="button">{p.children}</button>,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: () => new Promise(() => {}) }))

let mockPeriodEnd = (iso: string) => iso
jest.mock('../useBillingDisplaySettings', () => ({ useServicePeriodEnd: () => (iso: string) => mockPeriodEnd(iso) }))

import { panelStateOf, ReservationPanel, ReservationPanelView } from '../ReservationPanel'

const reservation = {
  periodStart: '2026-05-01',
  periodEnd: '2026-05-31',
  total: '150.0000',
  requirement: '100.0000',
  reserved: '100.0000',
  available: '50.0000',
  shortfall: '0.0000',
  status: 'open' as const,
}

const render = (state: Parameters<typeof ReservationPanelView>[0]['state']) =>
  renderToStaticMarkup(<ReservationPanelView state={state} currencyCode="EUR" onRetry={() => undefined} />)

describe('panelStateOf', () => {
  it('hides the panel in off mode, without the feature (403) and for a postpaid account (409)', () => {
    expect(panelStateOf({ ok: true, status: 200, result: { mode: 'off', state: null, reservation: null } })).toEqual({ kind: 'hidden' })
    expect(panelStateOf({ ok: false, status: 403 })).toEqual({ kind: 'hidden' })
    expect(panelStateOf({ ok: false, status: 409 })).toEqual({ kind: 'hidden' })
  })

  it('reports a server failure as an error', () => {
    expect(panelStateOf({ ok: false, status: 500 })).toEqual({ kind: 'error' })
  })

  it('is ready with the reservation in reserve mode', () => {
    const state = panelStateOf({ ok: true, status: 200, result: { mode: 'reserve', state: 'funded', reservation } })
    expect(state).toEqual({ kind: 'ready', funding: { mode: 'reserve', state: 'funded', reservation } })
  })
})

describe('ReservationPanelView', () => {
  it('starts in the loading state', () => {
    const html = renderToStaticMarkup(<ReservationPanel accountId="acc-1" currencyCode="EUR" />)
    expect(html).toContain('Loading the reservation...')
    expect(html).toContain('aria-busy="true"')
  })

  it('renders nothing when hidden', () => {
    expect(render({ kind: 'hidden' })).toBe('')
  })

  it('shows an error with a retry button', () => {
    const html = render({ kind: 'error' })
    expect(html).toContain('Could not load the reservation.')
    expect(html).toContain('role="alert"')
    expect(html).toContain('Retry')
  })

  it('shows total, reserved, available and shortfall in the account currency', () => {
    const html = render({ kind: 'ready', funding: { mode: 'reserve', state: 'funded', reservation } })
    for (const label of ['Total', 'Reserved', 'Available', 'Shortfall', 'Funded']) expect(html).toContain(label)
    expect(html).toMatch(/150\.00/)
    expect(html).toMatch(/50\.00/)
    expect(html).not.toContain('Not reserved yet')
  })

  it('flags a shortfall and a projected reservation', () => {
    const html = render({
      kind: 'ready',
      funding: { mode: 'reserve', state: null, reservation: { ...reservation, reserved: '60.0000', available: '0.0000', shortfall: '40.0000', status: 'projected' } },
    })
    expect(html).toContain('Not funded')
    expect(html).toContain('Not reserved yet')
    expect(html).toContain('text-status-error-text')
  })

  it('shows the grace state, its last day and the amount needed (UC-B3)', () => {
    const html = render({
      kind: 'ready',
      funding: {
        mode: 'reserve',
        state: 'grace',
        graceUntil: '2027-01-08',
        unfundedFrom: '2027-01-05',
        amountNeeded: '40.0000',
        reservation: { ...reservation, reserved: '60.0000', available: '0.0000', shortfall: '40.0000' },
      },
    })
    for (const label of ['Grace', 'Grace until', 'Amount needed']) expect(html).toContain(label)
    expect(html).toMatch(/40\.00/)
    expect(html).not.toContain('Not funded')
  })

  it.each([
    [6, '6 days left'],
    [1, '1 day left'],
    [0, 'last day'],
    [-1, 'grace ended'],
  ])('shows the days of grace left: %s (iteration 3, B2)', (graceDaysLeft, text) => {
    const html = render({
      kind: 'ready',
      funding: { mode: 'reserve', state: 'grace', graceUntil: '2027-01-08', graceDaysLeft, reservation },
    })
    expect(html).toContain(` · ${text}`)
    expect(html).not.toContain('(expected)')
  })

  it('shows the expected end of grace before the first funding decision (iteration 3, D1)', () => {
    const html = render({
      kind: 'ready',
      funding: { mode: 'reserve', state: null, expectedGraceUntil: '2026-12-17', reservation: { ...reservation, shortfall: '40.0000', status: 'projected' } },
    })
    expect(html).toContain('Grace until')
    expect(html).toContain('(expected)')
    expect(html).not.toContain('left')
  })

  it('shows a lapsed account with its first unfunded day', () => {
    const html = render({
      kind: 'ready',
      funding: {
        mode: 'reserve',
        state: 'lapsed',
        graceUntil: '2027-01-05',
        unfundedFrom: '2027-01-05',
        amountNeeded: '100.0000',
        reservation: { ...reservation, reserved: '0.0000', available: '0.0000', shortfall: '100.0000', status: 'projected' },
      },
    })
    for (const label of ['Lapsed', 'Unfunded since', 'Amount needed']) expect(html).toContain(label)
    expect(html).not.toContain('Grace until')
  })

  it('shows what a lapsed account needs to reactivate and the period it would start (UC-B4)', () => {
    const html = render({
      kind: 'ready',
      funding: {
        mode: 'reserve',
        state: 'lapsed',
        graceUntil: '2027-01-05',
        unfundedFrom: '2027-01-05',
        amountNeeded: '1932.2600',
        reactivation: {
          reactivationDate: '2027-01-06',
          periodStart: '2027-01-06',
          periodEnd: '2027-02-05',
          nextBillDate: '2027-02-06',
          amountNeeded: '1932.2600',
        },
        reservation: { ...reservation, reserved: '0.0000', available: '0.0000', shortfall: '100.0000' },
      },
    })
    expect(html).toContain('To reactivate')
    expect(html).toMatch(/pay .*1,932\.26: new period/)
  })

  it('lists the unfunded windows with their label (BD6)', () => {
    const html = render({
      kind: 'ready',
      funding: {
        mode: 'reserve',
        state: 'funded',
        reservation,
        unfundedWindows: [
          { from: '2027-01-05', to: '2027-01-05', reason: 'unfunded_waived' },
          { from: '2027-03-05', to: '2027-03-09', reason: 'unfunded_charged' },
        ],
      },
    })
    expect(html).toContain('Unfunded windows')
    expect(html).toContain('Not charged: unfunded, waived')
    expect(html).toContain('Charged: unfunded days')
    expect(html).not.toContain('To reactivate')
  })

  it('explains an account with nothing to reserve yet', () => {
    const html = render({
      kind: 'ready',
      funding: { mode: 'reserve', state: 'not_started', reservation: { ...reservation, requirement: '0.0000', reserved: '0.0000' } },
    })
    expect(html).toContain('Nothing to reserve yet')
  })

  it('offers Modify Period only to a role that may change it (iteration 5, item 3)', () => {
    const state = { kind: 'ready' as const, funding: { mode: 'reserve' as const, state: 'grace' as const, graceUntil: '2027-01-22', reservation } }
    expect(render(state)).not.toContain('Modify Period')
    const html = renderToStaticMarkup(
      <ReservationPanelView state={state} currencyCode="EUR" onRetry={() => undefined} onModify={() => undefined} />,
    )
    expect(html).toContain('Modify Period')
  })

  it('shows the period end the way the organization displays it (iteration 5, item 4)', () => {
    mockPeriodEnd = (iso) => `next-day-of-${iso}`
    try {
      expect(render({ kind: 'ready', funding: { mode: 'reserve', state: 'funded', reservation } })).toContain('next-day-of-2026-05-31')
    } finally {
      mockPeriodEnd = (iso) => iso
    }
  })
})
