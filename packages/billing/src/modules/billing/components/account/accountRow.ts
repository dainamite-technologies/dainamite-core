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

/** Spec 2026-12-10 BD3: a grace-days field as sent to the API (blank = organization default). */
export function graceDaysPayload(value: string): number | null {
  const days = Number.parseInt(value, 10)
  return value.trim() && Number.isInteger(days) && days >= 0 && days <= 27 ? days : null
}
