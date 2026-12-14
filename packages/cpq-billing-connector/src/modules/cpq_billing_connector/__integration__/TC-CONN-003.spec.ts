import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'

/**
 * TC-CONN-003: the subscription page opens its billing account (UI).
 *
 * Spec: `2026-12-14-walix-initial-build-feedback.md` (K1).
 *
 * 1. A new sale (Internet, MRC) is activated with its subscription; the
 *    connector creates the billing item on a billing account.
 * 2. The CPQ subscription page shows a "Billing account" button in its
 *    header row, and the button opens that account's page.
 *
 * Needs a running app with the connector (`yarn dev` or the ephemeral app).
 * Teardown deletes the catalog and the customer.
 */

type Json = Record<string, unknown>

const LADDER = ['ready', 'in_approval', 'approved', 'with_customer', 'accepted']
const uniq = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6)

async function call(request: APIRequestContext, token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, data?: Json) {
  const res = await apiRequest(request, method, path, { token, ...(data ? { data } : {}) })
  return { status: res.status(), body: (await res.json().catch(() => ({}))) as Json }
}

async function created(request: APIRequestContext, token: string, path: string, data: Json): Promise<string> {
  const res = await call(request, token, 'POST', path, data)
  expect(res.status, `POST ${path}: ${JSON.stringify(res.body)}`).toBe(201)
  return res.body.id as string
}

async function acceptAndConvert(request: APIRequestContext, token: string, quoteId: string): Promise<string> {
  const current = (await call(request, token, 'GET', `/api/cpq/quotes/${quoteId}`)).body.cpqStatus as string
  for (const targetStatus of LADDER.slice(LADDER.indexOf(current) + 1)) {
    const res = await call(request, token, 'POST', `/api/cpq/quotes/${quoteId}/status`, { targetStatus })
    expect(res.status, `transition to ${targetStatus}: ${JSON.stringify(res.body)}`).toBeLessThan(300)
  }
  const order = await call(request, token, 'POST', '/api/cpq/orders', { quoteId })
  expect(order.status, `convert: ${JSON.stringify(order.body)}`).toBeLessThan(300)
  return order.body.id as string
}

test.describe.serial('TC-CONN-003: the subscription page opens its billing account (UI)', () => {
  const cleanup: Array<() => Promise<unknown>> = []
  let token = ''
  const tag = uniq()

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
  })

  test.afterAll(async () => {
    for (const run of cleanup.reverse()) await run().catch(() => undefined)
  })

  test('the Billing account button opens the account that bills the subscription', async ({ page, request }) => {
    const del = (path: string, id: string) => () => apiRequest(request, 'DELETE', path, { token, data: { id } })
    const specId = await created(request, token, '/api/cpq/product-specifications', { code: `CONN3-internet-${tag}`, name: 'CONN3 internet', specType: 'simple', lifecycleStatus: 'active' })
    cleanup.push(del('/api/cpq/product-specifications', specId))
    const internet = await created(request, token, '/api/cpq/product-offerings', { specId, code: `CONN3-OFF-${tag}`, name: 'CONN3 internet', lifecycleStatus: 'active' })
    cleanup.push(del('/api/cpq/product-offerings', internet))
    await created(request, token, '/api/cpq/product-charges', {
      offeringId: internet, code: `MRC-${tag}`, name: 'Internet monthly', chargeType: 'mrc', chargeModel: 'flat', pricingMethod: 'fixed', fixedPrice: '79900', currencyCode: 'USD',
    })

    const customerId = await createCompanyFixture(request, token, `CONN3-Co-${tag}`)
    cleanup.push(() => apiRequest(request, 'DELETE', '/api/customers/companies', { token, data: { id: customerId } }))
    const quoteId = await created(request, token, '/api/cpq/quotes', { customerId, currencyCode: 'USD' })
    const added = await call(request, token, 'POST', `/api/cpq/quotes/${quoteId}/items`, { offeringId: internet, configuration: {} })
    expect(added.status, JSON.stringify(added.body)).toBe(201)
    const orderId = await acceptAndConvert(request, token, quoteId)
    const activated = await call(request, token, 'POST', `/api/cpq/orders/${orderId}/activate`, { activateSubscription: true })
    expect(activated.status, JSON.stringify(activated.body)).toBe(200)

    const subs = await call(request, token, 'GET', `/api/cpq/inventory/subscriptions?customerId=${customerId}`)
    const subscriptionId = ((subs.body.items as Json[])[0] as Json).id as string
    expect(subscriptionId).toBeTruthy()
    const accountOf = async () => {
      const items = await call(request, token, 'GET', `/api/billing/items?subscriptionId=${subscriptionId}&pageSize=100`)
      const row = ((items.body.items ?? []) as Json[]).find((item) => typeof item.bill_account_id === 'string')
      return (row?.bill_account_id as string | undefined) ?? null
    }
    await expect.poll(accountOf, { timeout: 15_000 }).not.toBeNull()
    const accountId = (await accountOf())!

    await login(page, 'admin')
    await page.goto(`/backend/cpq/inventory/subscriptions/${subscriptionId}`, { waitUntil: 'domcontentloaded' })
    const button = page.getByRole('link', { name: 'Billing account', exact: true })
    await expect(button).toBeVisible({ timeout: 15_000 })
    await expect(button).toHaveAttribute('href', `/backend/billing/accounts/${accountId}`)
    await button.click()
    await expect(page).toHaveURL(new RegExp(`/backend/billing/accounts/${accountId}`))
  })
})
