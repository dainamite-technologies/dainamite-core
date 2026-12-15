import type { BillCycle } from '../../lib/billCycle'
import type { AccountFormValues } from '../AccountForm'
import { formatBillingDay } from '../../lib/displayDate'

/**
 * Billing Account row as returned by `GET /api/billing/accounts` (snake_case
 * `fields`), shared by the account workspace page and its tabs.
 */
export type AccountRow = {
  id: string
  customer_id: string
  customer_kind: 'company' | 'person'
  name: string
  currency_code: string
  bill_cycle: BillCycle
  bill_cycle_interval: number
  bill_cycle_day: string | null
  invoice_email: string
  invoice_language: string
  tax_id: string | null
  invoice_address: {
    line1?: string
    line2?: string
    city?: string
    postal_code?: string
    country?: string
  } | null
  next_bill_date: string
  last_bill_date: string | null
  billing_mode: 'postpaid' | 'prepaid'
  credit_limit: string
  payment_terms_days: number | null
  renewal_grace_days?: number | null
  installation_grace_days?: number | null
  auto_send_invoice: boolean
  is_active: boolean
  /** Stored funding state (funded prepaid) and the last day of its grace. */
  funding_state?: string | null
  grace_until?: string | null
  created_at: string
  updated_at: string
}

/** A calendar-day column for display; pass the app locale from `useLocale()` (#129). */
export function formatDate(value: string | null | undefined, locale?: string | null): string {
  return formatBillingDay(value, locale)
}

export function toFormValues(row: AccountRow): AccountFormValues {
  return {
    customerId: row.customer_id,
    customerKind: row.customer_kind ?? 'company',
    name: row.name,
    currencyCode: row.currency_code,
    billCycle: row.bill_cycle,
    billCycleInterval: String(row.bill_cycle_interval ?? 1),
    billCycleDay: row.bill_cycle_day ?? '',
    nextBillDateOverride: false,
    invoiceEmail: row.invoice_email,
    invoiceLanguage: row.invoice_language,
    taxId: row.tax_id ?? '',
    invoiceAddress: {
      line1: row.invoice_address?.line1 ?? '',
      line2: row.invoice_address?.line2 ?? '',
      city: row.invoice_address?.city ?? '',
      postal_code: row.invoice_address?.postal_code ?? '',
      country: row.invoice_address?.country ?? '',
    },
    nextBillDate: row.next_bill_date?.slice(0, 10) ?? '',
    isActive: row.is_active,
    billingMode: row.billing_mode,
    creditLimit: row.credit_limit ?? '0',
    paymentTermsDays: row.payment_terms_days != null ? String(row.payment_terms_days) : '',
    autoSendInvoice: row.auto_send_invoice ?? false,
    renewalGraceDays: row.renewal_grace_days != null ? String(row.renewal_grace_days) : '',
    installationGraceDays: row.installation_grace_days != null ? String(row.installation_grace_days) : '',
    // The threshold lives on the balance row, not the account row — blank
    // means "leave unchanged" on save.
    lowBalanceThreshold: '',
  }
}

/**
 * What the account form resets on: the content of its initial values, not the
 * object. The account page builds a new `initial` on every render (a save that
 * starts or fails re-renders it), and a reset on each of them threw away what
 * the operator had typed, so a refused save also cleared the refused value.
 */
export function accountFormResetKey(initial: Partial<AccountFormValues> | undefined): string {
  return JSON.stringify(initial ?? null)
}

/**
 * Spec 2026-12-10 BD3: a grace-days field as sent to the API. Blank = organization
 * default (`null`); anything else is sent as entered, so the server's 0-27 check
 * refuses an out-of-range value instead of it being stored as the default.
 */
export function graceDaysPayload(value: string): number | string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const days = Number(trimmed)
  return Number.isFinite(days) ? days : trimmed
}

type Translate = (key: string, fallback?: string) => string

/**
 * Account save errors as one readable line: i18n-key messages from the API
 * (for example `billing.validation.grace_days_range`) are translated and the
 * grace fields get their form label; other fields keep the text as sent.
 */
export function accountFieldErrorsText(fieldErrors: Record<string, unknown> | null | undefined, t: Translate): string | null {
  const entries = Object.entries(fieldErrors ?? {})
  if (!entries.length) return null
  const labels: Record<string, string> = {
    renewalGraceDays: t('billing.accounts.form.renewal_grace', 'Renewal grace (days)'),
    installationGraceDays: t('billing.accounts.form.installation_grace', 'Installation grace (days)'),
  }
  return entries
    .map(([field, fieldMessage]) => {
      const text = String(fieldMessage)
      return `${labels[field] ?? field}: ${text.startsWith('billing.') ? t(text, text) : text}`
    })
    .join('; ')
}
