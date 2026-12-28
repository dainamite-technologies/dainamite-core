import { test, expect, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  call,
  createAccount,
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
 * TC-BILL-028: Modify Period asks before it suspends an account
 * Category: BILL - UI
 * Priority: High
 * Spec: .ai/specs/2026-12-28-walix-iteration-5-feedback.md (item 3, D2)
 *
 * A prepaid account in grace that began five days ago. In the dialog a last
 * day that has already passed is chosen:
 *   1. One Ctrl+Enter opens the question and sends nothing (the question
 *      listens for the same keys on window).
 *   2. A held Ctrl+Enter does not answer the question either.
 *   3. Cancel in the question returns to the form with the typed day.
 *   4. The button of the question suspends the account.
 *
 * Dates are relative to today: "passed" is judged against the real day.
 * Serial: the funding mode is organization-wide (`orgSettingsLock.ts`).
 */

const DAY_MS = 24 * 60 * 60 * 1000
const isoDay = (offset: number) => new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10)

/** The next bill date (8 days ahead or more, on a day every month has) and the month before it. */
function period(): { start: string; next: string } {
  let offset = 8
  while (Number(isoDay(offset).slice(8)) > 28) offset += 1
  const next = isoDay(offset)
  const start = new Date(`${next}T00:00:00Z`)
  start.setUTCMonth(start.getUTCMonth() - 1)
  return { start: start.toISOString().slice(0, 10), next }
}

test.describe.serial('TC-BILL-028: Modify Period asks before it suspends', () => {
  let token = ''
  let saved: Json | null = null
  let accountId = ''
  const tag = uniq()
  const graceFrom = isoDay(-5)
  const passedDay = isoDay(-2)

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberSettings(request, token)
    await putSettings(request, token, { prepaidFundingMode: 'reserve', allowFutureProcessingDates: true, defaultInstallationGraceDays: 10 })
    const { start, next } = period()
    accountId = await createAccount(request, token, {
      name: `TC-BILL-028 ${tag}`,
      nextBillDate: next,
      billCycleDay: String(Number(next.slice(8))),
    })
    await createItem(request, token, { ...serviceItem(accountId, 100), billStartDate: start })
    const paid = await walletPayment(request, token, { accountId, amount: 100, receivedAt: start, externalReference: `TC28-${tag}` })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    const decided = await call(request, token, 'POST', '/api/billing/funding-check', { asOfDate: graceFrom, accountIds: [accountId] })
    expect(decided.status, JSON.stringify(decided.body)).toBe(200)
    const increased = await call(request, token, 'POST', `/api/billing/accounts/${accountId}/reservation/increase`, {
      amount: 60,
      reason: 'TC-BILL-028 added service',
      idempotencyKey: `tc28-${tag}`,
      onShortfall: 'grace',
      graceFrom,
    })
    expect(increased.status, JSON.stringify(increased.body)).toBe(200)
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'grace', unfundedFrom: graceFrom })
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreSettings(request, token, saved)
      if (accountId) await deleteAccount(request, token, accountId)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  const question = (page: Page) => page.getByRole('alertdialog', { name: 'Suspend the account?' })
  const graceField = (page: Page) => page.getByRole('dialog', { name: 'Modify Period' }).locator('input[type="date"]')

  test('the keyboard opens the question and cannot answer it with the same press', async ({ page, request }) => {
    test.setTimeout(60_000)
    let sent = 0
    page.on('request', (req) => {
      if (req.url().includes('/funding/modify-grace')) sent += 1
    })
    await login(page, 'admin')
    await openPage(page, `/backend/billing/accounts/${accountId}`, (p) => p.getByRole('tab', { name: 'Balance & top-ups' }))
    await page.getByRole('tab', { name: 'Balance & top-ups' }).click()
    await page.getByRole('button', { name: 'Modify Period' }).click()
    await graceField(page).fill(passedDay)

    await page.keyboard.down('Control')
    await page.keyboard.down('Enter')
    await expect(question(page)).toBeVisible()
    // The same key again without a release: the browser marks it as a repeat.
    await page.keyboard.down('Enter')
    await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
    await page.keyboard.up('Control')
    await expect(question(page)).toBeVisible()

    await question(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(question(page)).toBeHidden()
    await expect(graceField(page)).toHaveValue(passedDay)
    expect(sent).toBe(0)
    expect((await funding(request, token, accountId)).state).toBe('grace')

    await page.getByRole('button', { name: 'Save changes' }).click()
    await question(page).getByRole('button', { name: 'Suspend account' }).click()
    await expect(graceField(page)).toBeHidden()
    await expect.poll(async () => (await funding(request, token, accountId)).state).toBe('lapsed')
    expect(sent).toBe(1)
  })
})
