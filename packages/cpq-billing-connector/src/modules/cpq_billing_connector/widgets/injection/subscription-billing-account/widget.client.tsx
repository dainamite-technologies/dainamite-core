"use client"
import * as React from 'react'
import Link from 'next/link'
import { Receipt } from 'lucide-react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  billingAccountHref,
  billingAccountsOfItems,
  type SubscriptionBillingAccount,
} from '../../../lib/subscriptionBillingAccounts'

/** What `@dainamite/cpq` passes to `cpq.subscription.detail:header-actions` widgets. */
type SubscriptionHeaderContext = { recordId?: string; record?: { id?: string; status?: string } | null }

/**
 * One button per billing account that bills the subscription (usually one):
 * "Billing account" when there is one, the account name when there are more.
 * Nothing while loading, when billing has no items for it yet (a pending
 * subscription) or when the read fails: the row never shows a broken link.
 */
export default function SubscriptionBillingAccountWidget({ context }: InjectionWidgetComponentProps<SubscriptionHeaderContext, unknown>) {
  const t = useT()
  const subscriptionId = context?.recordId ?? context?.record?.id ?? null
  const status = context?.record?.status ?? null
  const [accounts, setAccounts] = React.useState<SubscriptionBillingAccount[]>([])

  React.useEffect(() => {
    if (!subscriptionId) return
    let cancelled = false
    apiCall<{ items?: unknown[] }>(`/api/billing/items?subscriptionId=${encodeURIComponent(subscriptionId)}&pageSize=100`)
      .then((response) => {
        if (!cancelled) setAccounts(response.ok ? billingAccountsOfItems(response.result?.items) : [])
      })
      .catch(() => {
        if (!cancelled) setAccounts([])
      })
    return () => { cancelled = true }
    // The status changes when the subscription is activated: billing items appear then.
  }, [subscriptionId, status])

  if (accounts.length === 0) return null
  const single = accounts.length === 1
  return (
    <>
      {accounts.map((account) => (
        <Button key={account.id} asChild variant="outline">
          <Link href={billingAccountHref(account.id)} title={account.name ?? undefined}>
            <Receipt className="h-4 w-4" />
            {single || !account.name
              ? t('cpq_billing_connector.subscriptionBillingAccount.open', 'Billing account')
              : account.name}
          </Link>
        </Button>
      ))}
    </>
  )
}
