/**
 * @jest-environment node
 *
 * Owner rule (PR #153): billing screens show the customer's name, never its
 * id. `CustomerLabel` (accounts list, account overview) shows a placeholder
 * while the batched names lookup runs and "Unknown customer" when the
 * customer cannot be read. The account overview also shows the credit limit
 * as money in the account currency, not the raw `0.0000` column value.
 */
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string | number>) =>
    (fallback ?? _key).replace(/\{(\w+)\}/g, (_m: string, name: string) => String(params?.[name] ?? `{${name}}`)),
  useLocale: () => 'en',
}))
jest.mock('next/link', () => ({
  __esModule: true,
  default: (p: { children: React.ReactNode; href: string }) => <a href={p.href}>{p.children}</a>,
}))
jest.mock('@open-mercato/ui/primitives/tag', () => ({
  Tag: (p: { children: React.ReactNode }) => <span>{p.children}</span>,
}))
jest.mock('../customerNames', () => ({
  fetchCustomerNames: () => new Promise(() => {}),
}))

import { CustomerLabel } from '../CustomerLabel'
import { AccountView } from '../account/AccountView'
import type { AccountRow } from '../account/accountRow'

const CUSTOMER_ID = '36662109-6aaf-470d-b616-0a9673c8aaae'

describe('CustomerLabel', () => {
  it('shows the resolved name and links to the customer record', () => {
    const html = renderToStaticMarkup(
      <CustomerLabel customerId={CUSTOMER_ID} customerKind="company" name="Acme Sp. z o.o." linkToCustomer />,
    )
    expect(html).toContain('Acme Sp. z o.o.')
    expect(html).toContain(`href="/backend/customers/companies-v2/${CUSTOMER_ID}"`)
  })

  it('shows a placeholder while the lookup runs, never the id', () => {
    const html = renderToStaticMarkup(<CustomerLabel customerId={CUSTOMER_ID} customerKind="company" pending />)
    expect(html).toContain('aria-busy="true"')
    expect(html).not.toContain(CUSTOMER_ID)
  })

  it('reads "Unknown customer" when the customer cannot be found, with no link and no id', () => {
    const html = renderToStaticMarkup(
      <CustomerLabel customerId={CUSTOMER_ID} customerKind="person" name={null} linkToCustomer />,
    )
    expect(html).toContain('Unknown customer')
    expect(html).not.toContain(CUSTOMER_ID)
    expect(html).not.toContain('href=')
  })
})

describe('AccountView', () => {
  const row = {
    id: 'acc-1',
    customer_id: CUSTOMER_ID,
    customer_kind: 'company',
    name: 'Acme billing',
    currency_code: 'USD',
    bill_cycle: 'monthly',
    bill_cycle_interval: 1,
    bill_cycle_day: '1',
    invoice_email: 'billing@example.com',
    invoice_language: 'en',
    tax_id: null,
    invoice_address: null,
    next_bill_date: '2026-12-01',
    last_bill_date: null,
    billing_mode: 'postpaid',
    credit_limit: '0.0000',
    payment_terms_days: null,
    auto_send_invoice: false,
  } as unknown as AccountRow

  it('shows the credit limit as money in the account currency', () => {
    const html = renderToStaticMarkup(<AccountView row={row} />)
    expect(html).toContain('$0.00')
    expect(html).not.toContain('0.0000')
  })

  it('never shows the customer id while the name loads', () => {
    const html = renderToStaticMarkup(<AccountView row={row} />)
    expect(html).not.toContain(CUSTOMER_ID)
  })

  it('shows the grace days in force and which ones are the organization default (iteration 3, B1)', () => {
    const grace = { installation_days: 2, installation_source: 'organization', renewal_days: 1, renewal_source: 'account' } as const
    const html = renderToStaticMarkup(<AccountView row={row} grace={grace} />)
    expect(html).toContain('Installation grace')
    expect(html).toContain('2 days (organization default)')
    expect(html).toMatch(/Renewal grace.*>1 day</)
  })

  it('has no grace fields outside funded prepaid', () => {
    expect(renderToStaticMarkup(<AccountView row={row} />)).not.toContain('grace')
  })

  it('does not show the record id (spec 2026-12-15 B2: the header "Copy ID" action copies it)', () => {
    const accountId = '7b0c2f1e-4d5a-4c6b-9e8f-0a1b2c3d4e5f'
    const html = renderToStaticMarkup(<AccountView row={{ ...row, id: accountId } as AccountRow} />)
    expect(html).not.toContain(accountId)
    expect(html).not.toContain('>ID<')
  })
})
