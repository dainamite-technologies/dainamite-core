import { test, expect, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  accountRow,
  call,
  createAccount,
  createItem,
  deleteAccount,
  funding,
  putSettings,
  realRun,
  rememberSettings,
  restoreSettings,
  serviceItem,
  transactions,
  uniq,
  walletPayment,
  type Json,
} from './prepaidFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'

/**
 * TC-BILL-019: Reactivation of a lapsed account on payment (UC-B4)
 * Category: BILL - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (Phase 6, rules 18 to 21, BD5, BD6, A5, Q4)
 *
 * The spec's worked numbers: bill day 5, 59,900.00 gross a month in
 * arrears, 0 renewal grace days. The 5 Jan close takes the whole wallet
 * (graceUntil 5 Jan, unfunded from 5 Jan) and the 6 Jan funding check
 * lapses the account. Then:
 *   - `waive`, paid on 11 Jan: 5 Jan was a grace day with the service on, so
 *     it is charged (1,932.26); 6 to 10 Jan are waived. 59,900 is not enough,
 *     1,932.26 more reactivates it: cycle day 11, next bill date 11 Feb,
 *     period 11 Jan to 10 Feb reserved; the 11 Feb close debits 61,832.26.
 *   - `charge`, paid on 6 Jan: 59,900 is not enough (1,932.26 still needed for the
 *     unfunded day); a second payment of 1,932.26 reactivates (available
 *     funds after the payment count, not the payment alone, BD5); the
 *     6 Feb close debits 61,832.26 with the unfunded day on its own
 *     labeled line (product decision Q4).
 * A replay of the reactivating payment changes nothing.
 *
 * Processing dates in January need `allowFutureProcessingDates` (BD8).
 * Serial: funding mode, policy and flag are organization-wide; teardown
 * restores them.
 *
 * Parallel workers: the spec holds the organization settings lock
 * (`orgSettingsLock.ts`) from before it remembers the settings until after
 * it restores them, so other workers neither see nor restore its values.
 */

const todayIso = () => new Date().toISOString().slice(0, 10)

/** 59,900 in the wallet, closed on 5 Jan, lapsed by the 6 Jan check. */
async function lapsedAccount(request: APIRequestContext, token: string, name: string): Promise<string> {
  const accountId = await createAccount(request, token, { name, nextBillDate: '2027-01-05', billCycleDay: '5', renewalGraceDays: 0 })
  await createItem(request, token, serviceItem(accountId))
  const paid = await walletPayment(request, token, { accountId, amount: 59900, receivedAt: '2026-12-05', externalReference: `TC19-${uniq()}` })
  expect(paid.status, JSON.stringify(paid.body)).toBe(200)
  expect((await realRun(request, token, accountId, '2027-01-05')).map((cycle) => [cycle.bill_date, cycle.status])).toEqual([['2027-01-05', 'charged']])
  const check = await call(request, token, 'POST', '/api/billing/funding-check', { asOfDate: '2027-01-06', accountIds: [accountId] })
  expect(check.body).toMatchObject({ lapsed: 1 })
  expect(await funding(request, token, accountId)).toMatchObject({
    state: 'lapsed',
    graceUntil: '2027-01-05',
    unfundedFrom: '2027-01-05',
    lastDecisionDate: '2027-01-06',
  })
  return accountId
}

test.describe.serial('TC-BILL-019: reactivation (UC-B4)', () => {
  let token = ''
  let saved: Json | null = null
  const accounts: string[] = []
  const tag = uniq()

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

  test('waive: the grace day is charged, the lapsed days are not (Walix iteration 6)', async ({ request }) => {
    await putSettings(request, token, {
      prepaidFundingMode: 'reserve',
      prepaidCloseDocument: 'statement',
      allowFutureProcessingDates: true,
      unfundedDaysPolicy: 'waive',
    })
    const name = `TC-BILL-019 waive ${tag}`
    const accountId = await lapsedAccount(request, token, name)
    accounts.push(accountId)

    // The quote is for today, or for the decision day when that is later
    // (demo dates); the worked numbers hold while 6 Jan 2027 is not past.
    if (todayIso() <= '2027-01-06') {
      expect((await funding(request, token, accountId)).reactivation).toMatchObject({
        reactivationDate: '2027-01-06',
        policy: 'waive',
        billCycleDay: '6',
        nextBillDate: '2027-02-06',
        periodStart: '2027-01-06',
        periodEnd: '2027-02-05',
        window: { from: '2027-01-05', to: '2027-01-05' },
        windows: [{ from: '2027-01-05', to: '2027-01-05', reason: 'unfunded_charged' }],
        requirement: '61832.2600',
        amountNeeded: '61832.2600',
      })
    }

    const reference = `TC19-waive-${tag}`
    const short = await walletPayment(request, token, { accountId, amount: 59900, receivedAt: '2027-01-11', externalReference: `${reference}-1` })
    expect(short.status, JSON.stringify(short.body)).toBe(200)
    expect(short.body.funding).toMatchObject({ state: 'lapsed' })
    const paid = await walletPayment(request, token, { accountId, amount: 1932.26, receivedAt: '2027-01-11', externalReference: reference })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    expect(paid.body.funding).toEqual({
      state: 'funded',
      graceUntil: null,
      unfundedFrom: null,
      reactivated: { restoredOn: '2027-01-11', billCycleDay: '11', nextBillDate: '2027-02-11' },
    })
    const view = await funding(request, token, accountId)
    expect(view).toMatchObject({ state: 'funded', lastDecisionDate: '2027-01-11', amountNeeded: '0.0000', reactivation: null })
    expect(view.reservation).toMatchObject({ periodStart: '2027-01-11', periodEnd: '2027-02-10', requirement: '61832.2600', reserved: '61832.2600', status: 'open' })
    expect(view.unfundedWindows).toEqual([
      { from: '2027-01-05', to: '2027-01-05', reason: 'unfunded_charged' },
      { from: '2027-01-06', to: '2027-01-10', reason: 'unfunded_waived' },
    ])
    expect(await accountRow(request, token, name)).toMatchObject({ bill_cycle_day: '11', next_bill_date: '2027-02-11', last_bill_date: '2027-01-10' })

    const replay = await walletPayment(request, token, { accountId, amount: 1932.26, receivedAt: '2027-01-11', externalReference: reference })
    expect(replay.body).toMatchObject({ paymentId: paid.body.paymentId, replayed: true })
    expect(replay.body.funding).toBeUndefined()

    const cycles = await realRun(request, token, accountId, '2027-02-11')
    expect(cycles.map((cycle) => [cycle.bill_date, cycle.status, cycle.total_debit])).toEqual([['2027-02-11', 'charged', '61832.2600']])
    const debits = (await transactions(request, token, accountId)).filter((txn) => txn.amount.startsWith('-'))
    const refs = debits.map((txn) => `${txn.amount} ${(txn.source_ref ?? '').replace(/^recurring-[0-9a-f-]{36}-/, '')}`).sort()
    expect(refs).toEqual([
      '-1932.2600 charge-2027-01-05-2027-01-05',
      '-59900.0000 charge-2026-12-05-2027-01-04',
      '-59900.0000 charge-2027-01-11-2027-02-10',
    ])
    expect(await accountRow(request, token, name)).toMatchObject({ bill_cycle_day: '11', next_bill_date: '2027-03-11' })
  })

  test('charge: the payment must cover the unfunded day too (61,832.26), billed on its own line', async ({ request }) => {
    await putSettings(request, token, { unfundedDaysPolicy: 'charge' })
    const accountId = await lapsedAccount(request, token, `TC-BILL-019 charge ${tag}`)
    accounts.push(accountId)

    const short = await walletPayment(request, token, { accountId, amount: 59900, receivedAt: '2027-01-06', externalReference: `TC19-charge-1-${tag}` })
    expect(short.status, JSON.stringify(short.body)).toBe(200)
    expect(short.body.funding).toMatchObject({ state: 'lapsed', amountNeeded: '1932.2600' })
    expect(short.body.funding).not.toHaveProperty('reactivated')

    const rest = await walletPayment(request, token, { accountId, amount: 1932.26, receivedAt: '2027-01-06', externalReference: `TC19-charge-2-${tag}` })
    expect(rest.status, JSON.stringify(rest.body)).toBe(200)
    expect(rest.body.funding).toMatchObject({
      state: 'funded',
      reactivated: { restoredOn: '2027-01-06', billCycleDay: '6', nextBillDate: '2027-02-06' },
    })
    const view = await funding(request, token, accountId)
    expect(view.reservation).toMatchObject({ periodStart: '2027-01-06', periodEnd: '2027-02-05', requirement: '61832.2600', reserved: '61832.2600' })
    expect(view.unfundedWindows).toEqual([{ from: '2027-01-05', to: '2027-01-05', reason: 'unfunded_charged' }])

    const cycles = await realRun(request, token, accountId, '2027-02-06')
    expect(cycles.map((cycle) => [cycle.bill_date, cycle.status, cycle.total_debit])).toEqual([['2027-02-06', 'charged', '61832.2600']])
    const debits = (await transactions(request, token, accountId)).filter((txn) => txn.amount.startsWith('-'))
    const unfundedLine = debits.find((txn) => (txn.source_ref ?? '').endsWith('-charge-2027-01-05-2027-01-05'))
    expect(unfundedLine).toMatchObject({ amount: '-1932.2600' })
    expect(unfundedLine?.description).toContain('Internet 300: Unfunded days, charged')
    expect(debits.find((txn) => (txn.source_ref ?? '').endsWith('-charge-2027-01-06-2027-02-05'))).toMatchObject({ amount: '-59900.0000' })
  })
})
