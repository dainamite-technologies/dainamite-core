import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'

/**
 * TC-CONN-002: the activation guard compares a dated amendment's effective
 * date with the billing start (API).
 *
 * Spec: `2026-12-10-cpq-dated-fulfillment-operations.md` (UC-C1 CD6, UC-C5
 * CA2 and the Phase 4 follow-up).
 *
 * 1. A new sale (Internet, MRC) is activated with the installation date
 *    today + 10 (CPQ `allowFutureProcessingDates` on): billing starts on
 *    today + 10.
 * 2. An Amend quote with the effective date today + 5 adds a second Internet
 *    line and converts. The order-setup view reports the earliest
 *    activation (today + 10) and the order's effective date.
 * 3. Activating it is refused by `activation-before-billing-start`
 *    (422 `cpq_billing_connector.activation_before_billing_start`) with
 *    `effectiveDate` today + 5; an override `effectiveDate: null` (the
 *    amendment takes effect today) is refused too, compared with today.
 *    Nothing is activated.
 * 4. An override of today + 10 activates although today is still before
 *    the billing start: the guard compares the effective date, not today.
 *    The added line is billed from today + 10.
 *
 * Needs a running app with the connector (`yarn dev` or the ephemeral app).
 * Teardown restores the CPQ setting and deletes the catalog and customer.
 *
 * Parallel workers: the spec holds the organization settings lock
 * (`orgSettingsLock.ts`) from before it remembers the settings until after
 * it restores them, so other workers neither see nor restore its values.
 */

type Json = Record<string, unknown>

const LADDER = ['ready', 'in_approval', 'approved', 'with_customer', 'accepted']
const uniq = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const day = (value: unknown) => (typeof value === 'string' && value ? value.slice(0, 10) : null)

function dayFromToday(days: number): string {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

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

async function recurringStarts(request: APIRequestContext, token: string, subscriptionId: string): Promise<string[]> {
  const res = await call(request, token, 'GET', `/api/billing/items?subscriptionId=${subscriptionId}&pageSize=100`)
  return ((res.body.items ?? []) as Json[])
    .filter((row) => row.type === 'recurring')
    .map((row) => day(row.billStartDate ?? row.bill_start_date) ?? '')
    .sort()
}

test.describe.serial('TC-CONN-002: the activation guard compares a dated amendment with the billing start (API)', () => {
  const cleanup: Array<() => Promise<unknown>> = []
  let token = ''
  let savedFutureDates: boolean | null = null
  const tag = uniq()
  const billingStart = dayFromToday(10)
  let internet = ''
  let subscriptionId = ''
  let amendOrder = ''

  const setFutureDates = async (request: APIRequestContext, allowFutureProcessingDates: boolean) => {
    const res = await call(request, token, 'PUT', '/api/cpq/settings', { allowFutureProcessingDates })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
  }

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    const settings = await call(request, token, 'GET', '/api/cpq/settings')
    savedFutureDates = (settings.body.settings as Json).allowFutureProcessingDates as boolean
  })

  test.afterAll(async ({ request }) => {
    try {
      if (savedFutureDates !== null) await call(request, token, 'PUT', '/api/cpq/settings', { allowFutureProcessingDates: savedFutureDates }).catch(() => undefined)
      for (const run of cleanup.reverse()) await run().catch(() => undefined)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('a sale activated on today + 10 starts billing on today + 10', async ({ request }) => {
    await setFutureDates(request, true)
    const del = (path: string, id: string) => () => apiRequest(request, 'DELETE', path, { token, data: { id } })
    const specId = await created(request, token, '/api/cpq/product-specifications', { code: `CONN2-internet-${tag}`, name: 'CONN2 internet', specType: 'simple', lifecycleStatus: 'active' })
    cleanup.push(del('/api/cpq/product-specifications', specId))
    internet = await created(request, token, '/api/cpq/product-offerings', { specId, code: `CONN2-OFF-${tag}`, name: 'CONN2 internet', lifecycleStatus: 'active' })
    cleanup.push(del('/api/cpq/product-offerings', internet))
    await created(request, token, '/api/cpq/product-charges', {
      offeringId: internet, code: `MRC-${tag}`, name: 'Internet monthly', chargeType: 'mrc', chargeModel: 'flat', pricingMethod: 'fixed', fixedPrice: '79900', currencyCode: 'USD',
    })

    const customerId = await createCompanyFixture(request, token, `CONN2-Co-${tag}`)
    cleanup.push(() => apiRequest(request, 'DELETE', '/api/customers/companies', { token, data: { id: customerId } }))
    const quoteId = await created(request, token, '/api/cpq/quotes', { customerId, currencyCode: 'USD' })
    const added = await call(request, token, 'POST', `/api/cpq/quotes/${quoteId}/items`, { offeringId: internet, configuration: {} })
    expect(added.status, JSON.stringify(added.body)).toBe(201)
    const sale = await acceptAndConvert(request, token, quoteId)
    const activated = await call(request, token, 'POST', `/api/cpq/orders/${sale}/activate`, { activationDate: billingStart, activateSubscription: true })
    expect(activated.status, JSON.stringify(activated.body)).toBe(200)

    const subs = await call(request, token, 'GET', `/api/cpq/inventory/subscriptions?customerId=${customerId}`)
    subscriptionId = ((subs.body.items as Json[])[0] as Json).id as string
    expect(subscriptionId).toBeTruthy()
    await expect.poll(() => recurringStarts(request, token, subscriptionId), { timeout: 15_000 }).toEqual([billingStart])
  })

  test('an amendment dated before the billing start is refused, also when undated', async ({ request }) => {
    const amend = await call(request, token, 'POST', '/api/cpq/quotes/from-subscription', { subscriptionId, type: 'amend', effectiveDate: dayFromToday(5) })
    expect(amend.status, JSON.stringify(amend.body)).toBe(201)
    const amendQuote = amend.body.quoteId as string
    const upgrade = await call(request, token, 'POST', `/api/cpq/quotes/${amendQuote}/items`, { offeringId: internet, configuration: {} })
    expect(upgrade.status, JSON.stringify(upgrade.body)).toBe(201)
    amendOrder = await acceptAndConvert(request, token, amendQuote)

    const setup = await call(request, token, 'GET', `/api/cpq_billing_connector/order-setups/${amendOrder}`)
    expect(setup.status, JSON.stringify(setup.body)).toBe(200)
    expect(setup.body).toMatchObject({ quoteType: 'amend', earliestActivationDate: billingStart, effectiveDate: dayFromToday(5) })

    const dated = await call(request, token, 'POST', `/api/cpq/orders/${amendOrder}/activate`, {})
    expect(dated.status, JSON.stringify(dated.body)).toBe(422)
    expect(dated.body).toMatchObject({
      code: 'cpq_billing_connector.activation_before_billing_start',
      earliestActivationDate: billingStart,
      effectiveDate: dayFromToday(5),
      subscriptionId,
    })

    const undated = await call(request, token, 'POST', `/api/cpq/orders/${amendOrder}/activate`, { effectiveDate: null })
    expect(undated.status, JSON.stringify(undated.body)).toBe(422)
    expect(undated.body).toMatchObject({ code: 'cpq_billing_connector.activation_before_billing_start', earliestActivationDate: billingStart })
    expect(undated.body).not.toHaveProperty('effectiveDate')

    const order = await call(request, token, 'GET', `/api/cpq/orders/${amendOrder}`)
    expect(order.body).toMatchObject({ cpqStatus: 'draft', arcEffectiveDate: dayFromToday(5) })
    expect(await recurringStarts(request, token, subscriptionId)).toEqual([billingStart])
  })

  test('an amendment effective on the billing start activates before that day', async ({ request }) => {
    const ok = await call(request, token, 'POST', `/api/cpq/orders/${amendOrder}/activate`, { effectiveDate: billingStart })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const order = await call(request, token, 'GET', `/api/cpq/orders/${amendOrder}`)
    expect(order.body).toMatchObject({ cpqStatus: 'active', arcEffectiveDate: billingStart })
    await expect.poll(() => recurringStarts(request, token, subscriptionId), { timeout: 15_000 }).toEqual([billingStart, billingStart])
  })
})
