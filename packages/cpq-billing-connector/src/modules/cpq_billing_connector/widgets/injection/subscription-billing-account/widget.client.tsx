"use client"
import * as React from 'react'
import Link from 'next/link'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { Skeleton } from '@open-mercato/ui/primitives/skeleton'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { billingAccountsOfItems, type SubscriptionBillingAccount } from '../../../lib/subscriptionBillingAccounts'
import {
  accountRowOf,
  balanceStatusVariant,
  buildBillingAccountCard,
  formatAccountMoney,
  fundingStateVariant,
  needsFundingRead,
} from '../../../lib/billingAccountCard'

/** What `@dainamite/cpq` passes to `cpq.subscription.detail:cards` widgets (`reload` is not used here). */
type SubscriptionCardsContext = { recordId?: string; record?: { id?: string; status?: string } | null }

/** The reads of one account (`funding` for a lapsed one only); absent from the map while they run. */
type AccountReads = { row: unknown; summary: unknown; funding: unknown }

/** A role without `billing.funding.view` keeps the card, without the reactivation amount and without a banner. */
const QUIET_FORBIDDEN = { headers: { 'x-om-forbidden-redirect': '0' } }

/**
 * "Billing account" card under the subscription's detail cards: one section
 * per billing account that bills the subscription (usually one). Nothing
 * while the billing items load, when billing has no items for it yet (a
 * pending subscription) or when that read fails. Each account's row and
 * summary load on their own (`Promise.allSettled`), so one failing read
 * never blanks the section (`.ai/lessons/billing.md`).
 */
export default function SubscriptionBillingAccountWidget({ context }: InjectionWidgetComponentProps<SubscriptionCardsContext, unknown>) {
  const t = useT()
  const subscriptionId = context?.recordId ?? context?.record?.id ?? null
  // The subscription as the page loaded it: a new object after every reload
  // (activation, a status action, a plan change), each of which can change
  // the account (billing items appear, a short change starts grace).
  const record = context?.record ?? null
  const [accounts, setAccounts] = React.useState<SubscriptionBillingAccount[]>([])
  const [reads, setReads] = React.useState<Record<string, AccountReads>>({})

  React.useEffect(() => {
    if (!subscriptionId) return
    let cancelled = false
    const loadAccount = async (account: SubscriptionBillingAccount) => {
      const id = encodeURIComponent(account.id)
      const [rowRead, summaryRead] = await Promise.allSettled([
        apiCall<unknown>(`/api/billing/accounts?id=${id}&pageSize=1`),
        apiCall<unknown>(`/api/billing/accounts/${id}/summary`),
      ])
      const row = rowRead.status === 'fulfilled' && rowRead.value.ok ? accountRowOf(rowRead.value.result) : null
      const summary = summaryRead.status === 'fulfilled' && summaryRead.value.ok ? summaryRead.value.result : null
      const funding = needsFundingRead(row)
        ? await apiCall<unknown>(`/api/billing/accounts/${id}/funding`, QUIET_FORBIDDEN)
            .then((read) => (read.ok ? read.result : null))
            .catch(() => null)
        : null
      if (cancelled) return
      setReads((current) => ({ ...current, [account.id]: { row, summary, funding } }))
    }
    apiCall<{ items?: unknown[] }>(`/api/billing/items?subscriptionId=${encodeURIComponent(subscriptionId)}&pageSize=100`)
      .then((response) => (response.ok ? billingAccountsOfItems(response.result?.items) : []))
      .catch(() => [] as SubscriptionBillingAccount[])
      .then((found) => {
        if (cancelled) return
        setReads({})
        setAccounts(found)
        for (const account of found) void loadAccount(account)
      })
    return () => { cancelled = true }
    // Reload with the subscription, not only on a status change: a plan change
    // keeps the subscription active but can move the account into grace.
  }, [subscriptionId, record])

  if (accounts.length === 0) return null
  return (
    <div className="rounded-lg border bg-card p-4 space-y-3" data-testid="cpq-billing-account-card">
      <h3 className="text-sm font-medium">{t('cpq_billing_connector.subscriptionBillingAccount.title', 'Billing account')}</h3>
      <div className="divide-y">
        {accounts.map((account) => (
          <AccountSection key={account.id} account={account} reads={reads[account.id]} />
        ))}
      </div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className="text-sm">{children}</div>
    </div>
  )
}

function AccountSection({ account, reads }: { account: SubscriptionBillingAccount; reads: AccountReads | undefined }) {
  const t = useT()
  const locale = useLocale()
  const model = buildBillingAccountCard({ account, row: reads?.row ?? null, summary: reads?.summary ?? null, funding: reads?.funding ?? null })
  // Same formats as the host CPQ subscription page: its money format, and its
  // dates through `formatDisplayDate` in the UI language.
  const money = (value: string) => formatAccountMoney(value, model.currency)
  const day = (value: string) => formatDisplayDate(value, locale) ?? value

  return (
    <section className="space-y-3 py-3 first:pt-0 last:pb-0" data-testid="cpq-billing-account-section">
      <div className="flex flex-wrap items-center gap-2">
        <Link href={model.href} className="text-sm font-medium text-primary hover:underline">
          {model.name ?? t('cpq_billing_connector.subscriptionBillingAccount.title', 'Billing account')}
        </Link>
        {model.mode ? (
          <Tag variant="neutral">{model.mode === 'prepaid' ? t('cpq_billing_connector.subscriptionBillingAccount.mode.prepaid', 'Prepaid') : t('cpq_billing_connector.subscriptionBillingAccount.mode.postpaid', 'Postpaid')}</Tag>
        ) : null}
        {model.active !== null ? (
          <Tag variant={model.active ? 'success' : 'default'}>{model.active ? t('cpq_billing_connector.subscriptionBillingAccount.active', 'Active') : t('cpq_billing_connector.subscriptionBillingAccount.inactive', 'Inactive')}</Tag>
        ) : null}
        {model.fundingState ? (
          <Tag variant={fundingStateVariant(model.fundingState)} data-testid="cpq-billing-account-funding">
            {model.fundingState === 'lapsed'
              ? t('cpq_billing_connector.subscriptionBillingAccount.funding.lapsed', 'Lapsed')
              : model.fundingState === 'grace'
                ? t('cpq_billing_connector.subscriptionBillingAccount.funding.grace', 'Grace')
                : t('cpq_billing_connector.subscriptionBillingAccount.funding.funded', 'Funded')}
          </Tag>
        ) : null}
      </div>

      {!reads ? (
        <Skeleton shape="text" lines={2} aria-label={t('cpq_billing_connector.subscriptionBillingAccount.loading', 'Loading billing account…')} />
      ) : !model.detailsLoaded ? (
        <p className="text-xs text-muted-foreground">{t('cpq_billing_connector.subscriptionBillingAccount.loadFailed', 'Could not load the account details.')}</p>
      ) : (
        <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
          {model.balance ? (
            <Field label={t('cpq_billing_connector.subscriptionBillingAccount.fields.balance', 'Balance')}>
              <span className="inline-flex flex-wrap items-center gap-2">
                <span className="font-mono">{money(model.balance.amount)}</span>
                {model.balance.status ? (
                  <Tag variant={balanceStatusVariant(model.balance.status)}>
                    {model.balance.status === 'exhausted'
                      ? t('cpq_billing_connector.subscriptionBillingAccount.balanceStatus.exhausted', 'Exhausted')
                      : model.balance.status === 'low'
                        ? t('cpq_billing_connector.subscriptionBillingAccount.balanceStatus.low', 'Low')
                        : t('cpq_billing_connector.subscriptionBillingAccount.balanceStatus.ok', 'OK')}
                  </Tag>
                ) : null}
              </span>
            </Field>
          ) : null}
          {model.balanceDue !== null ? (
            <Field label={t('cpq_billing_connector.subscriptionBillingAccount.fields.balanceDue', 'Balance due')}>
              <span className="font-mono">{money(model.balanceDue)}</span>
            </Field>
          ) : null}
          {model.overdue ? (
            <Field label={t('cpq_billing_connector.subscriptionBillingAccount.fields.overdue', 'Overdue')}>
              <span className={model.overdue.late ? 'font-mono text-status-error-text' : 'font-mono'}>
                {money(model.overdue.amount)}
                {model.overdue.count !== null ? ` (${model.overdue.count})` : ''}
              </span>
            </Field>
          ) : null}
          {model.shortfall !== null ? (
            <Field label={t('cpq_billing_connector.subscriptionBillingAccount.fields.shortfall', 'Shortfall')}>
              <span className="font-mono text-status-error-text">{money(model.shortfall)}</span>
            </Field>
          ) : null}
          {model.toReactivate !== null ? (
            <Field label={t('cpq_billing_connector.subscriptionBillingAccount.fields.toReactivate', 'To reactivate')}>
              <span className="font-mono text-status-error-text" data-testid="cpq-billing-account-to-reactivate">{money(model.toReactivate)}</span>
            </Field>
          ) : null}
          {model.graceUntil ? (
            <Field label={t('cpq_billing_connector.subscriptionBillingAccount.fields.graceUntil', 'Grace until')}>{day(model.graceUntil)}</Field>
          ) : null}
          <Field label={t('cpq_billing_connector.subscriptionBillingAccount.fields.nextBill', 'Next bill date')}>{model.nextBillDate ? day(model.nextBillDate) : '-'}</Field>
          {model.lastInvoice ? (
            <Field label={t('cpq_billing_connector.subscriptionBillingAccount.fields.lastInvoice', 'Last invoice')}>
              <Link href={model.lastInvoice.href} className="text-primary hover:underline">
                {model.lastInvoice.number}
              </Link>
            </Field>
          ) : null}
        </div>
      )}
    </section>
  )
}
