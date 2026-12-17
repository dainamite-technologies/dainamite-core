"use client"
import * as React from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Tabs, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { CustomerAccountsTable } from '../../../components/customer/CustomerAccountsTable'
import { CustomerSummaryCards } from '../../../components/customer/CustomerSummaryCards'
import { InvoicesTable } from '../../../components/InvoicesTable'
import { PaymentsTable } from '../../../components/PaymentsTable'
import { useFeatureAccess } from '../../../components/useFeatureAccess'
import type { CustomerBillingSummary } from '../../../lib/customerSummary'
import {
  customerBillingSummaryUrl,
  customerTabTarget,
  visibleCustomerTabs,
  type CustomerBillingTab,
  type CustomerTabTarget,
} from '../../../lib/customerTab'

/**
 * "Billing" tab on the customer person and company pages: summary cards and
 * the customer's billing accounts, invoices and payments (over all accounts).
 */
export default function CustomerBillingWidget({ context }: InjectionWidgetComponentProps<unknown, unknown>) {
  const t = useT()
  const target = customerTabTarget(context)
  if (!target) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {t('billing.customerAccounts.noCustomer', 'No customer context available.')}
      </p>
    )
  }
  // A new customer starts over: sub-tab, pages and filters belong to one record.
  return <CustomerBilling key={`${target.kind}:${target.id}`} id={target.id} kind={target.kind} />
}

function CustomerBilling({ id, kind }: CustomerTabTarget) {
  const t = useT()
  const summary = useCustomerSummary(id, kind)
  // A sub-tab whose route the role may not call is not shown, and nothing is
  // requested for it (every 403 raises an "Access denied" toast).
  const invoices = useFeatureAccess('billing.invoice.view')
  const payments = useFeatureAccess('billing.payment.view')
  const tabs = visibleCustomerTabs({ invoices, payments }, summary)

  const [selected, setSelected] = React.useState<CustomerBillingTab>('accounts')
  const [visited, setVisited] = React.useState<ReadonlySet<CustomerBillingTab>>(() => new Set(['accounts'] as const))
  const current = tabs.includes(selected) ? selected : 'accounts'
  const select = React.useCallback((next: string) => {
    setSelected(next as CustomerBillingTab)
    setVisited((previous) => new Set(previous).add(next as CustomerBillingTab))
  }, [])

  const labels: Record<CustomerBillingTab, string> = {
    accounts: t('billing.customerAccounts.tabs.accounts', 'Billing accounts'),
    invoices: t('billing.accounts.tabs.invoices', 'Invoices'),
    payments: t('billing.accounts.tabs.payments', 'Payments'),
  }
  const counts: Record<CustomerBillingTab, number | null | undefined> = {
    accounts: summary?.accounts.total,
    invoices: summary?.invoice_count,
    payments: summary?.payment_count,
  }
  const content: Record<CustomerBillingTab, () => React.ReactNode> = {
    accounts: () => <CustomerAccountsTable customerId={id} customerKind={kind} />,
    invoices: () => (
      <InvoicesTable title={labels.invoices} tableId="billing-customer-invoices" customerId={id} customerKind={kind} pageSize={10} />
    ),
    payments: () => (
      <PaymentsTable title={labels.payments} tableId="billing-customer-payments" customerId={id} customerKind={kind} pageSize={10} />
    ),
  }

  return (
    <div data-testid="billing-customer-accounts" className="space-y-4">
      <CustomerSummaryCards summary={summary} />
      <Tabs value={current} onValueChange={select} variant="underline">
        <TabsList aria-label={t('billing.customerAccounts.tabs.label', 'Customer billing sections')}>
          {tabs.map((tab) => (
            <TabsTrigger key={tab} value={tab} count={counts[tab] ?? undefined}>
              {labels[tab]}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {/* A table loads when its sub-tab is first opened and then keeps its page and filters. */}
      {tabs.map((tab) =>
        visited.has(tab) ? (
          <div key={tab} role="tabpanel" aria-label={labels[tab]} hidden={tab !== current}>
            {content[tab]()}
          </div>
        ) : null,
      )}
    </div>
  )
}

/** Informational: without it the cards and counts are hidden and the sub-tabs still work. */
function useCustomerSummary(id: string, kind: CustomerTabTarget['kind']): CustomerBillingSummary | null {
  const [summary, setSummary] = React.useState<CustomerBillingSummary | null>(null)
  React.useEffect(() => {
    let cancelled = false
    readApiResultOrThrow<CustomerBillingSummary>(customerBillingSummaryUrl({ id, kind }))
      .then((result) => {
        if (!cancelled) setSummary(result)
      })
      .catch(() => {
        if (!cancelled) setSummary(null)
      })
    return () => {
      cancelled = true
    }
  }, [id, kind])
  return summary
}
