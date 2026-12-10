import { test, expect } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCustomer, hideFloatingOverlays, seedCustomer, uniq } from './_helpers/cpqArcFixtures'
import {
  activate,
  call,
  createCatalog,
  getOrder,
  newSaleOrder,
  subscriptionsOf,
  type Catalog,
  type Json,
} from './_helpers/cpqDatedFixtures'

/**
 * TC-CPQ-024: Device details on the asset page and asset search by serial (UI)
 * Category: CPQ - UI
 * Priority: High
 * Spec: .ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md (Phase 3, UC-C2, rule 7b)
 *
 * An ONT activated through the API with a fulfillment-time "Serial number":
 *   1. The asset page's Device details card shows the serial; its Edit
 *      dialog ("Edit device details") keeps Save disabled until the value
 *      changes, saves a new serial and the card shows it.
 *   2. The Assets tab of Customer Inventory finds the device by the new
 *      serial in its search box and no longer by the old one.
 *
 * No organization setting is changed. Serials carry a per-run tag; teardown
 * deletes catalog and customer.
 */

test.describe.serial('TC-CPQ-024: device details and asset search (UI)', () => {
  let token = ''
  let catalog: Catalog
  const tag = uniq()
  const serial = `ZTEGA-${tag}`.toUpperCase()
  const replacement = `ZTEGB-${tag}`.toUpperCase()
  const cleanup: Array<() => Promise<unknown>> = []
  let asset: Json = {}

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
    catalog = await createCatalog(request, token, `c24${tag}`, { serialAttribute: 'serial' })
    cleanup.push(...catalog.cleanup)
    const customerId = await seedCustomer(request, token, `CPQ24-Co-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet, catalog.ont])
    const ontLine = ((await getOrder(request, token, orderId)).lines as Json[]).find((line) => line.offeringId === catalog.ont)
    expect(ontLine, 'ONT order line').toBeTruthy()
    const res = await activate(request, token, orderId, { activateSubscription: true, fulfillmentValues: { [ontLine!.lineId as string]: { serial } } })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const [sub] = await subscriptionsOf(request, token, customerId)
    const assets = (await call(request, token, 'GET', `/api/cpq/inventory/assets?subscriptionId=${sub.id as string}`)).body.items as Json[]
    expect(assets).toHaveLength(1)
    asset = assets[0]
  })

  test.afterAll(async () => {
    for (const run of cleanup.reverse()) await run().catch(() => undefined)
  })

  test('the device details dialog edits the serial', async ({ page, request }) => {
    await login(page, 'admin')
    await page.goto(`/backend/cpq/inventory/assets/${asset.id as string}`, { waitUntil: 'domcontentloaded' })
    await hideFloatingOverlays(page)
    const card = page.getByTestId('cpq-asset-device-details')
    await expect(card).toBeVisible({ timeout: 20_000 })
    await expect(card).toContainText(`Serial number: ${serial}`)

    await card.getByRole('button', { name: 'Edit', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit device details' })
    await expect(dialog).toBeVisible()
    const field = dialog.getByRole('textbox', { name: 'Serial number' })
    const save = dialog.getByRole('button', { name: 'Save', exact: true })
    await expect(field).toHaveValue(serial)
    await expect(save).toBeDisabled()

    await field.fill(replacement)
    await expect(save).toBeEnabled()
    await save.click()
    await expect(dialog).toBeHidden()
    await expect(card).toContainText(`Serial number: ${replacement}`)
    const stored = (await call(request, token, 'GET', `/api/cpq/inventory/assets?subscriptionId=${asset.subscriptionId as string}`)).body.items as Json[]
    expect(stored.find((row) => row.id === asset.id)?.configuration).toMatchObject({ serial: replacement })
  })

  test('the asset list search finds the device by its serial', async ({ page }) => {
    await login(page, 'admin')
    await page.goto('/backend/cpq/inventory', { waitUntil: 'domcontentloaded' })
    await hideFloatingOverlays(page)
    await page.getByRole('button', { name: 'Assets', exact: true }).click()
    const search = page.getByPlaceholder('Search assets...')
    await expect(search).toBeVisible({ timeout: 20_000 })
    const row = page.getByRole('row').filter({ hasText: asset.code as string })

    await search.fill(replacement.toLowerCase())
    await expect(row).toHaveCount(1)
    await expect(page.getByRole('row')).toHaveCount(2) // header + the device

    await search.fill(serial)
    await expect(row).toHaveCount(0)
  })
})
