/**
 * The billing accounts that bill a CPQ subscription, read from its Billing
 * Items (`GET /api/billing/items?subscriptionId=`): each item carries the CPQ
 * `subscription_id` and its owning account (`bill_account_id`,
 * `bill_account_name`). Distinct accounts, in the order the items list them.
 */
export type SubscriptionBillingAccount = { id: string; name: string | null }

export function billingAccountsOfItems(items: unknown): SubscriptionBillingAccount[] {
  const rows = Array.isArray(items) ? items : []
  const accounts = new Map<string, SubscriptionBillingAccount>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const record = row as Record<string, unknown>
    const id = typeof record.bill_account_id === 'string' ? record.bill_account_id : null
    if (!id || accounts.has(id)) continue
    const name = typeof record.bill_account_name === 'string' && record.bill_account_name.trim() ? record.bill_account_name.trim() : null
    accounts.set(id, { id, name })
  }
  return [...accounts.values()]
}

/** The billing account page. */
export function billingAccountHref(accountId: string): string {
  return `/backend/billing/accounts/${encodeURIComponent(accountId)}`
}
