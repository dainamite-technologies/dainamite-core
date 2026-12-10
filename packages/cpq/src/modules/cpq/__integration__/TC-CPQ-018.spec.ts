import { test, expect } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCustomer, deleteSubscription, seedActiveSubscription, seedCustomer, uniq } from './_helpers/cpqArcFixtures'
import { call, dayFromToday, rememberCpqSettings, restoreCpqSettings, setFutureDates, type Json } from './_helpers/cpqDatedFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './_helpers/orgSettingsLock'

/**
 * TC-CPQ-018: CPQ settings and the status schedule run as of a date (UC-C10)
 * Category: CPQ - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md (Phase 1, rules 1, 13, 14, CD1, CD2, CD4)
 *
 *   1. `GET /api/cpq/settings` returns `{ settings, capabilities }`; `PUT`
 *      is a strict partial update: a bad time or an unknown key answers 400,
 *      `statusScheduleTime` moves the daily job (saved as sent).
 *   2. A suspension scheduled from today + 3 days stays pending on a run
 *      as of today; a run as of today + 3 without `allowFutureProcessingDates`
 *      answers 422 `cpq.status_schedule.future_not_allowed` (`{ date, today }`)
 *      and changes nothing; with the flag the run applies it and the
 *      subscription is `suspended`.
 *
 * The run is organization-wide, so the counts are asserted as lower
 * bounds and the test checks its own subscription. Teardown restores the
 * settings and deletes the subscription and the customer.
 *
 * Parallel workers: the spec holds the organization settings lock
 * (`orgSettingsLock.ts`) from before it remembers the settings until after
 * it restores them, so other workers neither see nor restore its values.
 */

test.describe.serial('TC-CPQ-018: CPQ settings and status schedule as of a date (UC-C10)', () => {
  let token = ''
  let saved: Json | null = null
  const cleanup: Array<() => Promise<unknown>> = []

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberCpqSettings(request, token)
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreCpqSettings(request, token, saved)
      for (const run of cleanup.reverse()) await run().catch(() => undefined)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('settings: read, strict partial update, schedule time', async ({ request }) => {
    const read = await call(request, token, 'GET', '/api/cpq/settings')
    expect(read.status, JSON.stringify(read.body)).toBe(200)
    expect(read.body.settings).toMatchObject({ allowFutureProcessingDates: expect.any(Boolean), statusScheduleTime: expect.stringMatching(/^\d\d:\d\d$/) })
    expect(read.body.capabilities).toMatchObject({ scheduler: expect.any(Boolean) })

    const badTime = await call(request, token, 'PUT', '/api/cpq/settings', { statusScheduleTime: '25:00' })
    expect(badTime.status, JSON.stringify(badTime.body)).toBe(400)
    const unknownKey = await call(request, token, 'PUT', '/api/cpq/settings', { unknownKey: true })
    expect(unknownKey.status, JSON.stringify(unknownKey.body)).toBe(400)

    const moved = await call(request, token, 'PUT', '/api/cpq/settings', { statusScheduleTime: '05:15', allowFutureProcessingDates: false })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    expect(moved.body.settings).toMatchObject({ statusScheduleTime: '05:15', allowFutureProcessingDates: false })
    expect((await call(request, token, 'GET', '/api/cpq/settings')).body.settings).toMatchObject({ statusScheduleTime: '05:15' })
  })

  test('the status schedule runs as of a date; a future date needs the flag', async ({ request }) => {
    const customerId = await seedCustomer(request, token, `CPQ18-Co-${uniq()}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const sub = await seedActiveSubscription(request, token, { customerId })
    cleanup.push(() => deleteSubscription(request, token, sub.id))
    const fromDate = dayFromToday(3)
    const scheduled = await call(request, token, 'POST', '/api/cpq/inventory/subscriptions/actions', {
      subscriptionId: sub.id,
      action: 'suspend',
      fromDate,
      reason: 'TC-CPQ-018',
    })
    expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(200)
    expect(scheduled.body.effect).toBe('scheduled')
    const status = async () => (await call(request, token, 'GET', `/api/cpq/inventory/subscriptions?id=${sub.id}`)).body.status

    const today = await call(request, token, 'POST', '/api/cpq/inventory/status-schedule/run', {})
    expect(today.status, JSON.stringify(today.body)).toBe(200)
    expect(today.body.asOfDate).toBe(dayFromToday(0))
    expect(await status()).toBe('active')

    const refused = await call(request, token, 'POST', '/api/cpq/inventory/status-schedule/run', { asOfDate: fromDate })
    expect(refused.status, JSON.stringify(refused.body)).toBe(422)
    expect(refused.body).toMatchObject({ code: 'cpq.status_schedule.future_not_allowed', params: { date: fromDate, today: dayFromToday(0) } })
    expect(await status()).toBe('active')

    await setFutureDates(request, token, true)
    const applied = await call(request, token, 'POST', '/api/cpq/inventory/status-schedule/run', { asOfDate: fromDate })
    expect(applied.status, JSON.stringify(applied.body)).toBe(200)
    expect(applied.body.asOfDate).toBe(fromDate)
    expect(applied.body.subscriptions as number).toBeGreaterThanOrEqual(1)
    expect(applied.body.items as number).toBeGreaterThanOrEqual(1)
    expect(await status()).toBe('suspended')
  })
})
