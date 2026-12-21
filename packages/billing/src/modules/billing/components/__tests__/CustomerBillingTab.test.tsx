/**
 * @jest-environment node
 *
 * Customer "Billing" tab (spec 2026-12-15 iteration 3, B4): summary cards with
 * one line per currency, and only the sub-tabs the role may read.
 */
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const access: Record<string, string> = {}
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string>) =>
    (fallback ?? _key).replace(/\{(\w+)\}/g, (_m: string, name: string) => params?.[name] ?? `{${name}}`),
  useLocale: () => 'en',
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: () => new Promise(() => {}) }))
jest.mock('@open-mercato/ui/primitives/tabs', () => ({
  Tabs: (p: { children: React.ReactNode }) => <div>{p.children}</div>,
  TabsList: (p: { children: React.ReactNode }) => <div>{p.children}</div>,
  TabsTrigger: (p: { children: React.ReactNode; value: string }) => <button data-tab={p.value}>{p.children}</button>,
}))
jest.mock('../useFeatureAccess', () => ({ useFeatureAccess: (feature: string) => access[feature] ?? 'denied' }))
jest.mock('../customer/CustomerAccountsTable', () => ({ CustomerAccountsTable: () => <i data-table="accounts" /> }))
jest.mock('../InvoicesTable', () => ({ InvoicesTable: () => <i data-table="invoices" /> }))
jest.mock('../PaymentsTable', () => ({ PaymentsTable: () => <i data-table="payments" /> }))

import { CustomerSummaryCards } from '../customer/CustomerSummaryCards'
import CustomerBillingWidget from '../../widgets/injection/customer-billing-accounts/widget.client'
import type { CustomerBillingSummary } from '../../lib/customerSummary'

const summary = (overrides: Partial<CustomerBillingSummary> = {}): CustomerBillingSummary => ({
  accounts: { total: 3, active: 2, needs_attention: 1 },
  attention: [],
  totals: [
    { currency_code: 'EUR', prepaid_balance: null, balance_due: '10.0000', overdue_amount: '0.0000' },
    { currency_code: 'USD', prepaid_balance: '25.5000', balance_due: '100.0000', overdue_amount: '40.0000' },
  ],
  invoice_count: 1,
  payment_count: 1,
  ...overrides,
})

describe('CustomerSummaryCards', () => {
  it('shows one line per currency and the overdue part in red', () => {
    const html = renderToStaticMarkup(<CustomerSummaryCards summary={summary()} />)
    for (const text of ['Active accounts', '$25.50', '€10.00', '$100.00', '$40.00 overdue', 'Needs attention']) expect(html).toContain(text)
    expect(html).not.toContain('€0.00 overdue')
    expect(html).toContain('text-status-error-text')
  })

  it('says what each account that needs attention is missing (Walix iteration 4)', () => {
    const attention: CustomerBillingSummary['attention'] = [
      { account_id: 'a-1', name: 'Esteban', currency_code: 'USD', funding_state: 'lapsed', grace_until: '2026-12-02', shortfall: null, suspended_items: 2, overdue_amount: null },
      { account_id: 'a-2', name: 'Maria', currency_code: 'USD', funding_state: 'grace', grace_until: '2026-12-29', shortfall: '10.0000', suspended_items: 0, overdue_amount: null },
      { account_id: 'a-3', name: 'Office', currency_code: 'USD', funding_state: null, grace_until: null, shortfall: '5.0000', suspended_items: 0, overdue_amount: '7.0000' },
      { account_id: 'a-4', name: 'Hidden', currency_code: 'USD', funding_state: 'grace', grace_until: '2026-12-30', shortfall: null, suspended_items: 0, overdue_amount: null },
    ]
    const html = renderToStaticMarkup(
      <CustomerSummaryCards summary={summary({ accounts: { total: 4, active: 4, needs_attention: 4 }, attention })} />,
    )
    expect(html).toContain('href="/backend/billing/accounts/a-1"')
    expect(html).toContain('Lapsed since')
    expect(html).toContain('Suspended lines: 2')
    expect(html).toContain('Grace until')
    // A grace account's shortfall is the grace itself: no second tag.
    expect(html).not.toContain('Short $10.00')
    expect(html).toContain('Short $5.00')
    expect(html).toContain('$7.00 overdue')
    expect(html).not.toContain('Hidden')
    expect(html).toContain('+1 more')
  })

  it('hides the prepaid balance without a prepaid account', () => {
    const html = renderToStaticMarkup(<CustomerSummaryCards summary={summary({ totals: [summary().totals[0]] })} />)
    expect(html).not.toContain('Prepaid balance')
    expect(html).toContain('Balance due')
  })

  it('renders nothing without a summary or without accounts', () => {
    expect(renderToStaticMarkup(<CustomerSummaryCards summary={null} />)).toBe('')
    expect(
      renderToStaticMarkup(<CustomerSummaryCards summary={summary({ accounts: { total: 0, active: 0, needs_attention: 0 }, totals: [] })} />),
    ).toBe('')
  })
})

describe('customer Billing tab', () => {
  const Widget = CustomerBillingWidget as unknown as React.ComponentType<{ context: unknown }>
  const render = (context: unknown) => renderToStaticMarkup(<Widget context={context} />)
  const company = { resourceKind: 'customers.company', resourceId: 'c-1' }

  it('opens on the accounts and mounts the other tables only when opened', () => {
    access['billing.invoice.view'] = 'granted'
    access['billing.payment.view'] = 'granted'
    const html = render(company)
    for (const tab of ['accounts', 'invoices', 'payments']) expect(html).toContain(`data-tab="${tab}"`)
    expect(html).toContain('data-table="accounts"')
    expect(html).not.toContain('data-table="invoices"')
    expect(html).not.toContain('data-table="payments"')
  })

  it('has no sub-tab for a feature the role lacks', () => {
    access['billing.invoice.view'] = 'granted'
    access['billing.payment.view'] = 'denied'
    const html = render(company)
    expect(html).toContain('data-tab="invoices"')
    expect(html).not.toContain('data-tab="payments"')
  })

  it('explains a record that is not a customer', () => {
    expect(render({ resourceKind: 'sales.order', resourceId: 'o-1' })).toContain('No customer context available.')
  })
})
