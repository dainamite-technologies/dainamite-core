import { test, expect } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCustomer, seedCustomer, uniq } from './_helpers/cpqArcFixtures'
import {
  acceptAndConvert,
  activate,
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
 * TC-CPQ-021: Amend with an effective date, performer on the change log (UC-C5)
 * Category: CPQ - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md (Phase 4 and its follow-up, rules 10 to 12, CD2, CD3)
 *
 * A live subscription (Internet, activated today):
 *   1. `from-subscription` (amend) refuses an effective date before today
 *      (`before_processing_date`) and after today without the flag
 *      (`after_today`), both 422 `cpq.arc.effective_date_out_of_range`; a
 *      date on a renew quote is a 400. Today is accepted and shown as the
 *      quote's `arcEffectiveDate`.
 *   2. `amend-meta` sets, refuses (future without the flag) and clears
 *      (`null`) the date; with the flag it takes today + 5.
 *   3. The upgrade (a second Internet line) converts to an order carrying
 *      today + 5. An activation override of today + 7 without the flag is
 *      refused with the same code, nothing is activated and the order keeps
 *      today + 5.
 *   4. With the flag the override activates: the order stores today + 7,
 *      the amend change log has `effectiveAt` at midnight UTC of today + 7,
 *      `performedByUserId` = the caller, `performedByEmail` and `performedAt`.
 *
 * Teardown restores the settings and deletes catalog and customer.
 *
 * Parallel workers: the spec holds the organization settings lock
 * (`orgSettingsLock.ts`) from before it remembers the settings until after
 * it restores them, so other workers neither see nor restore its values.
 */

function tokenUserId(token: string): string {
  return (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { sub: string }).sub
}

test.describe.serial('TC-CPQ-021: amend with an effective date (UC-C5)', () => {
  let token = ''
  let saved: Json | null = null
  let catalog: Catalog
  const tag = uniq()
  const cleanup: Array<() => Promise<unknown>> = []
  let subscriptionId = ''
  let amendQuote = ''
  let amendOrder = ''

  const fromSubscription = (request: Parameters<typeof call>[0], data: Json) =>
    call(request, token, 'POST', '/api/cpq/quotes/from-subscription', { subscriptionId, ...data })
  const amendMeta = (request: Parameters<typeof call>[0], effectiveDate: string | null) =>
    call(request, token, 'POST', `/api/cpq/quotes/${amendQuote}/amend-meta`, { effectiveDate })
  const quoteDate = async (request: Parameters<typeof call>[0]) =>
    (await call(request, token, 'GET', `/api/cpq/quotes/${amendQuote}`)).body.arcEffectiveDate

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberCpqSettings(request, token)
    await setFutureDates(request, token, false)
    catalog = await createCatalog(request, token, `c21${tag}`)
    cleanup.push(...catalog.cleanup)
    const customerId = await seedCustomer(request, token, `CPQ21-Co-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const sale = await newSaleOrder(request, token, customerId, [catalog.internet])
    const activated = await activate(request, token, sale, { activateSubscription: true })
    expect(activated.status, JSON.stringify(activated.body)).toBe(200)
    subscriptionId = (await subscriptionsOf(request, token, customerId))[0].id as string
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreCpqSettings(request, token, saved)
      for (const run of cleanup.reverse()) await run().catch(() => undefined)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('from-subscription: bounds of the effective date', async ({ request }) => {
    const past = await fromSubscription(request, { type: 'amend', effectiveDate: dayFromToday(-1) })
    expect(past.status, JSON.stringify(past.body)).toBe(422)
    expect(past.body).toMatchObject({
      code: 'cpq.arc.effective_date_out_of_range',
      params: { effectiveDate: dayFromToday(-1), processingDate: dayFromToday(0), reason: 'before_processing_date' },
    })
    const future = await fromSubscription(request, { type: 'amend', effectiveDate: dayFromToday(5) })
    expect(future.status, JSON.stringify(future.body)).toBe(422)
    expect(future.body).toMatchObject({ code: 'cpq.arc.effective_date_out_of_range', params: { reason: 'after_today' } })
    const renew = await fromSubscription(request, { type: 'renew', effectiveDate: dayFromToday(0) })
    expect(renew.status, JSON.stringify(renew.body)).toBe(400)

    const ok = await fromSubscription(request, { type: 'amend', effectiveDate: dayFromToday(0) })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    amendQuote = ok.body.quoteId as string
    expect(await quoteDate(request)).toBe(dayFromToday(0))
  })

  test('amend-meta sets, refuses and clears the date', async ({ request }) => {
    const future = await amendMeta(request, dayFromToday(5))
    expect(future.status, JSON.stringify(future.body)).toBe(422)
    expect(future.body).toMatchObject({ code: 'cpq.arc.effective_date_out_of_range', params: { reason: 'after_today' } })
    expect(await quoteDate(request)).toBe(dayFromToday(0))

    const cleared = await amendMeta(request, null)
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200)
    expect(await quoteDate(request)).toBeNull()

    await setFutureDates(request, token, true)
    const set = await amendMeta(request, dayFromToday(5))
    expect(set.status, JSON.stringify(set.body)).toBe(200)
    expect(await quoteDate(request)).toBe(dayFromToday(5))
  })

  test('an activation override out of range is refused and activates nothing', async ({ request }) => {
    const upgrade = await call(request, token, 'POST', `/api/cpq/quotes/${amendQuote}/items`, { offeringId: catalog.internet, configuration: {} })
    expect(upgrade.status, JSON.stringify(upgrade.body)).toBe(201)
    amendOrder = await acceptAndConvert(request, token, amendQuote)
    expect(await getOrder(request, token, amendOrder)).toMatchObject({ quoteType: 'amend', arcEffectiveDate: dayFromToday(5), cpqStatus: 'draft' })

    await setFutureDates(request, token, false)
    const refused = await activate(request, token, amendOrder, { effectiveDate: dayFromToday(7) })
    expect(refused.status, JSON.stringify(refused.body)).toBe(422)
    expect(refused.body).toMatchObject({ code: 'cpq.arc.effective_date_out_of_range', params: { effectiveDate: dayFromToday(7), reason: 'after_today' } })
    expect(await getOrder(request, token, amendOrder)).toMatchObject({ cpqStatus: 'draft', arcEffectiveDate: dayFromToday(5) })
  })

  test('the override activates: effectiveAt and the performer on the change log', async ({ request }) => {
    await setFutureDates(request, token, true)
    const effective = dayFromToday(7)
    const before = Date.now()
    const ok = await activate(request, token, amendOrder, { effectiveDate: effective })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(await getOrder(request, token, amendOrder)).toMatchObject({ cpqStatus: 'active', arcEffectiveDate: effective })

    const log = (await call(request, token, 'GET', `/api/cpq/inventory/subscriptions/${subscriptionId}/change-log`)).body.items as Json[]
    const amend = log.find((row) => row.changeType === 'amend')
    expect(amend, JSON.stringify(log)).toBeTruthy()
    expect(amend).toMatchObject({
      effectiveAt: `${effective}T00:00:00.000Z`,
      performedByUserId: tokenUserId(token),
      performedByEmail: 'admin@acme.com',
    })
    expect(new Date(String(amend!.performedAt)).getTime()).toBeGreaterThanOrEqual(before - 60_000)
  })
})
