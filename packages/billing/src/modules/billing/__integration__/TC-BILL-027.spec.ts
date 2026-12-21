import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  call,
  createItem,
  deleteAccount,
  funding,
  putSettings,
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
 * TC-BILL-027: Installation grace on a short reservation increase, and why an
 * account needs attention (Walix iteration 4)
 * Category: BILL - API + UI
 * Priority: High
 * Spec: .ai/specs/2026-12-21-walix-iteration-4-feedback.md (B1, B3, B4)
 *
 * A company with a prepaid account (100 / month in arrears from 5 Dec, first
 * close 5 Jan), 100 paid and decided `funded` by the 6 Dec funding check,
 * installation grace 2 days (organization default):
 *   1. Without `onShortfall` a short increase is still 409.
 *   2. `onShortfall: 'grace'`, `graceFrom` 20 Dec: accepted, shortfall 60,
 *      grace until 22 Dec from 20 Dec; the customer summary lists the account
 *      with that grace and shortfall.
 *   3. Releasing it ends the grace: funded again, nothing in `attention`.
 *   4. A short increase paid within the grace is restored (rule 14).
 *   5. One left unpaid lapses at the funding check after the grace (rule 15);
 *      the summary lists it as lapsed.
 *   6. UI: the company's Billing tab says why in the Needs attention card,
 *      with a link to the account; the account's customer link opens the
 *      companies-v2 page.
 *
 * Serial: the funding mode is organization-wide; teardown restores it, under
 * the organization settings lock (`orgSettingsLock.ts`).
 */

test.describe.serial('TC-BILL-027: grace on a short increase, attention reasons', () => {
  let token = ''
  let saved: Json | null = null
  let companyId = ''
  let accountId = ''
  const accounts: string[] = []
  const tag = uniq()
  const name = `TC-BILL-027 ${tag}`

  const increase = (request: APIRequestContext, amount: number, key: string, extra: Json = {}) =>
    call(request, token, 'POST', `/api/billing/accounts/${accountId}/reservation/increase`, {
      amount,
      reason: 'TC-BILL-027 added service',
      idempotencyKey: `${key}-${tag}`,
      ...extra,
    })
  const release = (request: APIRequestContext, key: string) =>
    call(request, token, 'POST', `/api/billing/accounts/${accountId}/reservation/release-increase`, { idempotencyKey: `${key}-${tag}` })
  const summary = async (request: APIRequestContext) => {
    const res = await call(request, token, 'GET', `/api/billing/customers/${companyId}/summary?customerKind=company`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    return res.body
  }
  const check = (request: APIRequestContext, asOfDate: string) =>
    call(request, token, 'POST', '/api/billing/funding-check', { asOfDate, accountIds: [accountId] })

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberSettings(request, token)
    await putSettings(request, token, {
      prepaidFundingMode: 'reserve',
      allowFutureProcessingDates: true,
      defaultInstallationGraceDays: 2,
    })
    companyId = await createCompanyFixture(request, token, `TC-BILL-027 Company ${tag}`)
    const created = await call(request, token, 'POST', '/api/billing/accounts', {
      customerId: companyId,
      customerKind: 'company',
      name,
      currencyCode: 'EUR',
      billCycle: 'monthly',
      billCycleDay: '5',
      invoiceEmail: `inv-${uniq()}@example.com`,
      invoiceLanguage: 'en',
      nextBillDate: '2027-01-05',
      billingMode: 'prepaid',
      invoiceAddress: { line1: 'ul. Testowa 1', city: 'Warszawa', postal_code: '00-001', country: 'PL' },
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    accountId = created.body.id as string
    accounts.push(accountId)
    await createItem(request, token, serviceItem(accountId, 100))
    const paid = await walletPayment(request, token, { accountId, amount: 100, receivedAt: '2026-12-05', externalReference: `TC27-${tag}` })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    const decided = await check(request, '2026-12-06')
    expect(decided.status, JSON.stringify(decided.body)).toBe(200)
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'funded', lastDecisionDate: '2026-12-05' })
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreSettings(request, token, saved)
      for (const id of accounts) await deleteAccount(request, token, id)
      if (companyId) await apiRequest(request, 'DELETE', '/api/customers/companies', { token, data: { id: companyId } }).catch(() => undefined)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('without onShortfall a short increase is still refused', async ({ request }) => {
    const refused = await increase(request, 60, 'refuse')
    expect(refused.status, JSON.stringify(refused.body)).toBe(409)
    expect(refused.body).toMatchObject({ code: 'billing.reservation.insufficient_funds', shortfall: '60.0000' })
    expect(await summary(request)).toMatchObject({ accounts: { needs_attention: 0 }, attention: [] })
  })

  test('onShortfall grace accepts it and starts installation grace from graceFrom', async ({ request }) => {
    const bad = await increase(request, 60, 'bad', { onShortfall: 'maybe' })
    expect(bad.status, JSON.stringify(bad.body)).toBe(400)

    const accepted = await increase(request, 60, 'k1', { onShortfall: 'grace', graceFrom: '2026-12-20' })
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200)
    expect(accepted.body).toMatchObject({
      requirement: '160.0000',
      reserved: '100.0000',
      shortfall: '60.0000',
      funding: { state: 'grace', graceUntil: '2026-12-22', graceStarted: true },
    })
    const replay = await increase(request, 60, 'k1', { onShortfall: 'grace', graceFrom: '2026-12-20' })
    expect(replay.body).toMatchObject({ replayed: true, funding: { state: 'grace', graceStarted: false } })

    expect(await funding(request, token, accountId)).toMatchObject({
      state: 'grace',
      graceUntil: '2026-12-22',
      unfundedFrom: '2026-12-20',
      amountNeeded: '60.0000',
    })
    expect(await summary(request)).toMatchObject({
      accounts: { needs_attention: 1 },
      attention: [{ account_id: accountId, name, funding_state: 'grace', grace_until: '2026-12-22', shortfall: '60.0000', suspended_items: 0, overdue_amount: null }],
    })
  })

  test('releasing the increase ends the grace it started', async ({ request }) => {
    const released = await release(request, 'k1')
    expect(released.status, JSON.stringify(released.body)).toBe(200)
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'funded', graceUntil: null, amountNeeded: '0.0000' })
    expect(await summary(request)).toMatchObject({ accounts: { needs_attention: 0 }, attention: [] })
  })

  test('a payment within the grace restores the account', async ({ request }) => {
    const accepted = await increase(request, 60, 'k2', { onShortfall: 'grace', graceFrom: '2026-12-20' })
    expect(accepted.body).toMatchObject({ funding: { state: 'grace', graceStarted: true } })
    const paid = await walletPayment(request, token, { accountId, amount: 60, receivedAt: '2026-12-21', externalReference: `TC27-pay-${tag}` })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'funded', graceUntil: null })
  })

  test('an unpaid one lapses at the funding check after the grace', async ({ request }) => {
    const accepted = await increase(request, 40, 'k3', { onShortfall: 'grace', graceFrom: '2026-12-21' })
    expect(accepted.body).toMatchObject({ shortfall: '40.0000', funding: { state: 'grace', graceUntil: '2026-12-23', graceStarted: true } })
    const onLastDay = await check(request, '2026-12-23')
    expect(onLastDay.status, JSON.stringify(onLastDay.body)).toBe(200)
    expect((await funding(request, token, accountId)).state).toBe('grace')
    const after = await check(request, '2026-12-24')
    expect(after.body).toMatchObject({ lapsed: 1 })
    expect(await summary(request)).toMatchObject({
      accounts: { needs_attention: 1 },
      attention: [{ account_id: accountId, funding_state: 'lapsed', grace_until: '2026-12-23' }],
    })
  })

  test('the Billing tab says why, and the account links to the companies-v2 page', async ({ page }) => {
    await login(page, 'admin')
    await openPage(page, `/backend/customers/companies-v2/${companyId}`, (p) => p.getByRole('tab', { name: 'Billing', exact: true }))
    await page.getByRole('tab', { name: 'Billing', exact: true }).click()
    const list = page.getByRole('list', { name: 'Accounts that need attention' })
    await expect(list).toBeVisible({ timeout: 20_000 })
    await expect(list.getByRole('link', { name })).toHaveAttribute('href', `/backend/billing/accounts/${accountId}`)
    await expect(list).toContainText('Lapsed since')
    await page.screenshot({ path: test.info().outputPath('needs-attention.png') })

    await openPage(page, `/backend/billing/accounts/${accountId}`, (p) => p.getByRole('link', { name: `TC-BILL-027 Company ${tag}` }))
    await expect(page.getByRole('link', { name: `TC-BILL-027 Company ${tag}` })).toHaveAttribute(
      'href',
      `/backend/customers/companies-v2/${companyId}`,
    )
  })
})
