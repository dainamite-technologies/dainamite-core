import { test, expect } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCustomer, seedCustomer, uniq } from './_helpers/cpqArcFixtures'
import {
  activate,
  call,
  createCatalog,
  dayFromToday,
  getOrder,
  newSaleOrder,
  rememberCpqSettings,
  restoreCpqSettings,
  setCpqSettings,
  setFutureDates,
  subscriptionsOf,
  type Catalog,
  type Json,
} from './_helpers/cpqDatedFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './_helpers/orgSettingsLock'

/**
 * TC-CPQ-019: Activate an order with an installation date (UC-C1)
 * Category: CPQ - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md (Phase 2, rules 2 to 4, CD2, CD6, CA1)
 *
 *   1. No body: activation as before (today, the subscription stays
 *      `pending`).
 *   2. `activationDate` before the order date answers 422
 *      `cpq.order.activation_date_out_of_range` (`reason: before_order_date`);
 *      after today without `allowFutureProcessingDates` the same code with
 *      `reason: after_today`; `effectiveDate` on a new-sale order is a 400.
 *      Nothing is activated by a refusal.
 *   3. With the flag, `activationDate` = today + 3 and
 *      `activateSubscription: true` stamp the order's `activatedAt` at
 *      midnight UTC of that day, move the subscription to `active` with the
 *      same `activatedAt`, date the new device's `purchaseDate`, and the
 *      connector starts billing on that day (`cpq.subscription.activated`
 *      carries the date).
 *   4. With `allowActivationBeforeOrderDate` on (orders keyed in after the
 *      installation), a date before the order date activates and stamps
 *      that day; it stays refused after today without the future flag.
 *
 * The order date is the conversion day (today), so the only earlier day a
 * test can refuse is yesterday, and the only later day it can stamp needs
 * the flag. Teardown restores the settings and deletes the catalog and
 * customers.
 *
 * Parallel workers: the spec holds the organization settings lock
 * (`orgSettingsLock.ts`) from before it remembers the settings until after
 * it restores them, so other workers neither see nor restore its values.
 */

test.describe.serial('TC-CPQ-019: activation with an installation date (UC-C1)', () => {
  let token = ''
  let saved: Json | null = null
  let catalog: Catalog
  const tag = uniq()
  const cleanup: Array<() => Promise<unknown>> = []

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberCpqSettings(request, token)
    await setFutureDates(request, token, false)
    await setCpqSettings(request, token, { allowActivationBeforeOrderDate: false })
    catalog = await createCatalog(request, token, `c19${tag}`)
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

  test('no body activates as before', async ({ request }) => {
    const customerId = await seedCustomer(request, token, `CPQ19-Co-plain-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet])

    const res = await activate(request, token, orderId)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.cpqStatus).toBe('active')
    expect(String(res.body.activatedAt).slice(0, 10)).toBe(dayFromToday(0))
    const [sub] = await subscriptionsOf(request, token, customerId)
    expect(sub).toMatchObject({ status: 'pending' })
  })

  test('dates out of range are refused and nothing is activated', async ({ request }) => {
    const customerId = await seedCustomer(request, token, `CPQ19-Co-refused-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet])

    const early = await activate(request, token, orderId, { activationDate: dayFromToday(-1) })
    expect(early.status, JSON.stringify(early.body)).toBe(422)
    expect(early.body).toMatchObject({
      code: 'cpq.order.activation_date_out_of_range',
      params: { activationDate: dayFromToday(-1), orderDate: dayFromToday(0), reason: 'before_order_date' },
    })

    const late = await activate(request, token, orderId, { activationDate: dayFromToday(3) })
    expect(late.status, JSON.stringify(late.body)).toBe(422)
    expect(late.body).toMatchObject({ code: 'cpq.order.activation_date_out_of_range', params: { reason: 'after_today', today: dayFromToday(0) } })

    const amendOnly = await activate(request, token, orderId, { effectiveDate: dayFromToday(0) })
    expect(amendOnly.status, JSON.stringify(amendOnly.body)).toBe(400)

    expect(await getOrder(request, token, orderId)).toMatchObject({ cpqStatus: 'draft', activatedAt: null })
    expect(await subscriptionsOf(request, token, customerId)).toHaveLength(0)
  })

  test('a chosen date stamps the order, the subscription, the device and the billing start', async ({ request }) => {
    await setFutureDates(request, token, true)
    const customerId = await seedCustomer(request, token, `CPQ19-Co-dated-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet, catalog.ont])
    const installDay = dayFromToday(3)
    const midnight = `${installDay}T00:00:00.000Z`

    const res = await activate(request, token, orderId, { activationDate: installDay, activateSubscription: true })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ cpqStatus: 'active', activatedAt: midnight })

    const [sub] = await subscriptionsOf(request, token, customerId)
    expect(sub).toMatchObject({ status: 'active', activatedAt: midnight })
    const assets = (await call(request, token, 'GET', `/api/cpq/inventory/assets?subscriptionId=${sub.id as string}`)).body.items as Json[]
    expect(assets.map((asset) => [asset.offeringId, asset.status, asset.purchaseDate])).toEqual([[catalog.ont, 'active', installDay]])

    // The connector bills from the activation date (CD6).
    const billingStarts = async () => {
      const items = (await call(request, token, 'GET', `/api/billing/items?subscriptionId=${sub.id as string}&pageSize=50`)).body.items as Json[] | undefined
      return (items ?? []).map((row) => String(row.billStartDate ?? row.bill_start_date ?? '').slice(0, 10)).sort()
    }
    await expect.poll(billingStarts, { timeout: 15_000 }).toEqual([installDay, installDay])
  })

  test('with allowActivationBeforeOrderDate, a date before the order date activates on that day', async ({ request }) => {
    await setFutureDates(request, token, false)
    await setCpqSettings(request, token, { allowActivationBeforeOrderDate: true })
    const customerId = await seedCustomer(request, token, `CPQ19-Co-late-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet])
    const installDay = dayFromToday(-2)

    const late = await activate(request, token, orderId, { activationDate: dayFromToday(3) })
    expect(late.status, JSON.stringify(late.body)).toBe(422)
    expect(late.body).toMatchObject({ code: 'cpq.order.activation_date_out_of_range', params: { reason: 'after_today' } })

    const res = await activate(request, token, orderId, { activationDate: installDay, activateSubscription: true })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ cpqStatus: 'active', activatedAt: `${installDay}T00:00:00.000Z` })
    const [sub] = await subscriptionsOf(request, token, customerId)
    expect(sub).toMatchObject({ status: 'active', activatedAt: `${installDay}T00:00:00.000Z` })
  })
})
