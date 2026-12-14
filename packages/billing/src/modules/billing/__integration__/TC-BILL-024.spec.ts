import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { call, deleteAccount, uniq } from './prepaidFixtures'

/**
 * TC-BILL-024: Billing accounts tab on the customer page (UI)
 * Category: BILL - UI
 * Priority: Medium
 * Spec: .ai/specs/2026-12-14-walix-initial-build-feedback.md (B4)
 *
 *   1. A company with one billing account shows a "Billing accounts" tab on
 *      its page (companies-v2), listing that account.
 *   2. Clicking the account row opens the account page.
 *
 * Self-contained: own company and account, deleted after.
 */

test.describe('TC-BILL-024: billing accounts tab on the customer page', () => {
  let token = ''
  const accounts: string[] = []
  const cleanup: Array<() => Promise<unknown>> = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
  })

  test.afterAll(async ({ request }) => {
    for (const id of accounts) await deleteAccount(request, token, id).catch(() => undefined)
    for (const run of cleanup.reverse()) await run().catch(() => undefined)
  })

  test('lists the customer accounts and opens one', async ({ page, request }) => {
    const tag = uniq()
    const companyId = await createCompanyFixture(request, token, `TC-BILL-024 Co ${tag}`)
    cleanup.push(() => apiRequest(request, 'DELETE', '/api/customers/companies', { token, data: { id: companyId } }))
    const accountName = `TC-BILL-024 account ${tag}`
    const res = await call(request, token, 'POST', '/api/billing/accounts', {
      customerId: companyId,
      name: accountName,
      currencyCode: 'EUR',
      billCycle: 'monthly',
      billCycleDay: '5',
      invoiceEmail: `inv-${tag}@example.com`,
      invoiceLanguage: 'en',
      nextBillDate: '2027-01-05',
      billingMode: 'prepaid',
      invoiceAddress: { line1: 'ul. Testowa 1', city: 'Warszawa', postal_code: '00-001', country: 'PL' },
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const accountId = res.body.id as string
    accounts.push(accountId)

    await login(page, 'admin')
    await page.goto(`/backend/customers/companies-v2/${companyId}`, { waitUntil: 'domcontentloaded' })
    const tab = page.getByRole('tab', { name: 'Billing accounts' })
    await expect(tab).toBeVisible({ timeout: 15_000 })
    await tab.click()
    const list = page.getByTestId('billing-customer-accounts')
    const row = list.getByText(accountName)
    await expect(row).toBeVisible({ timeout: 15_000 })
    await row.click()
    await expect(page).toHaveURL(new RegExp(`/backend/billing/accounts/${accountId}`))
  })
})
