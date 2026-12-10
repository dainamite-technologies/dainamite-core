import { test, expect } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  call,
  createAccount,
  createItem,
  deleteAccount,
  funding,
  putSettings,
  rememberSettings,
  restoreSettings,
  serviceItem,
  uniq,
  walletPayment,
  type Json,
} from './prepaidFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'

/**
 * TC-BILL-016: Wallet reservation in `reserve` mode (UC-B2)
 * Category: BILL - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (Phase 3, rules 1 to 5, As-built notes)
 *
 * A prepaid account with a 100 / month plan (in arrears from 5 Dec, first
 * close 5 Jan) and 250 in the wallet:
 *   1. `GET funding`: Total 250, Reserved 100, Available 150, Shortfall 0 for
 *      the period 5 Dec to 4 Jan; state `funded`.
 *   2. Increase 100 (key k1): reserved 200, available 50; the same key and
 *      amount replays; the same key with another amount answers 409
 *      `billing.reservation.key_conflict`.
 *   3. Increase 80 (key k2): 409 `billing.reservation.insufficient_funds`
 *      with `shortfall` 30 (= requirement 200 + 80 - balance 250); nothing
 *      changes.
 *   4. `release-increase` k1 undoes it once (a repeat replays, an unknown key
 *      answers 404); a released key stays spent.
 *   5. Two concurrent increases of 100 with 150 available: exactly one wins.
 *   6. `preview` of an added 300 plan quotes requirement 400 and 150 still
 *      needed, and writes nothing; an unknown item to end answers 404.
 *   7. A postpaid account answers 409 `billing.reservation.not_prepaid`; in
 *      `off` mode an increase answers 409 `billing.reservation.mode_off` and
 *      the funding read is empty.
 *
 * Serial: the funding mode is organization-wide; teardown restores it.
 *
 * Parallel workers: the spec holds the organization settings lock
 * (`orgSettingsLock.ts`) from before it remembers the settings until after
 * it restores them, so other workers neither see nor restore its values.
 */

test.describe.serial('TC-BILL-016: wallet reservation (UC-B2)', () => {
  let token = ''
  let saved: Json | null = null
  let accountId = ''
  const accounts: string[] = []
  const tag = uniq()
  const increase = (amount: number, idempotencyKey: string, request: Parameters<typeof call>[0]) =>
    call(request, token, 'POST', `/api/billing/accounts/${accountId}/reservation/increase`, { amount, reason: 'TC-BILL-016 upgrade', idempotencyKey })
  const release = (idempotencyKey: string, request: Parameters<typeof call>[0]) =>
    call(request, token, 'POST', `/api/billing/accounts/${accountId}/reservation/release-increase`, { idempotencyKey })

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberSettings(request, token)
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreSettings(request, token, saved)
      for (const id of accounts) await deleteAccount(request, token, id)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('the funding read shows total, reserved, available and shortfall', async ({ request }) => {
    await putSettings(request, token, { prepaidFundingMode: 'reserve' })
    accountId = await createAccount(request, token, { name: `TC-BILL-016 ${tag}`, nextBillDate: '2027-01-05', billCycleDay: '5' })
    accounts.push(accountId)
    await createItem(request, token, serviceItem(accountId, 100))
    const paid = await walletPayment(request, token, { accountId, amount: 250, receivedAt: '2026-12-05', externalReference: `TC16-${tag}` })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)

    const view = await funding(request, token, accountId)
    expect(view).toMatchObject({ mode: 'reserve', state: 'funded', amountNeeded: '0.0000' })
    expect(view.reservation).toEqual({
      total: '250.0000',
      requirement: '100.0000',
      reserved: '100.0000',
      available: '150.0000',
      shortfall: '0.0000',
      periodStart: '2026-12-05',
      periodEnd: '2027-01-04',
      status: 'open',
    })
  })

  test('increase, idempotent replay and key conflict', async ({ request }) => {
    const first = await increase(100, `k1-${tag}`, request)
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(first.body).toMatchObject({ requirement: '200.0000', reserved: '200.0000', available: '50.0000', shortfall: '0.0000', replayed: false, released: false })

    const replay = await increase(100, `k1-${tag}`, request)
    expect(replay.status, JSON.stringify(replay.body)).toBe(200)
    expect(replay.body).toMatchObject({ reserved: '200.0000', available: '50.0000', replayed: true })

    const otherAmount = await increase(60, `k1-${tag}`, request)
    expect(otherAmount.status, JSON.stringify(otherAmount.body)).toBe(409)
    expect(otherAmount.body.code).toBe('billing.reservation.key_conflict')
  })

  test('insufficient funds answers 409 with the shortfall and changes nothing', async ({ request }) => {
    const refused = await increase(80, `k2-${tag}`, request)
    expect(refused.status, JSON.stringify(refused.body)).toBe(409)
    expect(refused.body).toMatchObject({
      code: 'billing.reservation.insufficient_funds',
      shortfall: '30.0000',
      reserved: '200.0000',
      available: '50.0000',
    })
    const view = await funding(request, token, accountId)
    expect(view.reservation).toMatchObject({ requirement: '200.0000', reserved: '200.0000', available: '50.0000' })
  })

  test('release-increase undoes an increase exactly once', async ({ request }) => {
    const released = await release(`k1-${tag}`, request)
    expect(released.status, JSON.stringify(released.body)).toBe(200)
    expect(released.body).toMatchObject({ requirement: '100.0000', reserved: '100.0000', available: '150.0000', replayed: false, released: true })

    const again = await release(`k1-${tag}`, request)
    expect(again.status, JSON.stringify(again.body)).toBe(200)
    expect(again.body).toMatchObject({ reserved: '100.0000', replayed: true, released: true })

    // A released key stays spent: reusing it replays and reserves nothing.
    const reused = await increase(100, `k1-${tag}`, request)
    expect(reused.body).toMatchObject({ reserved: '100.0000', replayed: true, released: true })

    const unknown = await release(`nope-${tag}`, request)
    expect(unknown.status, JSON.stringify(unknown.body)).toBe(404)
    expect(unknown.body.code).toBe('billing.reservation.increase_missing')
  })

  test('two concurrent increases that together exceed available: exactly one succeeds', async ({ request }) => {
    const [a, b] = await Promise.all([increase(100, `c1-${tag}`, request), increase(100, `c2-${tag}`, request)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const view = await funding(request, token, accountId)
    expect(view.reservation).toMatchObject({ requirement: '200.0000', reserved: '200.0000', available: '50.0000' })
    const winner = a.status === 200 ? `c1-${tag}` : `c2-${tag}`
    expect((await release(winner, request)).status).toBe(200)
  })

  test('preview quotes a change and writes nothing', async ({ request }) => {
    const before = await funding(request, token, accountId)
    const preview = await call(request, token, 'POST', `/api/billing/accounts/${accountId}/reservation/preview`, {
      addItems: [{ type: 'recurring', billStartDate: '2026-12-05', rateJson: { unit_price: 300 }, taxRate: 0, chargeTiming: 'in_arrears' }],
    })
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    expect(preview.body).toMatchObject({
      periodStart: '2026-12-05',
      periodEnd: '2027-01-04',
      requirement: '400.0000',
      requirementIncrease: '300.0000',
      reserved: '100.0000',
      available: '150.0000',
      total: '250.0000',
      amountNeeded: '150.0000',
    })
    expect(await funding(request, token, accountId)).toEqual(before)

    const missing = await call(request, token, 'POST', `/api/billing/accounts/${accountId}/reservation/preview`, {
      endItems: [{ itemId: '00000000-0000-4000-8000-000000000000', endDate: '2026-12-20' }],
    })
    expect(missing.status, JSON.stringify(missing.body)).toBe(404)
    expect(missing.body.code).toBe('billing.reservation.item_missing')
  })

  test('postpaid accounts and off mode are refused', async ({ request }) => {
    const postpaid = await createAccount(request, token, {
      name: `TC-BILL-016 postpaid ${tag}`,
      nextBillDate: '2027-01-01',
      billCycleDay: '1',
      billingMode: 'postpaid',
    })
    accounts.push(postpaid)
    const notPrepaid = await call(request, token, 'POST', `/api/billing/accounts/${postpaid}/reservation/increase`, {
      amount: 1,
      reason: 'TC-BILL-016',
      idempotencyKey: `pp-${tag}`,
    })
    expect(notPrepaid.status, JSON.stringify(notPrepaid.body)).toBe(409)
    expect(notPrepaid.body.code).toBe('billing.reservation.not_prepaid')

    await putSettings(request, token, { prepaidFundingMode: 'off' })
    const off = await increase(1, `off-${tag}`, request)
    expect(off.status, JSON.stringify(off.body)).toBe(409)
    expect(off.body.code).toBe('billing.reservation.mode_off')
    expect(await funding(request, token, accountId)).toMatchObject({ mode: 'off', state: null, reservation: null, amountNeeded: null })
  })
})
