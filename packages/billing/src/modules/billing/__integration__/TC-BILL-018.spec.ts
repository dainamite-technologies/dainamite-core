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
  uniq,
  walletPayment,
  type Json,
} from './prepaidFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'

/**
 * TC-BILL-018: Funding state - renewal grace, funding check, restore (UC-B3)
 * Category: BILL - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (Phase 5, rules 11 to 17, BD4, BD8, BD9)
 *
 * Accounts with a 100 / month plan in arrears from 5 Dec, 100 in the wallet,
 * first close 5 Jan (the close takes the whole wallet, the next period is
 * unfunded). Processing dates in January need `allowFutureProcessingDates`.
 *   1. Without the flag a funding check as of a future day answers 422
 *      `billing.processing_date.future_not_allowed`.
 *   2. Renewal grace of 3 days: the 5 Jan close leaves the account in
 *      `grace` until 7 Jan (the bill date is the first day), unfunded from 5 Jan, shortfall 100. A payment
 *      on 6 Jan restores it (`funded`) and keeps the bill date (5 Feb).
 *   3. The 7 Jan check does nothing; the 8 Jan check lapses the account
 *      (decision date 8 Jan = graceUntil + 1); a second check emits and
 *      changes nothing (`checked: 0`); a payment dated before the decision
 *      answers 422 `billing.funding.date_before_decision`.
 *   4. Zero grace days: `graceUntil` = the bill date, the 6 Jan check lapses.
 *   5. First activation (rule 13, BD4): a never closed account with no
 *      money gets installation grace from the item start (2 days: 2 and
 *      3 Jan) at the first check, and lapses at the check after it.
 *   6. A backdated activation whose grace already passed (first check on
 *      10 Jan) starts and ends its grace in that check: `lapsed`, decision
 *      date 4 Jan (graceUntil + 1); a rerun changes nothing.
 *
 * Events (`billing.account.funding_*`) are emitted after commit; the API
 * exposes no event log, so the test pins their effects (state, dates,
 * counts of the check) instead.
 *
 * Serial: funding mode and the future-dates flag are organization-wide;
 * teardown restores them.
 *
 * Parallel workers: the spec holds the organization settings lock
 * (`orgSettingsLock.ts`) from before it remembers the settings until after
 * it restores them, so other workers neither see nor restore its values.
 */

async function graceAccount(request: APIRequestContext, token: string, name: string, renewalGraceDays: number): Promise<string> {
  const accountId = await createAccount(request, token, { name, nextBillDate: '2027-01-05', billCycleDay: '5', renewalGraceDays })
  await createItem(request, token, serviceItem(accountId, 100))
  const paid = await walletPayment(request, token, { accountId, amount: 100, receivedAt: '2026-12-05', externalReference: `TC18-${uniq()}` })
  expect(paid.status, JSON.stringify(paid.body)).toBe(200)
  const cycles = await realRun(request, token, accountId, '2027-01-05')
  expect(cycles.map((cycle) => [cycle.bill_date, cycle.status])).toEqual([['2027-01-05', 'charged']])
  return accountId
}

test.describe.serial('TC-BILL-018: funding state (UC-B3)', () => {
  let token = ''
  let saved: Json | null = null
  const accounts: string[] = []
  const tag = uniq()
  let lapsing = ''
  const check = (request: APIRequestContext, asOfDate: string, accountIds: string[]) =>
    call(request, token, 'POST', '/api/billing/funding-check', { asOfDate, accountIds })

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

  test('a future funding check needs allowFutureProcessingDates', async ({ request }) => {
    await putSettings(request, token, {
      prepaidFundingMode: 'reserve',
      prepaidCloseDocument: 'statement',
      allowFutureProcessingDates: false,
      defaultRenewalGraceDays: 0,
      defaultInstallationGraceDays: 0,
    })
    const refused = await call(request, token, 'POST', '/api/billing/funding-check', { asOfDate: '2099-01-01', accountIds: [] })
    expect(refused.status, JSON.stringify(refused.body)).toBe(422)
    expect(refused.body.code).toBe('billing.processing_date.future_not_allowed')
    await putSettings(request, token, { allowFutureProcessingDates: true })
  })

  test('renewal grace at close; a payment in grace restores and keeps the bill date', async ({ request }) => {
    const name = `TC-BILL-018 restore ${tag}`
    const accountId = await graceAccount(request, token, name, 3)
    accounts.push(accountId)

    const view = await funding(request, token, accountId)
    expect(view).toMatchObject({ state: 'grace', graceUntil: '2027-01-07', unfundedFrom: '2027-01-05', lastDecisionDate: '2027-01-05', amountNeeded: '100.0000' })
    expect(view.reservation).toMatchObject({ periodStart: '2027-01-05', periodEnd: '2027-02-04', requirement: '100.0000', reserved: '0.0000', shortfall: '100.0000' })

    const paid = await walletPayment(request, token, { accountId, amount: 100, receivedAt: '2027-01-06', externalReference: `TC18-restore-${tag}` })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    expect(paid.body.funding).toMatchObject({ state: 'funded' })
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'funded', lastDecisionDate: '2027-01-06', amountNeeded: '0.0000' })
    expect(await accountRow(request, token, name)).toMatchObject({ bill_cycle_day: '5', next_bill_date: '2027-02-05' })
  })

  test('the funding check lapses the account the day after grace, once', async ({ request }) => {
    lapsing = await graceAccount(request, token, `TC-BILL-018 lapse ${tag}`, 3)
    accounts.push(lapsing)

    const inGrace = await check(request, '2027-01-07', [lapsing])
    expect(inGrace.status, JSON.stringify(inGrace.body)).toBe(200)
    expect(inGrace.body).toMatchObject({ mode: 'reserve', checked: 1, lapsed: 0 })
    expect((await funding(request, token, lapsing)).state).toBe('grace')

    const lapsed = await check(request, '2027-01-08', [lapsing])
    expect(lapsed.body).toMatchObject({ checked: 1, lapsed: 1, failed: 0 })
    expect(await funding(request, token, lapsing)).toMatchObject({
      state: 'lapsed',
      graceUntil: '2027-01-07',
      unfundedFrom: '2027-01-05',
      lastDecisionDate: '2027-01-08',
    })

    const again = await check(request, '2027-01-08', [lapsing])
    expect(again.body).toMatchObject({ checked: 0, lapsed: 0 })

    const backdated = await walletPayment(request, token, { accountId: lapsing, amount: 5, receivedAt: '2027-01-07', externalReference: `TC18-late-${tag}` })
    expect(backdated.status, JSON.stringify(backdated.body)).toBe(422)
    expect(backdated.body.code).toBe('billing.funding.date_before_decision')
  })

  test('zero grace days: grace until the bill date, lapsed the next day', async ({ request }) => {
    const accountId = await graceAccount(request, token, `TC-BILL-018 zero ${tag}`, 0)
    accounts.push(accountId)
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'grace', graceUntil: '2027-01-05', unfundedFrom: '2027-01-05' })
    expect((await check(request, '2027-01-06', [accountId])).body).toMatchObject({ lapsed: 1 })
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'lapsed', lastDecisionDate: '2027-01-06' })
  })

  test('first activation: installation grace from the item start, then lapse', async ({ request }) => {
    const accountId = await createAccount(request, token, {
      name: `TC-BILL-018 install ${tag}`,
      nextBillDate: '2027-02-02',
      billCycleDay: '2',
      installationGraceDays: 2,
    })
    accounts.push(accountId)
    await createItem(request, token, { ...serviceItem(accountId, 100), billStartDate: '2027-01-02' })
    expect((await funding(request, token, accountId)).state).toBeNull() // unfunded, no decision yet

    // Before the item starts nothing is decided.
    expect((await check(request, '2027-01-01', [accountId])).body).toMatchObject({ checked: 0, graceStarted: 0 })
    expect((await check(request, '2027-01-03', [accountId])).body).toMatchObject({ checked: 1, graceStarted: 1, lapsed: 0 })
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'grace', graceUntil: '2027-01-03', unfundedFrom: '2027-01-02' })
    expect((await check(request, '2027-01-04', [accountId])).body).toMatchObject({ checked: 1, lapsed: 1 })
    expect(await funding(request, token, accountId)).toMatchObject({ state: 'lapsed', lastDecisionDate: '2027-01-04' })
  })

  test('a backdated activation whose grace has passed lapses at the first check that sees it (BD4)', async ({ request }) => {
    const accountId = await createAccount(request, token, {
      name: `TC-BILL-018 backdated ${tag}`,
      nextBillDate: '2027-02-02',
      billCycleDay: '2',
      installationGraceDays: 2,
    })
    accounts.push(accountId)
    await createItem(request, token, { ...serviceItem(accountId, 100), billStartDate: '2027-01-02' })

    expect((await check(request, '2027-01-10', [accountId])).body).toMatchObject({ checked: 1, graceStarted: 1, lapsed: 1 })
    expect(await funding(request, token, accountId)).toMatchObject({
      state: 'lapsed',
      graceUntil: '2027-01-03',
      unfundedFrom: '2027-01-02',
      lastDecisionDate: '2027-01-04',
    })
    expect((await check(request, '2027-01-10', [accountId])).body).toMatchObject({ checked: 0, lapsed: 0 })
  })
})
