import type { EntityManager } from '@mikro-orm/postgresql'
import type { CustomerKind } from '../data/validators'
import { fetchAccountFinancials, financialsOrZero } from './accountFinancials'
import { fetchNeedsAttentionAmong } from './accountIssues'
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

export type CustomerBillingSummary = {
  accounts: { total: number; active: number; needs_attention: number }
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

type AccountRow = { id: string; currency_code: string; billing_mode: string; is_active: boolean }
type CountRow = { total: number | string | null }

const CUSTOMER_ACCOUNTS_SQL = `SELECT id, currency_code, billing_mode, is_active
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
  const needsAttention = await fetchNeedsAttentionAmong(
    em,
    { tenantId: scope.tenantId, organizationIds: [scope.organizationId] },
    ids,
    today,
  )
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
