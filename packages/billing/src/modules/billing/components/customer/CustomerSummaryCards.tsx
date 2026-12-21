"use client"
import * as React from 'react'
import Link from 'next/link'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Stat, StatCard } from '../DetailFields'
import { AccountFundingTag } from '../account/AccountFundingTag'
import { formatBillingMoney } from '../../lib/displayMoney'
import type { CustomerAttentionAccount, CustomerBillingSummary } from '../../lib/customerSummary'

/** Accounts listed under "Needs attention"; the rest is a "+N more" line. */
const ATTENTION_LIST_LIMIT = 3

/**
 * Cards of the customer's Billing tab (spec 2026-12-15 iteration 3, B4):
 * active accounts, prepaid balance, balance due with its overdue part, and
 * accounts that need attention, each with what the issue is (grace, lapsed,
 * shortfall, suspended lines, overdue). One line per currency: amounts are never added
 * across currencies. Nothing without a summary or without billing accounts.
 */
export function CustomerSummaryCards({ summary }: { summary: CustomerBillingSummary | null }) {
  const t = useT()
  const locale = useLocale()
  if (!summary || summary.accounts.total === 0) return null
  const prepaid = summary.totals.filter((row) => row.prepaid_balance !== null)
  return (
    <StatCard>
      <Stat label={t('billing.customerAccounts.summary.active', 'Active accounts')} value={summary.accounts.active} />
      {prepaid.length > 0 ? (
        <Stat
          label={t('billing.prepaid.panel.title', 'Prepaid balance')}
          value={prepaid.map((row) => (
            <span key={row.currency_code} className="block tabular-nums">
              {formatBillingMoney(row.prepaid_balance, row.currency_code, locale)}
            </span>
          ))}
        />
      ) : null}
      <Stat
        label={t('billing.accounts.summary.balance_due', 'Balance due')}
        value={summary.totals.map((row) => (
          <span key={row.currency_code} className="block tabular-nums">
            {formatBillingMoney(row.balance_due, row.currency_code, locale)}
            {Number(row.overdue_amount) > 0 ? (
              <span className="block text-xs font-normal text-status-error-text">
                {t('billing.customerAccounts.summary.overdue', '{amount} overdue', {
                  amount: formatBillingMoney(row.overdue_amount, row.currency_code, locale),
                })}
              </span>
            ) : null}
          </span>
        ))}
      />
      <div>
        <p className="text-xs text-muted-foreground">{t('billing.accounts.filters.needs_attention', 'Needs attention')}</p>
        <p className="text-lg font-semibold">
          <span className={summary.accounts.needs_attention > 0 ? 'text-status-warning-text' : undefined}>
            {summary.accounts.needs_attention}
          </span>
        </p>
        <AttentionList accounts={summary.attention ?? []} />
      </div>
    </StatCard>
  )
}

function AttentionList({ accounts }: { accounts: CustomerAttentionAccount[] }) {
  const t = useT()
  const locale = useLocale()
  if (accounts.length === 0) return null
  const more = accounts.length - ATTENTION_LIST_LIMIT
  return (
    <ul className="mt-1 space-y-1 text-sm" aria-label={t('billing.customerAccounts.attention.label', 'Accounts that need attention')}>
      {accounts.slice(0, ATTENTION_LIST_LIMIT).map((account) => (
        <li key={account.account_id} className="flex flex-wrap items-center gap-1.5">
          <Link
            href={`/backend/billing/accounts/${encodeURIComponent(account.account_id)}`}
            className="font-medium underline-offset-2 hover:underline"
          >
            {account.name}
          </Link>
          <AccountFundingTag account={account} fundedPrepaid />
          {account.shortfall && !account.funding_state ? (
            <Tag variant="warning">
              {t('billing.customerAccounts.attention.shortfall', 'Short {amount}', {
                amount: formatBillingMoney(account.shortfall, account.currency_code, locale),
              })}
            </Tag>
          ) : null}
          {account.suspended_items > 0 ? (
            <Tag variant="error">
              {t('billing.customerAccounts.attention.suspended', 'Suspended lines: {count}', { count: account.suspended_items })}
            </Tag>
          ) : null}
          {account.overdue_amount ? (
            <Tag variant="error">
              {t('billing.customerAccounts.summary.overdue', '{amount} overdue', {
                amount: formatBillingMoney(account.overdue_amount, account.currency_code, locale),
              })}
            </Tag>
          ) : null}
        </li>
      ))}
      {more > 0 ? (
        <li className="text-xs text-muted-foreground">
          {t('billing.customerAccounts.attention.more', '+{count} more', { count: more })}
        </li>
      ) : null}
    </ul>
  )
}
