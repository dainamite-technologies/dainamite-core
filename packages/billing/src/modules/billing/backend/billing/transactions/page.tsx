"use client"
import * as React from 'react'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatBillingDateTime } from '../../../lib/displayDate'
import { formatBillingMoney } from '../../../lib/displayMoney'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { BillingDataTable as DataTable } from '../../../components/BillingDataTable'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { TransactionDescription } from '../../../components/TransactionDescription'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useLatestRequest } from '../../../components/useLatestRequest'
import { fetchAccountNames } from '../../../components/accountNames'

/**
 * Balance transactions admin list (SPEC-002). Read-only — the append-only
 * ledger is written by the command bus (real-time consume, top-up capture,
 * period close, manual adjustment). Each row links to its detail page so an
 * operator can trace a movement back to its source document.
 */

type TransactionRow = {
  id: string
  bill_account_id: string
  type: string
  amount: string
  currency_code: string
  balance_after: string
  description: string
  metadata: Record<string, unknown> | null
  created_at: string
}

type ListResponse = { items: TransactionRow[]; total: number; totalPages: number }

export function txnVariant(type: string): 'success' | 'info' | 'error' | 'neutral' | 'default' {
  if (type === 'topup' || type === 'adjustment') return 'success'
  if (type === 'usage') return 'info'
  if (type === 'reversal') return 'error'
  return 'neutral' // recurring / one_time
}

export default function BillingTransactionsListPage() {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const [rows, setRows] = React.useState<TransactionRow[]>([])
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(25)
  const [filters, setFilters] = React.useState<FilterValues>({})
  const [search, setSearch] = React.useState('')
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [loading, setLoading] = React.useState(true)
  const [accountNames, setAccountNames] = React.useState<Record<string, string>>({})

  const filterDefs = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'type',
        label: t('billing.transactions.filters.type', 'Type'),
        type: 'select',
        options: [
          { value: 'topup', label: t('billing.transactions.type.topup', 'Top-up') },
          { value: 'usage', label: t('billing.transactions.type.usage', 'Usage') },
          { value: 'recurring', label: t('billing.transactions.type.recurring', 'Recurring') },
          { value: 'one_time', label: t('billing.transactions.type.one_time', 'One-time') },
          { value: 'adjustment', label: t('billing.transactions.type.adjustment', 'Adjustment') },
          { value: 'reversal', label: t('billing.transactions.type.reversal', 'Reversal') },
          { value: 'invoice', label: t('billing.transactions.type.invoice', 'Invoice') },
        ],
      },
    ],
    [t],
  )

  const requests = useLatestRequest()
  const loadRows = React.useCallback(async () => {
    const request = requests.begin()
    setLoading(true)
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
        sortField: 'createdAt',
        sortDir: 'desc',
      })
      if (search.trim()) params.set('search', search.trim())
      if (typeof filters.type === 'string' && filters.type) params.set('type', filters.type)
      const result = await readApiResultOrThrow<ListResponse>(`/api/billing/transactions?${params.toString()}`, {
        signal: request.signal,
      })
      if (!request.isCurrent()) return
      const items = result.items ?? []
      setRows(items)
      setTotal(result.total ?? 0)
      setTotalPages(result.totalPages ?? 1)
      try {
        const names = await fetchAccountNames(items.map((r) => r.bill_account_id))
        setAccountNames((prev) => ({ ...prev, ...names }))
      } catch {
        // Name resolution is best-effort — fall back to the id in the cell.
      }
    } catch (err) {
      // A superseded (aborted) request is not an error.
      if (!request.isCurrent()) return
      throw err
    } finally {
      if (request.isCurrent()) setLoading(false)
    }
  }, [requests, filters.type, page, pageSize, search])

  React.useEffect(() => {
    void loadRows()
  }, [loadRows])

  const columns = React.useMemo<ColumnDef<TransactionRow>[]>(
    () => [
      {
        accessorKey: 'created_at',
        header: t('billing.transactions.columns.when', 'When'),
        cell: ({ row }) => formatBillingDateTime(row.original.created_at, locale),
      },
      {
        accessorKey: 'type',
        header: t('billing.transactions.columns.type', 'Type'),
        cell: ({ row }) => (
          <Tag variant={txnVariant(row.original.type)}>
            {t(`billing.transactions.type.${row.original.type}`, row.original.type)}
          </Tag>
        ),
      },
      {
        accessorKey: 'description',
        header: t('billing.transactions.columns.description', 'Description'),
        cell: ({ row }) => (
          <TransactionDescription description={row.original.description} metadata={row.original.metadata} />
        ),
      },
      {
        accessorKey: 'amount',
        header: t('billing.transactions.columns.amount', 'Amount'),
        cell: ({ row }) => (
          <span className="font-mono tabular-nums">
            {formatBillingMoney(row.original.amount, row.original.currency_code, locale)}
          </span>
        ),
      },
      {
        accessorKey: 'balance_after',
        header: t('billing.transactions.columns.balance_after', 'Balance'),
        cell: ({ row }) => (
          <span className="font-mono tabular-nums">
            {formatBillingMoney(row.original.balance_after, row.original.currency_code, locale)}
          </span>
        ),
      },
      {
        accessorKey: 'bill_account_id',
        header: t('billing.transactions.columns.account', 'Account'),
        cell: ({ row }) => {
          const name = accountNames[row.original.bill_account_id]
          return name ? (
            <span className="text-sm">{name}</span>
          ) : (
            <span className="font-mono text-xs">{row.original.bill_account_id}</span>
          )
        },
      },
    ],
    [t, accountNames, locale],
  )

  return (
    <Page>
      <PageBody>
        <DataTable
          title={t('billing.transactions.title', 'Transactions')}
          refreshButton={{
            label: t('billing.common.refresh', 'Refresh'),
            onRefresh: loadRows,
            isRefreshing: loading,
          }}
          columnChooser={{ auto: true }}
          perspective={{ tableId: 'billing-transactions' }}
          columns={columns}
          data={rows}
          onRowClick={(row) => router.push(`/backend/billing/transactions/${row.id}`)}
          isLoading={loading}
          pagination={{ page, pageSize, total, totalPages, onPageChange: setPage }}
          filters={filterDefs}
          filterValues={filters}
          onFiltersApply={(values) => {
            setPage(1)
            setFilters(values)
          }}
          onFiltersClear={() => {
            setPage(1)
            setFilters({})
          }}
          searchValue={search}
          onSearchChange={(value) => {
            setPage(1)
            setSearch(value)
          }}
        />
      </PageBody>
    </Page>
  )
}
