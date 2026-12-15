import { test, expect, type APIRequestContext, type Locator } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { call, createItem, deleteAccount, realRun, uniq, walletPayment, type Json } from './prepaidFixtures'
import { ensureSellerSettings } from './sellerSettings'
import { openPage } from './uiHelpers'

/**
 * TC-BILL-026: Customer "Billing" tab: cards, invoices and payments (API + UI)
 * Category: BILL - API, UI
 * Priority: High
 * Spec: .ai/specs/2026-12-15-walix-iteration-3-feedback.md (B4, B3 refresh)
 *
 * A company with two billing accounts (postpaid with one posted invoice of 100
 * EUR, prepaid with 50 EUR in the wallet) and another company with its own
 * posted invoice:
 *   1. The customer summary and the `customerId` filters of the invoice and
 *      payment lists cover both accounts and nothing of the other company;
 *      the counts equal the list totals; `customerKind` alone answers 400.
 *      The document count includes the receipt of the prepaid top-up.
 *   2. The company page shows the cards and the three sub-tabs with those
 *      records, with the account name on each invoice.
 *   3. A balance adjustment on the prepaid account page updates the summary
 *      cards above the tabs without a page reload.
 *   4. A role that may read billing accounts only sees the cards and the
 *      accounts sub-tab: no Invoices / Payments, no refused billing request.
 *
 * Self-contained: own companies, accounts, role and user, deleted after.
 */

type Customer = { id: string; postpaid: string; postpaidName: string }

const money = (amount: number) => new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' }).format(amount)

function stat(card: Locator, label: string): Locator {
  return card.getByText(label, { exact: true }).locator('xpath=following-sibling::p[1]')
}

test.describe.serial('TC-BILL-026: customer Billing tab', () => {
  let token = ''
  const tag = uniq()
  const accounts: string[] = []
  const companies: string[] = []
  let customer: Customer
  let other: Customer
  let prepaid = ''

  async function account(request: APIRequestContext, customerId: string, name: string, billingMode: 'postpaid' | 'prepaid') {
    const res = await call(request, token, 'POST', '/api/billing/accounts', {
      customerId,
      customerKind: 'company',
      name,
      currencyCode: 'EUR',
      billCycle: 'monthly',
      billCycleDay: '1',
      invoiceEmail: `inv-${uniq()}@example.com`,
      invoiceLanguage: 'en',
      nextBillDate: '2026-12-01',
      billingMode,
      invoiceAddress: { line1: 'ul. Testowa 1', city: 'Warszawa', postal_code: '00-001', country: 'PL' },
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    accounts.push(res.body.id as string)
    return res.body.id as string
  }

  /** A company with a postpaid account and one posted invoice of `amount` EUR. */
  async function invoicedCustomer(request: APIRequestContext, label: string, amount: number): Promise<Customer> {
    const id = await createCompanyFixture(request, token, `TC-BILL-026 ${label} ${tag}`)
    companies.push(id)
    const postpaidName = `TC-BILL-026 ${label} postpaid ${tag}`
    const postpaid = await account(request, id, postpaidName, 'postpaid')
    await createItem(request, token, {
      billAccountId: postpaid,
      type: 'recurring',
      billStartDate: '2026-12-01',
      description: 'Plan',
      rateJson: { unit_price: amount },
      taxRate: 0,
    })
    await realRun(request, token, postpaid, '2026-12-01')
    const drafts = await call(request, token, 'GET', `/api/billing/invoices?billAccountId=${postpaid}&testRun=false`)
    const rows = drafts.body.items as Json[]
    expect(rows).toHaveLength(1)
    const posted = await call(request, token, 'POST', '/api/billing/invoices/post', { invoiceId: rows[0].id as string })
    expect(posted.status, JSON.stringify(posted.body)).toBe(200)
    return { id, postpaid, postpaidName }
  }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
    await ensureSellerSettings(request, token)
    customer = await invoicedCustomer(request, 'Acme', 100)
    other = await invoicedCustomer(request, 'Other', 777)
    prepaid = await account(request, customer.id, `TC-BILL-026 Acme prepaid ${tag}`, 'prepaid')
    const paid = await walletPayment(request, token, {
      accountId: prepaid,
      amount: 50,
      receivedAt: '2026-12-01',
      externalReference: `TC26-${tag}`,
    })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
  })

  test.afterAll(async ({ request }) => {
    for (const id of accounts) await deleteAccount(request, token, id)
    for (const id of companies) {
      await apiRequest(request, 'DELETE', '/api/customers/companies', { token, data: { id } }).catch(() => undefined)
    }
  })

  test('the summary and the customer filters cover the customer and nothing else', async ({ request }) => {
    const query = `customerId=${customer.id}&customerKind=company`
    const invoices = await call(request, token, 'GET', `/api/billing/invoices?${query}&testRun=false`)
    // The posted invoice and the receipt of the prepaid top-up.
    const documents = (invoices.body.items as Json[]).map((row) => `${row.document_type}:${row.bill_account_id}`)
    expect(documents.sort()).toEqual([`invoice:${customer.postpaid}`, `receipt:${prepaid}`])
    const payments = await call(request, token, 'GET', `/api/billing/payments?${query}`)
    expect((payments.body.items as Json[]).map((row) => row.bill_account_id)).toEqual([prepaid])

    const summary = await call(request, token, 'GET', `/api/billing/customers/${customer.id}/summary?customerKind=company`)
    expect(summary.status).toBe(200)
    expect(summary.body).toMatchObject({
      accounts: { total: 2, active: 2 },
      totals: [{ currency_code: 'EUR', prepaid_balance: '50.0000', balance_due: '100.0000' }],
      invoice_count: invoices.body.total,
      payment_count: payments.body.total,
    })

    const asPerson = await call(request, token, 'GET', `/api/billing/customers/${customer.id}/summary?customerKind=person`)
    expect(asPerson.body).toMatchObject({ accounts: { total: 0 }, totals: [], invoice_count: 0, payment_count: 0 })
    expect((await call(request, token, 'GET', '/api/billing/invoices?customerKind=company')).status).toBe(400)
    expect((await call(request, token, 'GET', '/api/billing/payments?customerKind=company')).status).toBe(400)
  })

  test('the company page shows the cards and the records of both accounts', async ({ page }) => {
    await login(page, 'admin')
    await openPage(page, `/backend/customers/companies-v2/${customer.id}`, (p) => p.getByRole('tab', { name: 'Billing', exact: true }))
    await page.getByRole('tab', { name: 'Billing', exact: true }).click()
    const panel = page.getByTestId('billing-customer-accounts')
    await expect(stat(panel, 'Active accounts')).toHaveText('2', { timeout: 20_000 })
    await expect(stat(panel, 'Prepaid balance')).toHaveText(money(50))
    await expect(stat(panel, 'Balance due')).toContainText(money(100))
    await page.screenshot({ path: test.info().outputPath('billing-tab.png') })

    await panel.getByRole('tab', { name: /^Invoices/ }).click()
    await expect(panel.getByRole('cell', { name: customer.postpaidName })).toBeVisible({ timeout: 20_000 })
    await expect(panel.getByText(other.postpaidName)).toHaveCount(0)

    await panel.getByRole('tab', { name: /^Payments/ }).click()
    await expect(panel.getByRole('cell', { name: `TC-BILL-026 Acme prepaid ${tag}` })).toBeVisible({ timeout: 20_000 })
  })

  test('a balance adjustment refreshes the account summary in place', async ({ page }) => {
    await login(page, 'admin')
    await openPage(page, `/backend/billing/accounts/${prepaid}?tab=balance`, (p) => p.getByRole('button', { name: 'Adjust', exact: true }))
    const cards = page.locator('div.rounded-lg', { has: page.getByText('Next bill', { exact: true }) }).first()
    await expect(stat(cards, 'Balance')).toContainText(money(50))
    await page.getByRole('button', { name: 'Adjust', exact: true }).click()
    await page.getByPlaceholder('Amount (+credit / −debit)').fill('25')
    await page.getByPlaceholder('Reason').fill('TC-BILL-026 goodwill')
    await page.getByRole('button', { name: 'Apply adjustment' }).click()
    await expect(stat(cards, 'Balance')).toContainText(money(75), { timeout: 20_000 })
  })

  test('a role without invoice and payment access sees the accounts only', async ({ page, request }) => {
    const { organizationId, tenantId } = getTokenContext(token)
    const email = `tc-bill-026-${tag}@example.com`
    const password = `Tc26!${uniq()}Aa`
    const roleName = `tc-bill-026-${tag}`
    let roleId: string | null = null
    let userId: string | null = null
    try {
      roleId = await createRoleFixture(request, token, { name: roleName })
      await setRoleAclFeatures(request, token, {
        roleId,
        features: ['customers.*', 'billing.account.view'],
        organizations: null,
      })
      userId = await createUserFixture(request, token, { email, password, organizationId, roles: [roleName] })

      const signIn = await page.request.post('/api/auth/login', { form: { email, password } })
      expect(signIn.ok(), `sign-in returned ${signIn.status()}`).toBeTruthy()
      const url = process.env.BASE_URL || 'http://localhost:3000'
      await page.context().addCookies([
        { name: 'om_selected_tenant', value: tenantId, url },
        { name: 'om_selected_org', value: organizationId, url },
      ])
      const billingCalls: string[] = []
      page.on('response', (res) => {
        const { pathname } = new URL(res.url())
        if (pathname.startsWith('/api/billing/')) billingCalls.push(`${res.status()} ${pathname}`)
      })

      await openPage(page, `/backend/customers/companies-v2/${customer.id}`, (p) => p.getByRole('tab', { name: 'Billing', exact: true }))
      await page.getByRole('tab', { name: 'Billing', exact: true }).click()
      const panel = page.getByTestId('billing-customer-accounts')
      await expect(stat(panel, 'Active accounts')).toHaveText('2', { timeout: 20_000 })
      await expect(panel.getByText(customer.postpaidName)).toBeVisible({ timeout: 20_000 })
      await expect(panel.getByRole('tab')).toHaveCount(1)
      await page.screenshot({ path: test.info().outputPath('restricted-role.png') })
      expect(billingCalls).toContain(`200 /api/billing/customers/${customer.id}/summary`)
      expect(billingCalls.filter((line) => !line.startsWith('200 '))).toEqual([])
      expect(billingCalls.filter((line) => /\/(invoices|payments)$/.test(line))).toEqual([])
    } finally {
      await deleteUserIfExists(request, token, userId)
      await deleteRoleIfExists(request, token, roleId)
    }
  })
})
