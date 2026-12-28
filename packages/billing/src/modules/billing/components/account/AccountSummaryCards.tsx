"use client"
import * as React from 'react'
import Link from 'next/link'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Stat, StatCard } from '../DetailFields'
import { formatMoney } from '../InvoicesTable'
import { formatBillingDay } from '../../lib/displayDate'
import type { AccountWorkspaceSummary } from '../../lib/accountSummary'
import type { CycleSpec } from '../../lib/billCycle'
import { useBillCycleSummary } from './useBillCycleSummary'
import { useServicePeriodEnd } from '../useBillingDisplaySettings'

/**
 * Billing Account workspace header (Spec E §4 / Spec F, F8): what the
 * operator needs at a glance, from the page's ONE call to
 * `GET /api/billing/accounts/{id}/summary` (`useAccountSummary`). Postpaid
 * shows receivables; prepaid shows the balance. Informational — without a
 * summary the cards are hidden.
 */

function balanceVariant(status: 'ok' | 'low' | 'exhausted'): 'success' | 'warning' | 'error' {
  if (status === 'exhausted') return 'error'
  if (status === 'low') return 'warning'
  return 'success'
}

export function AccountSummaryCards({
  summary,
  cycle = null,
}: {
  summary: AccountWorkspaceSummary | null
  /** The account's bill cycle (unit, interval, day), shown in words next to the next bill date. */
  cycle?: CycleSpec | null
}) {
  const t = useT()
  const locale = useLocale()
  const periodEnd = useServicePeriodEnd()
  const summarizeCycle = useBillCycleSummary()

  if (!summary) return null
  const currency = summary.currency_code
  const statusLabel = (status: 'ok' | 'low' | 'exhausted') =>
    status === 'exhausted'
      ? t('billing.prepaid.status.exhausted', 'Exhausted')
      : status === 'low'
        ? t('billing.prepaid.status.low', 'Low')
        : t('billing.prepaid.status.ok', 'OK')

  return (
    <StatCard>
      {summary.prepaid ? (
        <>
          <Stat
            label={t('billing.accounts.summary.balance', 'Balance')}
            value={
              <span className="inline-flex items-center gap-2">
                {formatMoney(summary.prepaid.balance, currency, locale)}
                <Tag variant={balanceVariant(summary.prepaid.balance_status)}>
                  {statusLabel(summary.prepaid.balance_status)}
                </Tag>
              </span>
            }
          />
          <Stat
            label={t('billing.accounts.columns.credit_limit', 'Credit limit')}
            value={formatMoney(summary.prepaid.credit_limit, currency, locale)}
          />
        </>
      ) : (
        <>
          <Stat
            label={t('billing.accounts.summary.balance_due', 'Balance due')}
            value={formatMoney(summary.open_amount, currency, locale)}
          />
          <Stat
            label={t('billing.accounts.summary.overdue', 'Overdue')}
            value={
              <span className={Number(summary.overdue_amount) > 0 ? 'text-status-error-text' : undefined}>
                {formatMoney(summary.overdue_amount, currency, locale)} ({summary.overdue_count})
              </span>
            }
          />
          <Stat
            label={t('billing.accounts.summary.credit', 'Unapplied credit')}
            value={formatMoney(summary.credit_amount, currency, locale)}
          />
        </>
      )}
      <Stat
        label={t('billing.accounts.columns.next_bill', 'Next bill')}
        value={
          summary.next_bill_date ? (
            <span>
              {formatBillingDay(summary.next_bill_date, locale)}
              <span className="ml-1 text-xs font-normal text-muted-foreground">
                · {cycle ? summarizeCycle(cycle) : t(`billing.cycle.${summary.bill_cycle}`, summary.bill_cycle)}
              </span>
            </span>
          ) : (
            '-'
          )
        }
      />
      {summary.prepaid ? (
        <Stat
          label={t('billing.accounts.summary.last_statement', 'Last statement')}
          value={
            summary.prepaid.last_statement ? (
              <Link
                href={`/backend/billing/statements/${summary.prepaid.last_statement.id}`}
                className="text-primary hover:underline"
              >
                {t('billing.items.range.closed', '{from} to {to}', {
                  from: formatBillingDay(summary.prepaid.last_statement.period_start, locale),
                  to: periodEnd(summary.prepaid.last_statement.period_end),
                })}
              </Link>
            ) : (
              '-'
            )
          }
        />
      ) : (
        <Stat
          label={t('billing.accounts.summary.last_invoice', 'Last invoice')}
          value={
            summary.last_invoice ? (
              <Link href={`/backend/billing/invoices/${summary.last_invoice.id}`} className="text-primary hover:underline">
                {summary.last_invoice.number} · {formatMoney(summary.last_invoice.total_gross, currency, locale)}
              </Link>
            ) : (
              '-'
            )
          }
        />
      )}
    </StatCard>
  )
}
