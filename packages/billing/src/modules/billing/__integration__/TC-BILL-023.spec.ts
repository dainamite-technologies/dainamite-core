import { test, expect } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { ensureSellerSettings } from './sellerSettings'
import {
  call,
  createAccount,
  createItem,
  deleteAccount,
  putSettings,
  realRun,
  rememberSettings,
  restoreSettings,
  serviceItem,
  transactions,
  uniq,
  walletPayment,
  type Json,
} from './prepaidFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'
import { openPage } from './uiHelpers'

/**
 * TC-BILL-023: Invoice at prepaid close on the invoice page (UI)
 * Category: BILL - UI
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (Phase 4, UC-B1, UC-B11)
 *
 * The spec's reference close, set up through the API (VAT at billing,
 * invoice at close, 59,900.00 service at 0 % + 20,000.00 installation at
 * 19 % gross, 79,900.00 in the wallet, real Bill Run as of 5 Jan):
 *   1. The posted invoice page shows the VAT summary rows 19 % and 0 % with
 *      their net, VAT and gross.
 *   2. Its Payments table lists the wallet allocation of 79,900.00 as a
 *      "Wallet" link to the wallet debit; following it opens that
 *      transaction (source ref `close-invoice-2027-01-05`).
 *
 * The spec holds the organization settings lock (`orgSettingsLock.ts`) from
 * before it remembers the settings until after it restores them. Posted
 * invoices are immutable and stay; the account is soft-deleted.
 */

const money = (amount: number) => new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' }).format(amount)

test.describe.serial('TC-BILL-023: invoice at close on the invoice page (UI)', () => {
  let token = ''
  let saved: Json | null = null
  const accounts: string[] = []
  const tag = uniq()
  let invoiceId = ''
  let debitId = ''

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberSettings(request, token)
    await ensureSellerSettings(request, token)
    await putSettings(request, token, {
      prepaidFundingMode: 'off',
      prepaidTaxPoint: 'consumption',
      prepaidCloseDocument: 'invoice',
      allowFutureProcessingDates: true,
    })

    const accountId = await createAccount(request, token, { name: `TC-BILL-023 ${tag}`, nextBillDate: '2027-01-05', billCycleDay: '5' })
    accounts.push(accountId)
    await createItem(request, token, serviceItem(accountId))
    await createItem(request, token, {
      billAccountId: accountId,
      type: 'one_time',
      billStartDate: '2026-12-05',
      description: 'Installation',
      rateJson: { amount: 20000 },
      taxRate: 19,
      priceBasis: 'gross',
    })
    const paid = await walletPayment(request, token, { accountId, amount: 79900, receivedAt: '2026-12-05', externalReference: `TC23-${tag}` })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)

    const cycles = await realRun(request, token, accountId, '2027-01-05')
    expect(cycles.map((cycle) => [cycle.bill_date, cycle.status])).toEqual([['2027-01-05', 'invoiced']])
    const list = await call(request, token, 'GET', `/api/billing/invoices?billAccountId=${accountId}&pageSize=5`)
    const invoices = (list.body.items ?? []) as Json[]
    expect(invoices).toHaveLength(1)
    expect(invoices[0]).toMatchObject({ status: 'paid', total_gross: '79900.0000' })
    invoiceId = invoices[0].id as string
    const debit = (await transactions(request, token, accountId)).find((txn) => txn.type === 'invoice')
    expect(debit, 'wallet debit of the close').toBeTruthy()
    debitId = debit!.id
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreSettings(request, token, saved)
      for (const id of accounts) await deleteAccount(request, token, id)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('VAT summary by rate and the wallet allocation linked to its transaction', async ({ page }) => {
    await login(page, 'admin')
    await openPage(page, `/backend/billing/invoices/${invoiceId}`, (p) => p.getByRole('heading', { name: 'VAT summary' }))

    const summary = page.locator('div', { has: page.getByRole('heading', { name: 'VAT summary' }) }).last().getByRole('row')
    await expect(summary).toHaveCount(3)
    await expect(summary.nth(1).getByRole('cell')).toHaveText(['19 %', '-', money(16806.72), money(3193.28), money(20000)])
    await expect(summary.nth(2).getByRole('cell')).toHaveText(['0 %', '-', money(59900), money(0), money(59900)])

    const payments = page.locator('div', { has: page.getByRole('heading', { name: 'Payments', exact: true }) }).last()
    const wallet = payments.getByRole('link', { name: 'Wallet', exact: true })
    await expect(wallet).toHaveAttribute('href', `/backend/billing/transactions/${debitId}`)
    await expect(payments.getByRole('row').filter({ has: page.getByRole('link', { name: 'Wallet', exact: true }) })).toContainText(money(79900))

    await wallet.click()
    await page.waitForURL(new RegExp(`/backend/billing/transactions/${debitId}$`))
    await expect(page.getByText('close-invoice-2027-01-05', { exact: true })).toBeVisible()
    await expect(page.getByText(debitId, { exact: true })).toBeVisible()
  })
})
