import { test, expect } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCustomer, seedCustomer, uniq } from './_helpers/cpqArcFixtures'
import {
  acceptAndConvert,
  activate,
  call,
  createCatalog,
  created,
  getOrder,
  rememberCpqSettings,
  restoreCpqSettings,
  setCpqSettings,
  subscriptionsOf,
  type Catalog,
  type Json,
} from './_helpers/cpqDatedFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './_helpers/orgSettingsLock'

/**
 * TC-CPQ-027: Customer names, reference labels and subscription naming
 * Category: CPQ - API
 * Priority: Medium
 * Spec: .ai/specs/2026-12-14-walix-initial-build-feedback.md (C1, C2, C6)
 *
 *   1. The quote list, the order and the subscription name their customer
 *      (`customerName`, `customerKind: company`) instead of only its id.
 *   2. A `_referenceLabels` entry in a quote line configuration is copied
 *      with the configuration to the order line.
 *   3. With `subscriptionNaming: code`, the subscription an activation
 *      creates is named by its code.
 *
 * Teardown restores the settings and deletes the catalog and customer. The
 * spec holds the organization settings lock while it changes the settings.
 */

test.describe.serial('TC-CPQ-027: customer names, reference labels and subscription naming', () => {
  let token = ''
  let saved: Json | null = null
  let catalog: Catalog
  const tag = uniq()
  const cleanup: Array<() => Promise<unknown>> = []

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberCpqSettings(request, token)
    catalog = await createCatalog(request, token, `c27${tag}`)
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

  test('names the customer, keeps the reference label and names the subscription by its code', async ({ request }) => {
    await setCpqSettings(request, token, { subscriptionNaming: 'code' })
    const customerName = `CPQ27-Co-${tag}`
    const customerId = await seedCustomer(request, token, customerName)
    cleanup.push(() => deleteCustomer(request, token, customerId))

    const quoteId = await created(request, token, '/api/cpq/quotes', { customerId, currencyCode: 'USD' })
    const labels = { service_address: 'Calle 10 # 5-20, Medellin' }
    const added = await call(request, token, 'POST', `/api/cpq/quotes/${quoteId}/items`, {
      offeringId: catalog.internet,
      configuration: { _referenceLabels: labels },
    })
    expect(added.status, JSON.stringify(added.body)).toBe(201)

    const quotes = await call(request, token, 'GET', `/api/cpq/quotes?customerId=${customerId}`)
    expect(quotes.status, JSON.stringify(quotes.body)).toBe(200)
    expect(quotes.body.items as Json[]).toEqual(expect.arrayContaining([expect.objectContaining({ customerName, customerKind: 'company' })]))

    const orderId = await acceptAndConvert(request, token, quoteId)
    const order = await getOrder(request, token, orderId)
    expect(order).toMatchObject({ customerName, customerKind: 'company' })
    const line = ((order.lines ?? []) as Json[]).find((row) => row.offeringId === catalog.internet)
    expect(line?.configuration, JSON.stringify(order.lines)).toMatchObject({ _referenceLabels: labels })

    const res = await activate(request, token, orderId, { activateSubscription: true })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const [sub] = await subscriptionsOf(request, token, customerId)
    expect(sub.name, JSON.stringify(sub)).toBe(sub.code)

    const detail = await call(request, token, 'GET', `/api/cpq/inventory/subscriptions?id=${sub.id as string}`)
    expect(detail.status, JSON.stringify(detail.body)).toBe(200)
    expect(detail.body).toMatchObject({ customerName, customerKind: 'company' })
  })
})
