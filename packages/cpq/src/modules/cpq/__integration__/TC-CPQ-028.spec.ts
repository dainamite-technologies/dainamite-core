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
  subscriptionsOf,
  type Catalog,
  type Json,
} from './_helpers/cpqDatedFixtures'

/**
 * TC-CPQ-028: Internal quotes and the subscription list customer
 * Category: CPQ - API
 * Priority: Medium
 * Spec: .ai/specs/2026-12-15-walix-iteration-2-feedback.md (C1, C2)
 *
 *   1. A quote created with `internal: true` answers `internal: true`, is
 *      missing from `GET /api/cpq/quotes` and present with
 *      `includeInternal=true`. Its clone is a standard quote.
 *   2. The order converted from it, the subscription its activation creates
 *      and that subscription's change log answer `sourceQuoteInternal: true`.
 *   3. The subscription list row names the customer (`customerName`,
 *      `customerKind: company`).
 *
 * Teardown deletes the catalog and the customer.
 */

test.describe.serial('TC-CPQ-028: internal quotes and the subscription list customer', () => {
  let token = ''
  let catalog: Catalog
  const tag = uniq()
  const cleanup: Array<() => Promise<unknown>> = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
    catalog = await createCatalog(request, token, `c28${tag}`)
    cleanup.push(...catalog.cleanup)
  })

  test.afterAll(async ({ request }) => {
    for (const run of cleanup.reverse()) await run().catch(() => undefined)
  })

  test('hides an internal quote from the list and marks its order and subscription', async ({ request }) => {
    const customerName = `CPQ28-Co-${tag}`
    const customerId = await seedCustomer(request, token, customerName)
    cleanup.push(() => deleteCustomer(request, token, customerId))

    const quoteId = await created(request, token, '/api/cpq/quotes', { customerId, currencyCode: 'USD', internal: true })
    const quote = await call(request, token, 'GET', `/api/cpq/quotes/${quoteId}`)
    expect(quote.body.internal, JSON.stringify(quote.body)).toBe(true)
    const added = await call(request, token, 'POST', `/api/cpq/quotes/${quoteId}/items`, { offeringId: catalog.internet, configuration: {} })
    expect(added.status, JSON.stringify(added.body)).toBe(201)

    const listed = await call(request, token, 'GET', `/api/cpq/quotes?customerId=${customerId}`)
    expect(listed.status, JSON.stringify(listed.body)).toBe(200)
    expect((listed.body.items as Json[]).map((row) => row.id)).not.toContain(quoteId)

    const withInternal = await call(request, token, 'GET', `/api/cpq/quotes?customerId=${customerId}&includeInternal=true`)
    expect(withInternal.body.items as Json[]).toEqual(expect.arrayContaining([expect.objectContaining({ id: quoteId, internal: true })]))

    const clone = await call(request, token, 'POST', `/api/cpq/quotes/${quoteId}/clone`)
    expect(clone.status, JSON.stringify(clone.body)).toBe(201)
    expect(clone.body.internal).toBe(false)
    const afterClone = await call(request, token, 'GET', `/api/cpq/quotes?customerId=${customerId}`)
    expect((afterClone.body.items as Json[]).map((row) => row.id)).toEqual([clone.body.id])

    const orderId = await acceptAndConvert(request, token, quoteId)
    const order = await getOrder(request, token, orderId)
    expect(order).toMatchObject({ sourceQuoteId: quoteId, sourceQuoteInternal: true })

    const res = await activate(request, token, orderId, { activateSubscription: true })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const [row] = await subscriptionsOf(request, token, customerId)
    expect(row, 'subscription list row').toMatchObject({ customerName, customerKind: 'company' })

    const detail = await call(request, token, 'GET', `/api/cpq/inventory/subscriptions?id=${row.id as string}`)
    expect(detail.status, JSON.stringify(detail.body)).toBe(200)
    expect(detail.body).toMatchObject({ sourceQuoteId: quoteId, sourceQuoteInternal: true })

    const log = await call(request, token, 'GET', `/api/cpq/inventory/subscriptions/${row.id as string}/change-log`)
    expect(log.status, JSON.stringify(log.body)).toBe(200)
    const fromQuote = (log.body.items as Json[]).filter((entry) => entry.sourceQuoteId === quoteId)
    expect(fromQuote.length, JSON.stringify(log.body.items)).toBeGreaterThan(0)
    for (const entry of fromQuote) expect(entry.sourceQuoteInternal).toBe(true)
  })
})
