import type { FeatureAccess } from './featureAccess'

/**
 * The customer a customer detail tab is rendered on: the host passes
 * `context.resourceKind` (`customers.person` / `customers.company`) and
 * `context.resourceId`. Anything else yields null, so the tab shows its
 * "no customer" state instead of listing another record's accounts.
 */
export type CustomerTabTarget = { id: string; kind: 'person' | 'company' }

export function customerTabTarget(context: unknown): CustomerTabTarget | null {
  if (!context || typeof context !== 'object') return null
  const { resourceKind, resourceId } = context as { resourceKind?: unknown; resourceId?: unknown }
  const kind = resourceKind === 'customers.person' ? 'person' : resourceKind === 'customers.company' ? 'company' : null
  if (!kind || typeof resourceId !== 'string' || resourceId.trim().length === 0) return null
  return { id: resourceId.trim(), kind }
}

export const CUSTOMER_ACCOUNTS_PAGE_SIZE = 25

/** List URL of one customer's billing accounts (the accounts API filters by `customerId` and `customerKind`). */
export function customerBillingAccountsUrl(target: CustomerTabTarget, page = 1): string {
  const params = new URLSearchParams({
    customerId: target.id,
    customerKind: target.kind,
    page: String(page),
    pageSize: String(CUSTOMER_ACCOUNTS_PAGE_SIZE),
    sortField: 'name',
    sortDir: 'asc',
  })
  return `/api/billing/accounts?${params.toString()}`
}

/** Cards and record counts of the tab, over all billing accounts of the customer. */
export function customerBillingSummaryUrl(target: CustomerTabTarget): string {
  return `/api/billing/customers/${encodeURIComponent(target.id)}/summary?customerKind=${target.kind}`
}

/** Sub-tabs of the customer's Billing tab. */
export type CustomerBillingTab = 'accounts' | 'invoices' | 'payments'

/**
 * The sub-tabs the operator may open. `granted` shows one, `denied` and
 * `pending` hide it. Without the shell's feature list (`unknown`) the server
 * decides: the summary counts only what the caller may read.
 */
export function visibleCustomerTabs(
  access: { invoices: FeatureAccess; payments: FeatureAccess },
  summary: { invoice_count: number | null; payment_count: number | null } | null,
): CustomerBillingTab[] {
  const shown = (feature: FeatureAccess, count: number | null | undefined) =>
    feature === 'granted' || (feature === 'unknown' && typeof count === 'number')
  return [
    'accounts',
    ...(shown(access.invoices, summary?.invoice_count) ? (['invoices'] as const) : []),
    ...(shown(access.payments, summary?.payment_count) ? (['payments'] as const) : []),
  ]
}
