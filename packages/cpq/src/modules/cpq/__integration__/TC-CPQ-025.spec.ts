import { test, expect } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteCustomer,
  deleteSubscription,
  hideFloatingOverlays,
  seedActiveSubscription,
  seedCustomer,
  uniq,
} from './_helpers/cpqArcFixtures'
import {
  acceptAndConvert,
  call,
  dayFromToday,
  getOrder,
  rememberCpqSettings,
  restoreCpqSettings,
  setFutureDates,
  type Json,
} from './_helpers/cpqDatedFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './_helpers/orgSettingsLock'

/**
 * TC-CPQ-025: Amend with an effective date, from the drawer to the change history (UI)
 * Category: CPQ - UI
 * Priority: High
 * Spec: .ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md (Phase 4 and its follow-up, UC-C5)
 *
 * A live subscription (API), future processing dates allowed:
 *   1. Amend on the subscription page opens the quote; the "Modify
 *      subscription" drawer walks through the Effective date step ("When does
 *      the amendment take effect?"), takes today + 4 and the review shows
 *      "Takes effect on ..."; the quote stores the date.
 *   2. The quote is accepted and converted through the API. The order's
 *      Activate dialog shows the Effective date field prefilled with
 *      today + 4; activating keeps it.
 *   3. The subscription's Change History shows the amendment with its
 *      performer ("by ...") and "Effective <today + 4>".
 *
 * The browser runs in UTC so its "today" is the server's. The spec holds the
 * organization settings lock (`orgSettingsLock.ts`) because it turns the
 * future-dates flag on; teardown restores it and deletes subscription and
 * customer.
 */

test.use({ timezoneId: 'UTC' })

test.describe.serial('TC-CPQ-025: amend with an effective date (UI)', () => {
  let token = ''
  let saved: Json | null = null
  const tag = uniq()
  const effective = dayFromToday(4)
  let customerId = ''
  let subscriptionId = ''
  let quoteId = ''
  let orderId = ''

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberCpqSettings(request, token)
    await setFutureDates(request, token, true)
    customerId = await seedCustomer(request, token, `CPQ25-Co-${tag}`)
    subscriptionId = (await seedActiveSubscription(request, token, { customerId, name: `Amend target ${tag}` })).id
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreCpqSettings(request, token, saved)
      if (subscriptionId) await deleteSubscription(request, token, subscriptionId)
      if (customerId) await deleteCustomer(request, token, customerId)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('the drawer takes the effective date', async ({ page, request }) => {
    await login(page, 'admin')
    await page.goto(`/backend/cpq/inventory/subscriptions/${subscriptionId}`, { waitUntil: 'domcontentloaded' })
    await hideFloatingOverlays(page)
    await page.getByRole('button', { name: /^Amend$/ }).click()
    await page.waitForURL(/\/backend\/cpq\/quotes\/[0-9a-f-]+$/, { timeout: 15_000 })
    quoteId = page.url().split('/').pop()!
    await hideFloatingOverlays(page)

    await page.getByRole('button', { name: /Modify subscription/i }).click()
    const drawer = page.getByRole('dialog')
    await drawer.getByRole('button', { name: /^Next$/ }).click()
    await expect(drawer.getByText('When does the amendment take effect?')).toBeVisible()
    await expect(drawer.getByText('Effective date (optional)')).toBeVisible()
    await drawer.locator('input[type="date"]').fill(effective)
    await drawer.getByRole('button', { name: /^Next$/ }).click()
    await expect(drawer.getByText(/^Takes effect on /)).toBeVisible()
    await drawer.getByRole('button', { name: /^Submit$/ }).click()
    await drawer.getByRole('button', { name: /^Close$/ }).click()

    await expect
      .poll(async () => (await call(request, token, 'GET', `/api/cpq/quotes/${quoteId}`)).body.arcEffectiveDate)
      .toBe(effective)
  })

  test('the activation dialog prefills the effective date and activation keeps it', async ({ page, request }) => {
    orderId = await acceptAndConvert(request, token, quoteId)
    expect(await getOrder(request, token, orderId)).toMatchObject({ quoteType: 'amend', arcEffectiveDate: effective })

    await login(page, 'admin')
    await page.goto(`/backend/cpq/orders/${orderId}`, { waitUntil: 'domcontentloaded' })
    await hideFloatingOverlays(page)
    await page.getByRole('button', { name: /^Activate$/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Activate order' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByLabel(/^Effective date/)).toHaveValue(effective)
    await expect(dialog.getByText('The day the amendment takes effect. Empty: the activation day.')).toBeVisible()
    // An amend order activates no new subscription.
    await expect(dialog.getByText('Activate the subscription now')).toBeHidden()

    const activated = page.waitForResponse((res) => res.url().includes(`/api/cpq/orders/${orderId}/activate`) && res.request().method() === 'POST')
    await dialog.getByRole('button', { name: 'Activate', exact: true }).click()
    expect((await activated).status()).toBe(200)
    await expect(dialog).toBeHidden()
    expect(await getOrder(request, token, orderId)).toMatchObject({ cpqStatus: 'active', arcEffectiveDate: effective })
  })

  test('the change history shows the performer and the effective date', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/cpq/inventory/subscriptions/${subscriptionId}`, { waitUntil: 'domcontentloaded' })
    await hideFloatingOverlays(page)
    const heading = page.getByRole('heading', { name: /Change History/i })
    await expect(heading).toBeVisible({ timeout: 20_000 })
    const amended = page
      .locator('div.space-y-1')
      .filter({ has: page.getByText('Amended', { exact: true }) })
      .first()
    await expect(amended).toBeVisible()
    await expect(amended.getByTestId('cpq-change-log-performer')).toHaveText(/^by .+/)
    await expect(amended.getByTestId('cpq-change-log-performer')).toContainText('admin')
    const effectiveDay = new Date(`${effective}T00:00:00Z`)
    await expect(amended.getByTestId('cpq-change-log-effective')).toContainText('Effective')
    await expect(amended.getByTestId('cpq-change-log-effective')).toContainText(String(effectiveDay.getUTCFullYear()))
    await expect(amended.getByTestId('cpq-change-log-effective')).toContainText(String(effectiveDay.getUTCDate()))
  })
})
