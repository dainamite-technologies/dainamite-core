import { test, expect } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { balance, call, createAccount, deleteAccount, transactions, uniq, walletPayment } from './prepaidFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'

/**
 * TC-BILL-014: Wallet payment, one step and idempotent (UC-B5)
 * Category: BILL - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (Phase 1, rules 22 to 24, rule 17)
 *
 *   1. `POST /api/billing/wallet-payments` records the payment and credits the
 *      wallet in one call: status `converted_to_topup`, one top-up ledger row.
 *   2. The same (method, externalReference) with the same data is a replay:
 *      same payment id, `replayed: true`, the balance does not move.
 *   3. The same reference with another amount answers 409
 *      `billing.payment.reference_conflict` and writes nothing.
 *   4. `receivedAt` after today without `allowFutureProcessingDates` answers
 *      422 `billing.processing_date.future_not_allowed`.
 *   5. Without `externalReference` (optional since 2026-12-14) every call is
 *      a new payment: two equal calls credit twice, never a replay.
 *   6. A postpaid account is refused (409 `billing.payment.not_prepaid`); the
 *      postpaid route `POST /api/billing/payments` takes the same optional
 *      method + externalReference and replays the original (rule 24).
 *
 * Self-contained: own accounts (soft-deleted after), unique references. The
 * organization settings are not changed.
 *
 * It asserts the default settings (`off` funding mode, no future dates), so
 * it holds the organization settings lock (`orgSettingsLock.ts`) while
 * parallel workers switch them.
 */

test.describe('TC-BILL-014: wallet payment (UC-B5)', () => {
  let token = ''
  const accounts: string[] = []

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
  })

  test.afterAll(async ({ request }) => {
    try {
      for (const id of accounts) await deleteAccount(request, token, id)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('one step credit, replay, reference conflict and date bound', async ({ request }) => {
    const accountId = await createAccount(request, token, { name: `TC-BILL-014 wallet ${uniq()}`, nextBillDate: '2027-01-05', billCycleDay: '5' })
    accounts.push(accountId)
    const reference = `DEMO-DIG-${uniq()}`

    const first = await walletPayment(request, token, { accountId, amount: 59900, receivedAt: '2026-12-05', method: 'nequi', externalReference: reference })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(first.body).toMatchObject({ status: 'converted_to_topup', allocatedAmount: '0.0000', creditedAmount: '59900.0000', replayed: false })
    expect(first.body.funding).toBeUndefined() // `off` mode: no funding block
    expect(await balance(request, token, accountId)).toBe('59900.0000')
    const topups = (await transactions(request, token, accountId)).filter((txn) => txn.type === 'topup')
    expect(topups.map((txn) => txn.amount)).toEqual(['59900.0000'])
    expect(topups[0].metadata).toMatchObject({ payment_id: first.body.paymentId, provider_key: 'nequi', gateway_transaction_id: reference })

    const replay = await walletPayment(request, token, { accountId, amount: 59900, receivedAt: '2026-12-05', method: 'nequi', externalReference: reference })
    expect(replay.status, JSON.stringify(replay.body)).toBe(200)
    expect(replay.body).toMatchObject({ paymentId: first.body.paymentId, topupId: first.body.topupId, creditedAmount: '59900.0000', replayed: true })
    expect(await balance(request, token, accountId)).toBe('59900.0000')

    const conflict = await walletPayment(request, token, { accountId, amount: 60000, receivedAt: '2026-12-05', method: 'nequi', externalReference: reference })
    expect(conflict.status, JSON.stringify(conflict.body)).toBe(409)
    expect(conflict.body.code).toBe('billing.payment.reference_conflict')
    expect(await balance(request, token, accountId)).toBe('59900.0000')
    expect((await transactions(request, token, accountId)).filter((txn) => txn.type === 'topup')).toHaveLength(1)

    // The method is part of the key: the same reference under another method is another payment.
    const otherMethod = await walletPayment(request, token, { accountId, amount: 100, receivedAt: '2026-12-06', method: 'cash', externalReference: reference })
    expect(otherMethod.status, JSON.stringify(otherMethod.body)).toBe(200)
    expect(otherMethod.body.replayed).toBe(false)
    expect(await balance(request, token, accountId)).toBe('60000.0000')

    const future = await walletPayment(request, token, { accountId, amount: 10, receivedAt: '2099-01-01', externalReference: `FUT-${uniq()}` })
    expect(future.status, JSON.stringify(future.body)).toBe(422)
    expect(future.body.code).toBe('billing.processing_date.future_not_allowed')
  })

  test('without a reference every payment is recorded, never replayed', async ({ request }) => {
    const accountId = await createAccount(request, token, { name: `TC-BILL-014 no reference ${uniq()}`, nextBillDate: '2027-01-05', billCycleDay: '5' })
    accounts.push(accountId)

    const first = await walletPayment(request, token, { accountId, amount: 1000, receivedAt: '2026-12-05' })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(first.body).toMatchObject({ status: 'converted_to_topup', creditedAmount: '1000.0000', replayed: false })
    const second = await walletPayment(request, token, { accountId, amount: 1000, receivedAt: '2026-12-05' })
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    expect(second.body.replayed).toBe(false)
    expect(second.body.paymentId).not.toBe(first.body.paymentId)
    expect(await balance(request, token, accountId)).toBe('2000.0000')
  })

  test('postpaid accounts: refused on the wallet route, idempotent on the payments route', async ({ request }) => {
    const accountId = await createAccount(request, token, {
      name: `TC-BILL-014 postpaid ${uniq()}`,
      nextBillDate: '2027-01-01',
      billCycleDay: '1',
      billingMode: 'postpaid',
    })
    accounts.push(accountId)

    const refused = await walletPayment(request, token, { accountId, amount: 10, receivedAt: '2026-12-05', externalReference: `PP-${uniq()}` })
    expect(refused.status, JSON.stringify(refused.body)).toBe(409)
    expect(refused.body.code).toBe('billing.payment.not_prepaid')

    const reference = `BANK-${uniq()}`
    const payment = { receivedAt: '2026-12-05', amount: 25, currencyCode: 'EUR', billAccountId: accountId, method: 'bank_transfer', externalReference: reference }
    const first = await call(request, token, 'POST', '/api/billing/payments', payment)
    expect(first.status, JSON.stringify(first.body)).toBeLessThan(300)
    const again = await call(request, token, 'POST', '/api/billing/payments', payment)
    expect(again.status, JSON.stringify(again.body)).toBeLessThan(300)
    expect(again.body.paymentId).toBe(first.body.paymentId)
    const conflict = await call(request, token, 'POST', '/api/billing/payments', { ...payment, amount: 26 })
    expect(conflict.status, JSON.stringify(conflict.body)).toBe(409)
    expect(conflict.body.code).toBe('billing.payment.reference_conflict')
    const listed = await call(request, token, 'GET', `/api/billing/payments?billAccountId=${accountId}&pageSize=10`)
    expect(((listed.body.items ?? []) as unknown[]).length).toBe(1)
  })
})
