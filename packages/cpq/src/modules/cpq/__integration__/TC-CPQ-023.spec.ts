import { test, expect, type Locator, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCustomer, hideFloatingOverlays, seedCustomer, uniq } from './_helpers/cpqArcFixtures'
import {
  call,
  createCatalog,
  dayFromToday,
  getOrder,
  newSaleOrder,
  rememberCpqSettings,
  restoreCpqSettings,
  setFutureDates,
  subscriptionsOf,
  type Catalog,
  type Json,
} from './_helpers/cpqDatedFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './_helpers/orgSettingsLock'

/**
 * TC-CPQ-023: Order activation dialog, dates and device details (UI)
 * Category: CPQ - UI
 * Priority: High
 * Spec: .ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md (Phase 2 and 3, UC-C1, UC-C2)
 *
 * Catalog (Internet + an assetizable ONT with a required, unique, searchable
 * fulfillment-time "Serial number") and accepted new-sale orders are set up
 * through the API; the order page's Activate dialog is driven in the browser:
 *   1. The activation date defaults to today. Yesterday (before the order
 *      date) shows the inline error and disables Activate. Today + 3 without
 *      `allowFutureProcessingDates` is refused with the readable "cannot be
 *      after today" text; the order stays a draft.
 *   2. An order with the ONT shows the Serial number field; Activate stays
 *      disabled until it is filled; activating stores the trimmed serial on
 *      the new device.
 *   3. A second order with the same serial (other case, trailing space) is
 *      refused with a message naming the device that holds it; that order
 *      stays a draft and creates no subscription.
 *
 * The browser runs in UTC so its "today" is the server's. The spec holds the
 * organization settings lock (`orgSettingsLock.ts`) because it needs the
 * future-dates flag off; teardown restores it and deletes catalog and
 * customers.
 */

test.use({ timezoneId: 'UTC' })

async function openActivateDialog(page: Page, orderId: string): Promise<Locator> {
  await page.goto(`/backend/cpq/orders/${orderId}`, { waitUntil: 'domcontentloaded' })
  await hideFloatingOverlays(page)
  const activate = page.getByRole('button', { name: /^Activate$/ })
  await expect(activate).toBeVisible({ timeout: 20_000 })
  await activate.click()
  const dialog = page.getByRole('dialog', { name: 'Activate order' })
  await expect(dialog).toBeVisible()
  return dialog
}

test.describe.serial('TC-CPQ-023: order activation dialog (UI)', () => {
  let token = ''
  let saved: Json | null = null
  let catalog: Catalog
  const tag = uniq()
  const serial = `ZTEGUI-${tag}`.toUpperCase()
  const cleanup: Array<() => Promise<unknown>> = []
  let firstAssetCode = ''

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberCpqSettings(request, token)
    await setFutureDates(request, token, false)
    catalog = await createCatalog(request, token, `c23${tag}`, { serialAttribute: 'serial' })
    cleanup.push(...catalog.cleanup)
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreCpqSettings(request, token, saved)
      for (const run of cleanup.reverse()) await run().catch(() => undefined)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('the activation date: today by default, not before the order date, not after today', async ({ page, request }) => {
    const customerId = await seedCustomer(request, token, `CPQ23-Co-dates-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet])

    await login(page, 'admin')
    const dialog = await openActivateDialog(page, orderId)
    const date = dialog.getByLabel('Activation date', { exact: true })
    const submit = dialog.getByRole('button', { name: 'Activate', exact: true })
    await expect(date).toHaveValue(dayFromToday(0))
    await expect(submit).toBeEnabled()

    await date.fill(dayFromToday(-1))
    await expect(dialog.getByText(/The activation date cannot be before the order date/)).toBeVisible()
    await expect(submit).toBeDisabled()

    await date.fill(dayFromToday(3))
    await expect(dialog.getByText(/cannot be before the order date/)).toBeHidden()
    await expect(submit).toBeEnabled()
    await submit.click()
    await expect(dialog.getByRole('alert')).toContainText(
      /The activation date cannot be after today \(.+\)\. An administrator can allow future dates in the CPQ settings\./,
    )
    await expect(dialog).toBeVisible()
    expect(await getOrder(request, token, orderId)).toMatchObject({ cpqStatus: 'draft', activatedAt: null })
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(dialog).toBeHidden()
  })

  test('a device line asks for the serial and activation stores it', async ({ page, request }) => {
    const customerId = await seedCustomer(request, token, `CPQ23-Co-1-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet, catalog.ont])

    await login(page, 'admin')
    const dialog = await openActivateDialog(page, orderId)
    await expect(dialog.getByText('Device details', { exact: true })).toBeVisible()
    const serialField = dialog.getByRole('textbox', { name: 'Serial number' })
    const submit = dialog.getByRole('button', { name: 'Activate', exact: true })
    await expect(serialField).toBeVisible()
    await expect(submit).toBeDisabled()

    await serialField.fill(` ${serial} `)
    await dialog.getByText('Activate the subscription now').click()
    await expect(submit).toBeEnabled()
    const activated = page.waitForResponse((res) => res.url().includes(`/api/cpq/orders/${orderId}/activate`) && res.request().method() === 'POST')
    await submit.click()
    expect((await activated).status()).toBe(200)
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('button', { name: /^Activate$/ })).toBeHidden()

    const [sub] = await subscriptionsOf(request, token, customerId)
    expect(sub).toMatchObject({ status: 'active' })
    const assets = (await call(request, token, 'GET', `/api/cpq/inventory/assets?subscriptionId=${sub.id as string}`)).body.items as Json[]
    expect(assets).toHaveLength(1)
    expect(assets[0].configuration).toMatchObject({ serial })
    firstAssetCode = assets[0].code as string
    expect(firstAssetCode).toBeTruthy()
  })

  test('the same serial on a second order is refused with the device that holds it', async ({ page, request }) => {
    const customerId = await seedCustomer(request, token, `CPQ23-Co-2-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet, catalog.ont])

    await login(page, 'admin')
    const dialog = await openActivateDialog(page, orderId)
    await dialog.getByRole('textbox', { name: 'Serial number' }).fill(`${serial.toLowerCase()} `)
    await dialog.getByRole('button', { name: 'Activate', exact: true }).click()
    const alert = dialog.getByRole('alert')
    await expect(alert).toContainText('Serial number')
    await expect(alert).toContainText('is already installed')
    await expect(alert).toContainText(`device ${firstAssetCode}`)
    await expect(dialog).toBeVisible()

    expect(await getOrder(request, token, orderId)).toMatchObject({ cpqStatus: 'draft', activatedAt: null })
    expect(await subscriptionsOf(request, token, customerId)).toHaveLength(0)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page.getByRole('button', { name: /^Activate$/ })).toBeVisible()
  })
})
