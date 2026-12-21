import type { EntityManager } from '@mikro-orm/postgresql'
import type { CustomerKind } from '../data/validators'
import { fetchAccountFinancials, financialsOrZero } from './accountFinancials'
import { fetchAccountFunding, fetchNeedsAttentionAmong } from './accountIssues'
import { fromUnits, toUnits } from './money'

/**
 * Billing summary of one customer over all its billing accounts (spec
 * 2026-12-15 iteration 3, B4; `GET /api/billing/customers/{id}/summary`).
 *
 * A fixed number of grouped queries, whatever the number of accounts. Deleted
 * accounts and test-run documents never count, so the counts equal the totals
 * of the invoice and payment lists filtered by the same customer. Amounts are
 * one row per currency, never added across currencies.
 */

export type CustomerCurrencyTotals = {
  currency_code: string
  /** Sum of the prepaid balances; null when no account in this currency is prepaid. */
  prepaid_balance: string | null
  balance_due: string
  overdue_amount: string
}

/**
 * Why one account needs attention (Walix iteration 4, item 3): the facts
 * behind the `needs_attention` count, so the tab says what the issue is.
 */
export type CustomerAttentionAccount = {
  account_id: string
  name: string
  currency_code: string
  /** `grace` or `lapsed`; null for other funding states. */
  funding_state: 'grace' | 'lapsed' | null
  /** Last day of the grace (a lapsed account lapsed the day after). */
  grace_until: string | null
  /** What the open reservation still lacks; null when nothing. */
  shortfall: string | null
  /** Live items suspended today. */
  suspended_items: number
  /** Overdue receivables; null when nothing. */
  overdue_amount: string | null
}

export type CustomerBillingSummary = {
  accounts: { total: number; active: number; needs_attention: number }
  /** The accounts counted in `needs_attention`: lapsed first, then grace, then by name. */
  attention: CustomerAttentionAccount[]
  totals: CustomerCurrencyTotals[]
  /** Null when the caller may not read invoices. */
  invoice_count: number | null
  /** Null when the caller may not read payments. */
  payment_count: number | null
}

export type CustomerSummaryOptions = {
  includeInvoices: boolean
  includePayments: boolean
  today?: Date
}

type AccountRow = { id: string; name: string; currency_code: string; billing_mode: string; is_active: boolean }
type CountRow = { total: number | string | null }

const CUSTOMER_ACCOUNTS_SQL = `SELECT id, name, currency_code, billing_mode, is_active
  FROM billing_accounts
  WHERE tenant_id = ? AND organization_id = ? AND customer_id = ? AND deleted_at IS NULL`

export const CUSTOMER_BALANCES_SQL = `SELECT bill_account_id, balance
  FROM billing_account_balances
  WHERE tenant_id = ? AND bill_account_id = ANY(?::uuid[])`

export const CUSTOMER_INVOICE_COUNT_SQL = `SELECT COUNT(*)::int AS total
  FROM billing_invoices
  WHERE tenant_id = ? AND organization_id = ? AND bill_account_id = ANY(?::uuid[])
    AND deleted_at IS NULL AND test_run = false`

export const CUSTOMER_PAYMENT_COUNT_SQL = `SELECT COUNT(*)::int AS total
  FROM billing_payments
  WHERE tenant_id = ? AND organization_id = ? AND bill_account_id = ANY(?::uuid[])
    AND deleted_at IS NULL`

export async function getCustomerBillingSummary(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  customer: { customerId: string; customerKind?: CustomerKind },
  options: CustomerSummaryOptions,
): Promise<CustomerBillingSummary> {
  const today = options.today ?? new Date()
  const kind = customer.customerKind
  const accounts = (await em.execute(
    kind ? `${CUSTOMER_ACCOUNTS_SQL} AND customer_kind = ?` : CUSTOMER_ACCOUNTS_SQL,
    [scope.tenantId, scope.organizationId, customer.customerId, ...(kind ? [kind] : [])],
  )) as unknown as AccountRow[]
  if (accounts.length === 0) {
    return {
      accounts: { total: 0, active: 0, needs_attention: 0 },
      attention: [],
      totals: [],
      invoice_count: options.includeInvoices ? 0 : null,
      payment_count: options.includePayments ? 0 : null,
    }
  }

  const ids = accounts.map((account) => account.id)
  const idArray = `{${ids.join(',')}}`
  const count = async (sql: string): Promise<number> => {
    const rows = (await em.execute(sql, [scope.tenantId, scope.organizationId, idArray])) as unknown as CountRow[]
    return Number(rows?.[0]?.total ?? 0) || 0
  }

  const financials = await fetchAccountFinancials(em, scope, ids, today)
  const issueScope = { tenantId: scope.tenantId, organizationIds: [scope.organizationId] }
  const needsAttention = await fetchNeedsAttentionAmong(em, issueScope, ids, today)
  const attention = await attentionDetails(em, issueScope, accounts, needsAttention, financials, today)
  const balances = new Map<string, string>()
  if (accounts.some((account) => account.billing_mode === 'prepaid')) {
    const rows = (await em.execute(CUSTOMER_BALANCES_SQL, [scope.tenantId, idArray])) as unknown as Array<{
      bill_account_id: string
      balance: string
    }>
    for (const row of rows) balances.set(row.bill_account_id, row.balance)
  }

  const byCurrency = new Map<string, { prepaid: number | null; due: number; overdue: number }>()
  for (const account of accounts) {
    const sum = byCurrency.get(account.currency_code) ?? { prepaid: null, due: 0, overdue: 0 }
    const { balance_due, overdue_amount } = financialsOrZero(financials, account.id)
    sum.due += toUnits(balance_due)
    sum.overdue += toUnits(overdue_amount)
    // A prepaid account without a balance row has never moved: it counts as 0.
    if (account.billing_mode === 'prepaid') sum.prepaid = (sum.prepaid ?? 0) + toUnits(balances.get(account.id))
    byCurrency.set(account.currency_code, sum)
  }

  return {
    accounts: {
      total: accounts.length,
      active: accounts.filter((account) => account.is_active).length,
      needs_attention: needsAttention.length,
    },
    attention,
    totals: [...byCurrency.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency_code, sum]) => ({
        currency_code,
        prepaid_balance: sum.prepaid === null ? null : fromUnits(sum.prepaid),
        balance_due: fromUnits(sum.due),
        overdue_amount: fromUnits(sum.overdue),
      })),
    invoice_count: options.includeInvoices ? await count(CUSTOMER_INVOICE_COUNT_SQL) : null,
    payment_count: options.includePayments ? await count(CUSTOMER_PAYMENT_COUNT_SQL) : null,
  }
}

const FUNDING_ORDER: Record<string, number> = { lapsed: 0, grace: 1 }

/** One query for the flagged accounts only (none when nothing needs attention). */
async function attentionDetails(
  em: EntityManager,
  scope: { tenantId: string; organizationIds: string[] },
  accounts: AccountRow[],
  flaggedIds: string[],
  financials: Awaited<ReturnType<typeof fetchAccountFinancials>>,
  today: Date,
): Promise<CustomerAttentionAccount[]> {
  if (flaggedIds.length === 0) return []
  const flagged = new Set(flaggedIds)
  const funding = await fetchAccountFunding(em, scope, flaggedIds, today)
  const out: CustomerAttentionAccount[] = []
  for (const account of accounts) {
    if (!flagged.has(account.id)) continue
    const row = funding.get(account.id)
    const state = row?.funding_state === 'grace' || row?.funding_state === 'lapsed' ? row.funding_state : null
    const { overdue_amount } = financialsOrZero(financials, account.id)
    out.push({
      account_id: account.id,
      name: account.name,
      currency_code: account.currency_code,
      funding_state: state,
      grace_until: state ? row?.grace_until ?? null : null,
      shortfall: row?.shortfall && toUnits(row.shortfall) > 0 ? row.shortfall : null,
      suspended_items: row?.suspended_items ?? 0,
      overdue_amount: toUnits(overdue_amount) > 0 ? fromUnits(toUnits(overdue_amount)) : null,
    })
  }
  const rank = (entry: CustomerAttentionAccount) => FUNDING_ORDER[entry.funding_state ?? ''] ?? 2
  return out.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}
