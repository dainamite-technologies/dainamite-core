import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  accountRow,
  call,
  createAccount,
  createItem,
  deleteAccount,
  funding,
  putSettings,
  realRun,
  rememberSettings,
  restoreSettings,
  serviceItem,
  uniq,
  walletPayment,
  type Json,
} from './prepaidFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'
import { openPage } from './uiHelpers'

/**
 * TC-BILL-021: Billing account page in reserve mode (UI)
 * Category: BILL - UI
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (UC-B2, UC-B3, BD3)
 *
 * Prepaid accounts with a 100 / month plan (in arrears from 5 Dec), set up
 * through the API; the "Balance & top-ups" tab of the account page shows the
 * Reservation panel:
 *   1. 250 in the wallet: Total 250, Reserved 100, Available 150, Shortfall 0,
 *      tag Funded, no amount needed.
 *   2. A short close (100 in the wallet, renewal grace 3 days, run as of
 *      5 Jan): tag Grace, Shortfall and Amount needed 100, grace until 7 Jan
 *      with the days left; the header tag and the Overview grace days
 *      (spec 2026-12-15 iteration 3, B1 to B3).
 *   3. A first activation put in grace by the funding check as of 3 Jan
 *      (installation grace 2 days): tag Grace, Amount needed 100.
 *   4. The account form refuses a renewal grace override of 30 with the
 *      localized "Enter whole days from 0 to 27" (not dropped silently) and
 *      stores nothing.
 *
 * The spec holds the organization settings lock (`orgSettingsLock.ts`) from
 * before it remembers the settings until after it restores them.
 */

const money = (amount: number) => new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' }).format(amount)

/** The value of a stat tile of the Reservation panel, by its label. */
function stat(panel: Locator, label: string): Locator {
  return panel.getByText(label, { exact: true }).locator('xpath=following-sibling::p[1]')
}

async function openReservation(page: Page, accountId: string): Promise<Locator> {
  const title = (p: Page) => p.getByRole('heading', { name: 'Reservation', exact: true })
  await openPage(page, `/backend/billing/accounts/${accountId}?tab=balance`, title)
  return page.locator('div.rounded-lg', { has: title(page) })
}

async function fundedAccount(request: APIRequestContext, token: string, name: string, wallet: number, extra: Json = {}): Promise<string> {
  const accountId = await createAccount(request, token, { name, nextBillDate: '2027-01-05', billCycleDay: '5', ...extra })
  await createItem(request, token, serviceItem(accountId, 100))
  const paid = await walletPayment(request, token, { accountId, amount: wallet, receivedAt: '2026-12-05', externalReference: `TC21-${uniq()}` })
  expect(paid.status, JSON.stringify(paid.body)).toBe(200)
  return accountId
}

test.describe.serial('TC-BILL-021: account page in reserve mode (UI)', () => {
  let token = ''
  let saved: Json | null = null
  const accounts: string[] = []
  const tag = uniq()

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberSettings(request, token)
    await putSettings(request, token, {
      prepaidFundingMode: 'reserve',
      prepaidCloseDocument: 'statement',
      allowFutureProcessingDates: true,
      defaultRenewalGraceDays: 0,
      defaultInstallationGraceDays: 0,
    })
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreSettings(request, token, saved)
      for (const id of accounts) await deleteAccount(request, token, id)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('a funded account shows reserved, available, shortfall and Funded', async ({ page, request }) => {
    const accountId = await fundedAccount(request, token, `TC-BILL-021 funded ${tag}`, 250)
    accounts.push(accountId)
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'funded' })

    await login(page, 'admin')
    const panel = await openReservation(page, accountId)
    await expect(stat(panel, 'Total')).toHaveText(money(250))
    await expect(stat(panel, 'Reserved')).toHaveText(money(100))
    await expect(stat(panel, 'Available')).toHaveText(money(150))
    await expect(stat(panel, 'Shortfall')).toContainText(money(0))
    await expect(stat(panel, 'Shortfall')).toContainText('Funded')
    await expect(panel.getByText('Amount needed', { exact: true })).toBeHidden()
  })

  test('a short close leaves the account in grace with the amount needed', async ({ page, request }) => {
    const accountId = await fundedAccount(request, token, `TC-BILL-021 short ${tag}`, 100, { renewalGraceDays: 3 })
    accounts.push(accountId)
    const cycles = await realRun(request, token, accountId, '2027-01-05')
    expect(cycles.map((cycle) => [cycle.bill_date, cycle.status])).toEqual([['2027-01-05', 'charged']])
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'grace', graceUntil: '2027-01-07', amountNeeded: '100.0000' })

    await login(page, 'admin')
    const panel = await openReservation(page, accountId)
    await expect(stat(panel, 'Reserved')).toHaveText(money(0))
    await expect(stat(panel, 'Shortfall')).toContainText(money(100))
    await expect(stat(panel, 'Shortfall')).toContainText('Grace')
    await expect(stat(panel, 'Amount needed')).toHaveText(money(100))
    // Counted from the latest decision (5 Jan, the first of the 3 grace days), which is after today here.
    await expect(stat(panel, 'Grace until')).toContainText('2027')
    await expect(stat(panel, 'Grace until')).toContainText('2 days left')
    // Iteration 3: the header says it too, and the Overview shows the grace days in force.
    await expect(page.getByText(/^Grace until .*2027$/)).toBeVisible()
    await page.getByRole('tab', { name: 'Overview', exact: true }).click()
    await expect(page.getByText('3 days', { exact: true })).toBeVisible()
    await expect(page.getByText('0 days (organization default)', { exact: true })).toBeVisible()
  })

  test('the funding check as of a date puts a first activation in grace', async ({ page, request }) => {
    const accountId = await createAccount(request, token, {
      name: `TC-BILL-021 install ${tag}`,
      nextBillDate: '2027-02-02',
      billCycleDay: '2',
      installationGraceDays: 2,
    })
    accounts.push(accountId)
    await createItem(request, token, { ...serviceItem(accountId, 100), billStartDate: '2027-01-02' })
    const check = await call(request, token, 'POST', '/api/billing/funding-check', { asOfDate: '2027-01-03', accountIds: [accountId] })
    expect(check.body, JSON.stringify(check.body)).toMatchObject({ checked: 1, graceStarted: 1 })

    await login(page, 'admin')
    const panel = await openReservation(page, accountId)
    await expect(stat(panel, 'Shortfall')).toContainText('Grace')
    await expect(stat(panel, 'Amount needed')).toHaveText(money(100))
  })

  test('the account form refuses a renewal grace override of 30', async ({ page, request }) => {
    const name = `TC-BILL-021 form ${tag}`
    const accountId = await fundedAccount(request, token, name, 250)
    accounts.push(accountId)

    await login(page, 'admin')
    await openPage(page, `/backend/billing/accounts/${accountId}`, (p) => p.getByRole('button', { name: 'Edit', exact: true }))
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const renewal = page.getByRole('spinbutton', { name: 'Renewal grace (days)' })
    await renewal.fill('30')
    await expect(renewal).toHaveValue('30')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByText(/Renewal grace \(days\): Enter whole days from 0 to 27/)).toBeVisible()
    // Still editing, nothing stored.
    await expect(renewal).toHaveValue('30')
    expect(await accountRow(request, token, name)).toMatchObject({ renewal_grace_days: null })
  })
})
