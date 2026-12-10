import { test, expect, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { ensureSellerSettings } from './sellerSettings'
import {
  balance,
  call,
  createAccount,
  createItem,
  deleteAccount,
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
 * TC-BILL-017: Invoice at prepaid close, settled from the wallet (UC-B1)
 * Category: BILL - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (Phase 4, rules 6 to 10, BD7, A1, As-built notes)
 *
 * The spec's reference close: 59,900.00 service (0 %) + 20,000.00
 * installation (19 % included, VAT 3,193.28), first close on 5 Jan.
 *   1. `invoice` needs VAT at consumption: 422
 *      `billing.settings.error.close_document_needs_consumption` otherwise.
 *   2. A real Bill Run writes the draft in the chunk and posts it after the
 *      commit: one posted invoice of 79,900.00 dated at the bill date
 *      (`INV/2027/01/...`), status `paid`, with a VAT summary by rate. ONE
 *      wallet debit (`type: invoice`, `close-invoice-2027-01-05`) linked to
 *      the invoice, allocated to it as a `wallet` allocation; no per-line
 *      debits. A second run writes nothing more.
 *   3. With 30,000 in the wallet the same close leaves the invoice
 *      `partially_paid` with 49,900 open and the wallet at 0 (never negative).
 *      A wallet payment of 60,000 settles the open invoice first (49,900)
 *      and credits the rest (10,100) to the wallet.
 *   4. Top-ups in `invoice` mode write no fiscal receipt.
 *
 * Serial: the tax point and the close document are organization-wide;
 * teardown restores them. Posted invoices are immutable and stay.
 *
 * Parallel workers: the spec holds the organization settings lock
 * (`orgSettingsLock.ts`) from before it remembers the settings until after
 * it restores them, so other workers neither see nor restore its values.
 */

type Invoice = Json & { id: string; number: string; status: string; outstanding: string; paid_total: string }

async function invoices(request: APIRequestContext, token: string, accountId: string): Promise<Invoice[]> {
  const res = await call(request, token, 'GET', `/api/billing/invoices?billAccountId=${accountId}&pageSize=20`)
  return (res.body.items ?? []) as Invoice[]
}

async function closeAccount(request: APIRequestContext, token: string, name: string, wallet: number): Promise<string> {
  const accountId = await createAccount(request, token, { name, nextBillDate: '2027-01-05', billCycleDay: '5' })
  await createItem(request, token, serviceItem(accountId))
  await createItem(request, token, {
    billAccountId: accountId,
    type: 'one_time',
    billStartDate: '2026-12-05',
    description: 'Installation',
    rateJson: { amount: 20000 },
    taxRate: 19,
    priceBasis: 'gross',
  })
  const paid = await walletPayment(request, token, { accountId, amount: wallet, receivedAt: '2026-12-05', externalReference: `TC17-${uniq()}` })
  expect(paid.status, JSON.stringify(paid.body)).toBe(200)
  return accountId
}

test.describe.serial('TC-BILL-017: invoice at prepaid close (UC-B1)', () => {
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

  test('invoice mode needs VAT at consumption', async ({ request }) => {
    await putSettings(request, token, { prepaidCloseDocument: 'statement', prepaidTaxPoint: 'topup', prepaidFundingMode: 'off' })
    const refused = await call(request, token, 'PUT', '/api/billing/settings', { prepaidCloseDocument: 'invoice' })
    expect(refused.status, JSON.stringify(refused.body)).toBe(422)
    expect(refused.body.code).toBe('billing.settings.error.close_document_needs_consumption')
    await ensureSellerSettings(request, token)
    const body = await putSettings(request, token, { prepaidTaxPoint: 'consumption', prepaidCloseDocument: 'invoice' })
    expect(body.settings).toMatchObject({ prepaidTaxPoint: 'consumption', prepaidCloseDocument: 'invoice' })
  })

  test('the reference close: one posted invoice of 79,900.00 paid from the wallet', async ({ request }) => {
    const accountId = await closeAccount(request, token, `TC-BILL-017 paid ${tag}`, 79900)
    accounts.push(accountId)

    const cycles = await realRun(request, token, accountId, '2027-01-05')
    expect(cycles.map((cycle) => [cycle.bill_date, cycle.status])).toEqual([['2027-01-05', 'invoiced']])

    const [invoice, ...others] = await invoices(request, token, accountId)
    expect(others).toHaveLength(0) // no fiscal receipt for the top-up (BD7)
    expect(invoice).toMatchObject({
      document_type: 'invoice',
      status: 'paid',
      bill_date: '2027-01-05',
      issue_date: '2027-01-05',
      period_start: '2026-12-05',
      period_end: '2027-01-04',
      total_gross: '79900.0000',
      tax_total: '3193.2800',
      paid_total: '79900.0000',
      outstanding: '0.0000',
    })
    expect(invoice.number).toMatch(/^INV\/2027\/01\/\d+$/)

    const detail = await call(request, token, 'GET', `/api/billing/invoices/${invoice.id}`)
    expect(detail.body.vat_summary).toEqual([
      { rate: '19', net: '16806.7200', tax: '3193.2800', gross: '20000.0000' },
      { rate: '0', net: '59900.0000', tax: '0.0000', gross: '59900.0000' },
    ])
    expect(((detail.body.lines ?? []) as Json[]).map((line) => line.gross_amount).sort()).toEqual(['20000.0000', '59900.0000'])

    const ledger = await transactions(request, token, accountId)
    const debits = ledger.filter((txn) => txn.amount.startsWith('-'))
    expect(debits.map((txn) => [txn.type, txn.amount, txn.source_ref])).toEqual([['invoice', '-79900.0000', 'close-invoice-2027-01-05']])
    expect(debits[0].metadata).toMatchObject({ invoice_id: invoice.id, invoice_gross: '79900.0000', open_after_debit: '0.0000' })
    expect(debits[0].invoice_id).toBe(invoice.id)
    const allocations = (detail.body.allocations ?? []) as Json[]
    expect(allocations.map((row) => [row.source_type, row.source_id, row.amount])).toEqual([['wallet', debits[0].id, '79900.0000']])
    expect(await balance(request, token, accountId)).toBe('0.0000')

    // A second run: nothing is due any more, nothing is written.
    await realRun(request, token, accountId, '2027-01-05')
    expect(await invoices(request, token, accountId)).toHaveLength(1)
    expect((await transactions(request, token, accountId)).filter((txn) => txn.amount.startsWith('-'))).toHaveLength(1)
  })

  test('a short wallet leaves the invoice partially paid; a payment settles it first', async ({ request }) => {
    const accountId = await closeAccount(request, token, `TC-BILL-017 short ${tag}`, 30000)
    accounts.push(accountId)

    await realRun(request, token, accountId, '2027-01-05')
    const [invoice] = await invoices(request, token, accountId)
    expect(invoice).toMatchObject({ status: 'partially_paid', total_gross: '79900.0000', paid_total: '30000.0000', outstanding: '49900.0000' })
    const debit = (await transactions(request, token, accountId)).find((txn) => txn.type === 'invoice')
    expect(debit).toMatchObject({ amount: '-30000.0000', source_ref: 'close-invoice-2027-01-05' })
    expect(debit?.metadata).toMatchObject({ invoice_id: invoice.id, open_after_debit: '49900.0000' })
    expect(await balance(request, token, accountId)).toBe('0.0000')

    const paid = await walletPayment(request, token, { accountId, amount: 60000, receivedAt: '2026-12-06', externalReference: `TC17-pay-${tag}` })
    expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    expect(paid.body).toMatchObject({ status: 'converted_to_topup', allocatedAmount: '49900.0000', creditedAmount: '10100.0000', replayed: false })
    const [after] = await invoices(request, token, accountId)
    expect(after).toMatchObject({ id: invoice.id, status: 'paid', paid_total: '79900.0000', outstanding: '0.0000' })
    expect(await balance(request, token, accountId)).toBe('10100.0000')
    expect(await invoices(request, token, accountId)).toHaveLength(1) // still no receipt
  })
})
