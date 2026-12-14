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

/** List URL of one customer's billing accounts (the accounts API filters by `customerId` and `customerKind`). */
export function customerBillingAccountsUrl(target: CustomerTabTarget): string {
  const params = new URLSearchParams({
    customerId: target.id,
    customerKind: target.kind,
    pageSize: '100',
    sortField: 'name',
    sortDir: 'asc',
  })
  return `/api/billing/accounts?${params.toString()}`
}
