"use client"
import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Stat, StatCard } from '../DetailFields'
import { formatBillingMoney } from '../../lib/displayMoney'
import type { CustomerBillingSummary } from '../../lib/customerSummary'

/**
 * Cards of the customer's Billing tab (spec 2026-12-15 iteration 3, B4):
 * active accounts, prepaid balance, balance due with its overdue part, and
 * accounts that need attention. One line per currency: amounts are never added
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
      <Stat
        label={t('billing.accounts.filters.needs_attention', 'Needs attention')}
        value={
          <span className={summary.accounts.needs_attention > 0 ? 'text-status-warning-text' : undefined}>
            {summary.accounts.needs_attention}
          </span>
        }
      />
    </StatCard>
  )
}
