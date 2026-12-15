"use client"
import * as React from 'react'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { BillingDataTable as DataTable } from '../BillingDataTable'
import { useLatestRequest } from '../useLatestRequest'
import { formatBillingDay } from '../../lib/displayDate'
import { formatBillingMoney } from '../../lib/displayMoney'
import { CUSTOMER_ACCOUNTS_PAGE_SIZE, customerBillingAccountsUrl, type CustomerTabTarget } from '../../lib/customerTab'

type AccountRow = {
  id: string
  name: string
  currency_code: string
  billing_mode: 'postpaid' | 'prepaid'
  next_bill_date: string
  balance_due: string
  is_active: boolean
}

type Answer = { key: string | null; failed: boolean; rows: AccountRow[]; total: number; totalPages: number }

type ListResponse = { items?: AccountRow[]; total?: number; totalPages?: number }

/** Every billing account of one customer; a row opens the account. */
export function CustomerAccountsTable({ customerId, customerKind }: { customerId: string; customerKind: CustomerTabTarget['kind'] }) {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const [page, setPage] = React.useState(1)
  const [attempt, setAttempt] = React.useState(0)
  // The last answer, with the request it belongs to: rows of the previous page
  // stay on screen while the next one loads.
  const requestKey = `${customerId}:${customerKind}:${page}:${attempt}`
  const [answer, setAnswer] = React.useState<Answer>({ key: null, failed: false, rows: [], total: 0, totalPages: 1 })

  const requests = useLatestRequest()
  React.useEffect(() => {
    const request = requests.begin()
    readApiResultOrThrow<ListResponse>(customerBillingAccountsUrl({ id: customerId, kind: customerKind }, page), {
      signal: request.signal,
    })
      .then((result) => {
        if (!request.isCurrent()) return
        setAnswer({
          key: requestKey,
          failed: false,
          rows: result.items ?? [],
          total: result.total ?? 0,
          totalPages: result.totalPages ?? 1,
        })
      })
      .catch(() => {
        if (request.isCurrent()) setAnswer((previous) => ({ ...previous, key: requestKey, failed: true }))
      })
  }, [customerId, customerKind, page, requestKey, requests])
  const loading = answer.key !== requestKey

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

  if (answer.failed && !loading) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 p-4 text-sm text-status-error-text">
        <span>{t('billing.customerAccounts.loadError', 'Could not load the billing accounts.')}</span>
        <Button type="button" variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>
          {t('billing.customerAccounts.retry', 'Retry')}
        </Button>
      </div>
    )
  }

  return (
    <DataTable<AccountRow>
      embedded
      columns={columns}
      data={answer.rows}
      isLoading={loading}
      onRowClick={(row) => router.push(`/backend/billing/accounts/${encodeURIComponent(row.id)}`)}
      pagination={{ page, pageSize: CUSTOMER_ACCOUNTS_PAGE_SIZE, total: answer.total, totalPages: answer.totalPages, onPageChange: setPage }}
      emptyState={
        <p className="p-4 text-sm text-muted-foreground">
          {t('billing.customerAccounts.empty', 'This customer has no billing accounts yet.')}
        </p>
      }
    />
  )
}
