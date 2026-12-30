/**
 * The "Billing account" card on the CPQ subscription page (spec
 * 2026-12-15-walix-iteration-2-feedback, K1): what one billing account shows,
 * built from two reads that load independently (`.ai/lessons/billing.md`):
 *
 * - the account list row, `GET /api/billing/accounts?id=<id>&pageSize=1`
 *   (snake_case: name, is_active, billing_mode, currency_code, next_bill_date,
 *   balance_due, overdue_amount; on newer billing also funding_state,
 *   grace_until, shortfall);
 * - the account summary, `GET /api/billing/accounts/{id}/summary`
 *   (open_amount, overdue_amount, overdue_count, next_bill_date,
 *   last_invoice, prepaid).
 *
 * A lapsed account adds `GET /api/billing/accounts/{id}/funding`: what
 * reactivates it also covers the charged grace days, so it is more than the
 * row's `shortfall` (Walix iteration 6).
 *
 * Either may be missing (failed read, older billing): the model keeps what
 * the other one gives. Pure, so the mapping is unit tested without React.
 */
import { billingAccountHref, type SubscriptionBillingAccount } from './subscriptionBillingAccounts'

export type BillingAccountMode = 'prepaid' | 'postpaid'
export type BillingAccountFundingState = 'funded' | 'grace' | 'lapsed'
export type BillingAccountBalanceStatus = 'ok' | 'low' | 'exhausted'
export type BillingAccountCardTagVariant = 'default' | 'success' | 'warning' | 'error' | 'neutral'

export type BillingAccountCardModel = {
  id: string
  /** Account name from the account read, else from the billing items; null = unknown. */
  name: string | null
  href: string
  mode: BillingAccountMode | null
  active: boolean | null
  /** `not_started` and unknown states are left out: nothing to tell the operator yet. */
  fundingState: BillingAccountFundingState | null
  currency: string | null
  /** Prepaid only: the wallet balance and its status. */
  balance: { amount: string; status: BillingAccountBalanceStatus | null } | null
  /** Postpaid only: open receivables. */
  balanceDue: string | null
  /** Shown for postpaid always, for prepaid only when something is overdue. */
  overdue: { amount: string; count: number | null; late: boolean } | null
  /** Only when greater than zero; null for a lapsed account whose funding was read (`toReactivate`). */
  shortfall: string | null
  /** Lapsed accounts only: the payment that reactivates the account. */
  toReactivate: string | null
  graceUntil: string | null
  nextBillDate: string | null
  lastInvoice: { id: string; number: string; href: string } | null
  /** False when neither the account row nor the summary loaded. */
  detailsLoaded: boolean
}

type Json = Record<string, unknown>

function asObject(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
}

function text(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() ? value.trim() : null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function amount(value: unknown): string | null {
  const raw = text(value)
  if (raw === null) return null
  return Number.isFinite(Number(raw)) ? raw : null
}

function count(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN
  return Number.isFinite(n) ? Math.trunc(n) : null
}

/** `yyyy-MM-dd` from a date or timestamp string, or null. */
export function toBillingDay(value: unknown): string | null {
  const raw = text(value)
  if (!raw) return null
  const day = raw.slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null
}

function modeOf(value: unknown): BillingAccountMode | null {
  return value === 'prepaid' || value === 'postpaid' ? value : null
}

function fundingStateOf(value: unknown): BillingAccountFundingState | null {
  return value === 'funded' || value === 'grace' || value === 'lapsed' ? value : null
}

function balanceStatusOf(value: unknown): BillingAccountBalanceStatus | null {
  return value === 'ok' || value === 'low' || value === 'exhausted' ? value : null
}

/** The account row from `GET /api/billing/accounts?id=` (its first item), or null. */
export function accountRowOf(listResult: unknown): Json | null {
  const items = asObject(listResult)?.items
  return Array.isArray(items) ? asObject(items[0]) : null
}

/** Whether the card needs the funding read of this account row. */
export function needsFundingRead(row: unknown): boolean {
  return fundingStateOf(asObject(row)?.funding_state) === 'lapsed'
}

export function buildBillingAccountCard(input: {
  account: SubscriptionBillingAccount
  row: unknown
  summary: unknown
  /** Lapsed accounts only; null when not read or not allowed. */
  funding?: unknown
}): BillingAccountCardModel {
  const row = asObject(input.row)
  const summary = asObject(input.summary)
  const prepaid = asObject(summary?.prepaid)
  const mode = modeOf(summary?.billing_mode) ?? modeOf(row?.billing_mode) ?? (prepaid ? 'prepaid' : null)
  const currency = text(summary?.currency_code) ?? text(row?.currency_code)

  const prepaidBalance = mode === 'prepaid' ? amount(prepaid?.balance) : null
  const balanceDue = mode === 'prepaid' ? null : amount(summary?.open_amount) ?? amount(row?.balance_due)

  const overdueAmount = amount(summary?.overdue_amount) ?? amount(row?.overdue_amount)
  const late = overdueAmount !== null && Number(overdueAmount) > 0
  const showOverdue = mode !== 'prepaid' || late

  const shortfall = amount(row?.shortfall)
  const fundingState = fundingStateOf(row?.funding_state)
  const amountNeeded = fundingState === 'lapsed' ? amount(asObject(input.funding)?.amountNeeded) : null
  const toReactivate = amountNeeded !== null && Number(amountNeeded) > 0 ? amountNeeded : null

  const invoice = asObject(summary?.last_invoice)
  const invoiceId = text(invoice?.id)
  const invoiceNumber = text(invoice?.number)

  return {
    id: input.account.id,
    name: text(row?.name) ?? input.account.name,
    href: billingAccountHref(input.account.id),
    mode,
    active: typeof row?.is_active === 'boolean' ? row.is_active : null,
    fundingState,
    currency,
    balance: prepaidBalance !== null ? { amount: prepaidBalance, status: balanceStatusOf(prepaid?.balance_status) } : null,
    balanceDue,
    overdue: showOverdue && overdueAmount !== null ? { amount: overdueAmount, count: count(summary?.overdue_count), late } : null,
    shortfall: amountNeeded === null && shortfall !== null && Number(shortfall) > 0 ? shortfall : null,
    toReactivate,
    graceUntil: toBillingDay(row?.grace_until),
    nextBillDate: toBillingDay(summary?.next_bill_date) ?? toBillingDay(row?.next_bill_date),
    lastInvoice:
      invoiceId && invoiceNumber
        ? { id: invoiceId, number: invoiceNumber, href: `/backend/billing/invoices/${encodeURIComponent(invoiceId)}` }
        : null,
    detailsLoaded: row !== null || summary !== null,
  }
}

export function fundingStateVariant(state: BillingAccountFundingState): BillingAccountCardTagVariant {
  if (state === 'lapsed') return 'error'
  if (state === 'grace') return 'warning'
  return 'success'
}

export function balanceStatusVariant(status: BillingAccountBalanceStatus): BillingAccountCardTagVariant {
  if (status === 'exhausted') return 'error'
  if (status === 'low') return 'warning'
  return 'success'
}

/**
 * The number format of the host page: the CPQ subscription page writes every
 * amount (MRC, NRC, item prices) with `Intl.NumberFormat('en-US', { style:
 * 'currency', currency })` whatever the UI language, so the card does the
 * same and the page never mixes `COP 79,900` with `115.081 COP`. Kept here
 * (not imported from CPQ's internal lib). Change both together.
 */
export const HOST_PAGE_MONEY_LOCALE = 'en-US'

/** An amount with its currency as the CPQ subscription page shows money; `-` when empty. */
export function formatAccountMoney(value: string | null | undefined, currency: string | null | undefined): string {
  if (value === null || value === undefined) return '-'
  const n = Number.parseFloat(value)
  if (!Number.isFinite(n)) return value
  try {
    return currency
      ? new Intl.NumberFormat(HOST_PAGE_MONEY_LOCALE, { style: 'currency', currency }).format(n)
      : new Intl.NumberFormat(HOST_PAGE_MONEY_LOCALE, { maximumFractionDigits: 6 }).format(n)
  } catch {
    return currency ? `${value} ${currency}` : value
  }
}
