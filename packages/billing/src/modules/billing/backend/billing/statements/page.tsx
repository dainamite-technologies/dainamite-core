"use client"
import * as React from 'react'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatBillingDay } from '../../../lib/displayDate'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { BillingDataTable as DataTable } from '../../../components/BillingDataTable'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useLatestRequest } from '../../../components/useLatestRequest'
import { fetchAccountNames } from '../../../components/accountNames'
import { useServicePeriodEnd } from '../../../components/useBillingDisplaySettings'

/**
 * Consumption statements admin list (SPEC-002 P3). Non-fiscal period summaries
 * for prepaid accounts — opening / top-ups / usage / adjustments / charges /
 * closing, so every row adds up (#138).
 */

type StatementRow = {
  id: string
  bill_account_id: string
  period_start: string
  period_end: string
  currency_code: string
  opening_balance: string
  total_topups: string
  total_usage: string
  total_recurring: string
  /** Signed: manual adjustments + reversals in the window. */
  total_adjustments: string
  closing_balance: string
  status: string
}

type ListResponse = { items: StatementRow[]; total: number; totalPages: number }

export function statementStatusVariant(status: string): 'success' | 'info' {
  return status === 'sent' ? 'success' : 'info'
}

export default function BillingStatementsListPage() {
  const t = useT()
  const locale = useLocale()
  const periodEnd = useServicePeriodEnd()
  const router = useRouter()
  const [rows, setRows] = React.useState<StatementRow[]>([])
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(25)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [loading, setLoading] = React.useState(true)
  const [filters, setFilters] = React.useState<FilterValues>({})
  const [search, setSearch] = React.useState('')
  const [accountNames, setAccountNames] = React.useState<Record<string, string>>({})

  const filterDefs = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'status',
        label: t('billing.statements.filters.status', 'Status'),
        type: 'select',
        options: [
          { value: 'generated', label: t('billing.statements.status.generated', 'Generated') },
          { value: 'sent', label: t('billing.statements.status.sent', 'Sent') },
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
        sortField: 'periodEnd',
        sortDir: 'desc',
      })
      if (search.trim()) params.set('search', search.trim())
      if (typeof filters.status === 'string' && filters.status) params.set('status', filters.status)
      const result = await readApiResultOrThrow<ListResponse>(`/api/billing/statements?${params.toString()}`, {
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
  }, [requests, filters.status, page, pageSize, search])

  React.useEffect(() => {
    void loadRows()
  }, [loadRows])

  const columns = React.useMemo<ColumnDef<StatementRow>[]>(
    () => [
      {
        accessorKey: 'period_end',
        header: t('billing.statements.columns.period', 'Period'),
        cell: ({ row }) =>
          `${formatBillingDay(row.original.period_start, locale)} – ${periodEnd(row.original.period_end)}`,
      },
      {
        accessorKey: 'bill_account_id',
        header: t('billing.statements.columns.account', 'Account'),
        cell: ({ row }) => {
          const name = accountNames[row.original.bill_account_id]
          return name ? (
            <span className="text-sm">{name}</span>
          ) : (
            <span className="font-mono text-xs">{row.original.bill_account_id}</span>
          )
        },
      },
      {
        accessorKey: 'opening_balance',
        header: t('billing.statements.columns.opening', 'Opening'),
        cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.opening_balance}</span>,
      },
      {
        accessorKey: 'total_topups',
        header: t('billing.statements.columns.topups', 'Top-ups'),
        cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.total_topups}</span>,
      },
      {
        accessorKey: 'total_usage',
        header: t('billing.statements.columns.usage', 'Usage'),
        cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.total_usage}</span>,
      },
      {
        accessorKey: 'total_adjustments',
        header: t('billing.statements.columns.adjustments', 'Adjustments'),
        cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.total_adjustments}</span>,
      },
      {
        // Charges are taken AT the bill date — in-advance ones cover the next period (#138).
        accessorKey: 'total_recurring',
        header: t('billing.statements.columns.charges_on_bill_date', 'Charges (taken on bill date)'),
        cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.total_recurring}</span>,
      },
      {
        accessorKey: 'closing_balance',
        header: t('billing.statements.columns.closing', 'Closing'),
        cell: ({ row }) => (
          <span className="font-mono tabular-nums">
            {row.original.closing_balance} {row.original.currency_code}
          </span>
        ),
      },
      {
        accessorKey: 'status',
        header: t('billing.statements.columns.status', 'Status'),
        cell: ({ row }) => (
          <Tag variant={statementStatusVariant(row.original.status)}>
            {t(`billing.statements.status.${row.original.status}`, row.original.status)}
          </Tag>
        ),
      },
    ],
    [t, accountNames, locale, periodEnd],
  )

  return (
    <Page>
      <PageBody>
        <DataTable
          title={t('billing.statements.title', 'Statements')}
          refreshButton={{
            label: t('billing.common.refresh', 'Refresh'),
            onRefresh: loadRows,
            isRefreshing: loading,
          }}
          columnChooser={{ auto: true }}
          perspective={{ tableId: 'billing-statements' }}
          columns={columns}
          data={rows}
          onRowClick={(row) => router.push(`/backend/billing/statements/${row.id}`)}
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
