import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'

/**
 * Shared fixtures of the funded prepaid integration tests (spec
 * `2026-12-10-billing-prepaid-funding-lifecycle.md`, TC-BILL-014 to 019).
 *
 * Every test creates its own accounts with unique names and payment
 * references, so the suite can run again on the same database. Settings are
 * organization-wide: `rememberSettings` reads the current values and
 * `restoreSettings` writes them back in teardown, both while the spec holds
 * the organization settings lock (`orgSettingsLock.ts`), so parallel
 * workers neither see each other's settings nor restore a stale copy.
 */

export type Json = Record<string, unknown>

export const uniq = (): string => Date.now().toString(36) + Math.random().toString(36).slice(2, 6)

export async function call(
  request: APIRequestContext,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  data?: Json,
): Promise<{ status: number; body: Json }> {
  const res = await apiRequest(request, method, path, { token, ...(data ? { data } : {}) })
  return { status: res.status(), body: (await res.json().catch(() => ({}))) as Json }
}

export type AccountInput = {
  name: string
  nextBillDate: string
  billCycleDay: string
  billingMode?: 'prepaid' | 'postpaid'
  renewalGraceDays?: number
  installationGraceDays?: number
}

export async function createAccount(request: APIRequestContext, token: string, input: AccountInput): Promise<string> {
  const res = await call(request, token, 'POST', '/api/billing/accounts', {
    customerId: `cust-${uniq()}`,
    name: input.name,
    currencyCode: 'EUR',
    billCycle: 'monthly',
    billCycleDay: input.billCycleDay,
    invoiceEmail: `inv-${uniq()}@example.com`,
    invoiceLanguage: 'en',
    nextBillDate: input.nextBillDate,
    billingMode: input.billingMode ?? 'prepaid',
    ...(input.renewalGraceDays !== undefined ? { renewalGraceDays: input.renewalGraceDays } : {}),
    ...(input.installationGraceDays !== undefined ? { installationGraceDays: input.installationGraceDays } : {}),
    invoiceAddress: { line1: 'ul. Testowa 1', city: 'Warszawa', postal_code: '00-001', country: 'PL' },
  })
  expect(res.status, `POST account: ${JSON.stringify(res.body)}`).toBe(201)
  return res.body.id as string
}

export async function createItem(request: APIRequestContext, token: string, data: Json): Promise<string> {
  const res = await call(request, token, 'POST', '/api/billing/items', data)
  expect(res.status, `POST item: ${JSON.stringify(res.body)}`).toBe(200)
  return res.body.id as string
}

/** The reference service of the spec: 59,900.00 gross a month, in arrears, no VAT, from 5 Dec. */
export function serviceItem(accountId: string, unitPrice = 59900): Json {
  return {
    billAccountId: accountId,
    type: 'recurring',
    billStartDate: '2026-12-05',
    description: 'Internet 300',
    rateJson: { unit_price: unitPrice },
    taxRate: 0,
    priceBasis: 'gross',
    chargeTiming: 'in_arrears',
  }
}

export type WalletPaymentInput = {
  accountId: string
  amount: number
  receivedAt: string
  externalReference?: string
  method?: string
}

export function walletPayment(request: APIRequestContext, token: string, input: WalletPaymentInput) {
  return call(request, token, 'POST', '/api/billing/wallet-payments', {
    accountId: input.accountId,
    amount: input.amount,
    currencyCode: 'EUR',
    receivedAt: input.receivedAt,
    method: input.method ?? 'cash',
    externalReference: input.externalReference,
  })
}

export type Cycle = { bill_date: string; status: string; total_debit?: string; invoice_id?: string | null }

/**
 * `POST /api/billing/runs`. A Bill Run holds a tenant-wide lock, so a run
 * started while another worker's run is in progress answers 409
 * `billing.run.lock_busy` by design; that answer is retried for a while,
 * every other answer is returned as is.
 */
export async function postRun(request: APIRequestContext, token: string, data: Json): Promise<{ status: number; body: Json }> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const res = await call(request, token, 'POST', '/api/billing/runs', data)
    if (res.status !== 409 || res.body.code !== 'billing.run.lock_busy' || Date.now() > deadline) return res
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/** A real Bill Run scoped to one account; returns that account's closed cycles. */
export async function realRun(request: APIRequestContext, token: string, accountId: string, asOfDate: string): Promise<Cycle[]> {
  const run = await postRun(request, token, { mode: 'real', asOfDate, scopedAccountIds: [accountId] })
  expect(run.status, `POST run: ${JSON.stringify(run.body)}`).toBe(201)
  const outcomes = await call(request, token, 'GET', `/api/billing/run-outcomes?billRunId=${run.body.billRunId as string}`)
  const rows = (outcomes.body.items ?? []) as Array<{ bill_account_id: string; cycles: Cycle[] | null }>
  return rows.find((row) => row.bill_account_id === accountId)?.cycles ?? []
}

export async function funding(request: APIRequestContext, token: string, accountId: string): Promise<Json> {
  const res = await call(request, token, 'GET', `/api/billing/accounts/${accountId}/funding`)
  expect(res.status, `GET funding: ${JSON.stringify(res.body)}`).toBe(200)
  return res.body
}

export async function balance(request: APIRequestContext, token: string, accountId: string): Promise<string> {
  const res = await call(request, token, 'GET', `/api/billing/accounts/${accountId}/balance`)
  expect(res.status, `GET balance: ${JSON.stringify(res.body)}`).toBe(200)
  return res.body.balance as string
}

export type Txn = {
  id: string
  type: string
  amount: string
  source_ref: string | null
  invoice_id?: string | null
  description: string | null
  metadata: Json | null
}

export async function transactions(request: APIRequestContext, token: string, accountId: string): Promise<Txn[]> {
  const res = await call(request, token, 'GET', `/api/billing/transactions?billAccountId=${accountId}&pageSize=100`)
  return (res.body.items ?? []) as Txn[]
}

/**
 * Reads an account row through the `search` filter (unique name), not
 * `?id=` (see the known CI flake in TC-BILL-001).
 */
export async function accountRow(request: APIRequestContext, token: string, name: string): Promise<Json> {
  const res = await call(request, token, 'GET', `/api/billing/accounts?search=${encodeURIComponent(name)}&pageSize=5`)
  const rows = (res.body.items ?? []) as Json[]
  const row = rows.find((candidate) => candidate.name === name)
  expect(row, `account ${name} not found`).toBeTruthy()
  return row as Json
}

export async function putSettings(request: APIRequestContext, token: string, data: Json): Promise<Json> {
  const res = await call(request, token, 'PUT', '/api/billing/settings', data)
  expect(res.status, `PUT settings: ${JSON.stringify(res.body)}`).toBe(200)
  return res.body
}

/**
 * The settings fields the funded prepaid tests change. `taxCategories` is
 * restored by TC-BILL-015 itself: removing a code still set on an item is
 * refused (409), which would fail this whole PUT.
 */
const FUNDING_FIELDS = [
  'prepaidFundingMode',
  'prepaidCloseDocument',
  'prepaidTaxPoint',
  'allowFutureProcessingDates',
  'unfundedDaysPolicy',
  'defaultRenewalGraceDays',
  'defaultInstallationGraceDays',
] as const

export async function rememberSettings(request: APIRequestContext, token: string): Promise<Json> {
  const res = await call(request, token, 'GET', '/api/billing/settings')
  expect(res.status, `GET settings: ${JSON.stringify(res.body)}`).toBe(200)
  const settings = res.body.settings as Json
  return Object.fromEntries(FUNDING_FIELDS.map((field) => [field, settings[field]]))
}

/** Writes the remembered values back in one PUT (close document and tax point are validated together). */
export async function restoreSettings(request: APIRequestContext, token: string, saved: Json | null): Promise<void> {
  if (!saved) return
  await call(request, token, 'PUT', '/api/billing/settings', saved)
}

export async function deleteAccount(request: APIRequestContext, token: string, id: string): Promise<void> {
  await call(request, token, 'DELETE', '/api/billing/accounts', { id }).catch(() => undefined)
}
