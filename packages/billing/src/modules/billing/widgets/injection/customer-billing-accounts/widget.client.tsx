"use client"
import * as React from 'react'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { BillingDataTable as DataTable } from '../../../components/BillingDataTable'
import { formatBillingDay } from '../../../lib/displayDate'
import { formatBillingMoney } from '../../../lib/displayMoney'
import { customerBillingAccountsUrl, customerTabTarget } from '../../../lib/customerTab'

type AccountRow = {
  id: string
  name: string
  currency_code: string
  billing_mode: 'postpaid' | 'prepaid'
  next_bill_date: string
  balance_due: string
  is_active: boolean
}

type ListResponse = { items?: AccountRow[] }

/**
 * "Billing accounts" tab on the customer person and company pages: every
 * billing account of the customer, a row opens the account.
 */
export default function CustomerBillingAccountsWidget({ context }: InjectionWidgetComponentProps<unknown, unknown>) {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const target = customerTabTarget(context)
  const url = target ? customerBillingAccountsUrl(target) : null
  const [rows, setRows] = React.useState<AccountRow[]>([])
  const [loading, setLoading] = React.useState(Boolean(url))
  const [error, setError] = React.useState<string | null>(null)

  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    if (!url) return
    let cancelled = false
    readApiResultOrThrow<ListResponse>(url)
      .then((result) => {
        if (cancelled) return
        setRows(result.items ?? [])
        setError(null)
      })
      .catch(() => {
        if (!cancelled) setError(t('billing.customerAccounts.loadError', 'Could not load the billing accounts.'))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [url, attempt, t])

  const retry = React.useCallback(() => {
    setError(null)
    setLoading(true)
    setAttempt((value) => value + 1)
  }, [])

  const columns = React.useMemo<ColumnDef<AccountRow>[]>(
    () => [
      { accessorKey: 'name', header: t('billing.accounts.columns.name', 'Name') },
      { accessorKey: 'currency_code', header: t('billing.accounts.columns.currency', 'Currency') },
      {
        accessorKey: 'billing_mode',
        header: t('billing.accounts.columns.mode', 'Mode'),
        cell: ({ row }) =>
          row.original.billing_mode === 'prepaid' ? (
            <Tag variant="brand">{t('billing.mode.prepaid', 'Prepaid')}</Tag>
          ) : (
            <Tag variant="neutral">{t('billing.mode.postpaid', 'Postpaid')}</Tag>
          ),
      },
      {
        accessorKey: 'next_bill_date',
        header: t('billing.accounts.columns.next_bill', 'Next bill'),
        cell: ({ row }) => formatBillingDay(row.original.next_bill_date, locale),
      },
      {
        accessorKey: 'balance_due',
        header: t('billing.accounts.columns.balance_due', 'Balance due'),
        cell: ({ row }) =>
          row.original.billing_mode === 'prepaid' ? (
            <span className="text-muted-foreground">-</span>
          ) : (
            <span className="tabular-nums">{formatBillingMoney(row.original.balance_due ?? 0, row.original.currency_code, locale)}</span>
          ),
      },
      {
        accessorKey: 'is_active',
        header: t('billing.accounts.columns.status', 'Status'),
        cell: ({ row }) =>
          row.original.is_active ? (
            <Tag variant="success">{t('billing.common.active', 'Active')}</Tag>
          ) : (
            <Tag variant="default">{t('billing.common.inactive', 'Inactive')}</Tag>
          ),
      },
    ],
    [t, locale],
  )

  if (!target) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {t('billing.customerAccounts.noCustomer', 'No customer context available.')}
      </p>
    )
  }

  if (error) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 p-4 text-sm text-status-error-text">
        <span>{error}</span>
        <Button type="button" variant="outline" size="sm" onClick={retry}>
          {t('billing.customerAccounts.retry', 'Retry')}
        </Button>
      </div>
    )
  }

  return (
    <div data-testid="billing-customer-accounts">
      <DataTable<AccountRow>
        embedded
        columns={columns}
        data={rows}
        isLoading={loading}
        onRowClick={(row) => router.push(`/backend/billing/accounts/${encodeURIComponent(row.id)}`)}
        emptyState={
          <p className="p-4 text-sm text-muted-foreground">
            {t('billing.customerAccounts.empty', 'This customer has no billing accounts yet.')}
          </p>
        }
      />
    </div>
  )
}
