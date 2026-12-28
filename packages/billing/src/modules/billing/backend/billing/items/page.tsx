"use client"
import * as React from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { Plus } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { itemTypeTagLabel } from '../../../lib/itemLabels'
import { formatBillingDay } from '../../../lib/displayDate'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { BillingDataTable as DataTable } from '../../../components/BillingDataTable'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Button } from '@open-mercato/ui/primitives/button'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useLatestRequest } from '../../../components/useLatestRequest'
import { itemDetailHref } from '../../../lib/navigation'

/**
 * Billing Items admin list.
 *
 * Filters: type (one_time / recurring / usage), bill account, active.
 * Items are typically integration-driven (CPQ connector creates them
 * on subscription events), so the most common UI use is *inspecting*
 * what's there — but the "New item" CTA is available for manual
 * entry / one-off adjustments.
 */

// API list rows are snake_case (see `api/items/route.ts` `fields`).
type BillingItemRow = {
  id: string
  bill_account_id: string
  bill_account_name: string | null
  type: 'one_time' | 'recurring' | 'usage'
  description: string
  bill_start_date: string
  bill_end_date: string | null
  uom_code: string | null
  subscription_id: string | null
  source_ref: string | null
  charge_timing: 'in_advance' | 'in_arrears'
  is_active: boolean
  created_at: string
}

type ListResponse = {
  items: BillingItemRow[]
  total: number
  totalPages: number
}

function typeVariant(
  type: BillingItemRow['type'],
): 'default' | 'success' | 'warning' | 'info' {
  switch (type) {
    case 'recurring':
      return 'success'
    case 'one_time':
      return 'warning'
    case 'usage':
      return 'info'
    default:
      return 'default'
  }
}

export default function BillingItemsListPage() {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const searchParams = useSearchParams()
  // Deep-link from the account detail page: `?billAccountId=<id>` pre-
  // filters the list so the operator lands on "items for this account".
  const initialAccountId = searchParams.get('billAccountId') ?? ''

  const [rows, setRows] = React.useState<BillingItemRow[]>([])
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(25)
  const [filters, setFilters] = React.useState<FilterValues>(
    initialAccountId ? { billAccountId: initialAccountId } : {},
  )
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [loading, setLoading] = React.useState(true)
  const [search, setSearch] = React.useState('')

  // Resolve account id → name from the loaded rows (each carries
  // `bill_account_name` from the items route's afterList hook) so the
  // active `billAccountId` filter chip shows a name, not a UUID.
  const accountNames = React.useMemo(() => {
    const map: Record<string, string> = {}
    for (const r of rows) {
      if (r.bill_account_name) map[r.bill_account_id] = r.bill_account_name
    }
    return map
  }, [rows])

  const filterDefs = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'type',
        label: t('billing.items.filters.type', 'Type'),
        type: 'select',
        options: [
          { value: 'one_time', label: t('billing.items.type.one_time', 'One-time') },
          { value: 'recurring', label: t('billing.items.type.recurring', 'Recurring') },
          { value: 'usage', label: t('billing.items.type.usage', 'Usage') },
        ],
      },
      {
        id: 'billAccountId',
        label: t('billing.items.filters.account', 'Billing Account'),
        type: 'text',
        formatValue: (id: string) => accountNames[id] ?? id,
      },
      {
        id: 'subscriptionId',
        label: t('billing.items.filters.subscription', 'Subscription ID'),
        type: 'text',
      },
      {
        id: 'isActive',
        label: t('billing.items.filters.active', 'Active'),
        type: 'select',
        options: [
          { value: 'true', label: t('billing.common.active', 'Active') },
          { value: 'false', label: t('billing.common.inactive', 'Inactive') },
        ],
      },
    ],
    [t, accountNames],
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
      if (typeof filters.type === 'string' && filters.type) {
        params.set('type', filters.type)
      }
      if (typeof filters.billAccountId === 'string' && filters.billAccountId.trim()) {
        params.set('billAccountId', filters.billAccountId.trim())
      }
      if (typeof filters.subscriptionId === 'string' && filters.subscriptionId.trim()) {
        params.set('subscriptionId', filters.subscriptionId.trim())
      }
      if (filters.isActive === 'true' || filters.isActive === 'false') {
        params.set('isActive', String(filters.isActive))
      }
      const result = await readApiResultOrThrow<ListResponse>(`/api/billing/items?${params.toString()}`, {
        signal: request.signal,
      })
      if (!request.isCurrent()) return
      setRows(result.items ?? [])
      setTotal(result.total ?? 0)
      setTotalPages(result.totalPages ?? 1)
    } catch (err) {
      // A superseded (aborted) request is not an error.
      if (!request.isCurrent()) return
      throw err
    } finally {
      if (request.isCurrent()) setLoading(false)
    }
  }, [requests, filters.billAccountId, filters.isActive, filters.subscriptionId, filters.type, page, pageSize, search])

  React.useEffect(() => {
    void loadRows()
  }, [loadRows])

  const columns = React.useMemo<ColumnDef<BillingItemRow>[]>(
    () => [
      {
        accessorKey: 'description',
        header: t('billing.items.columns.description', 'Description'),
        cell: ({ row }) => (
          <span className="text-sm font-medium text-primary">
            {row.original.description}
          </span>
        ),
      },
      {
        accessorKey: 'type',
        header: t('billing.items.columns.type', 'Type'),
        cell: ({ row }) => (
          <Tag variant={typeVariant(row.original.type)}>{itemTypeTagLabel(t, row.original.type)}</Tag>
        ),
      },
      {
        accessorKey: 'charge_timing',
        header: t('billing.items.columns.timing', 'Timing'),
        cell: ({ row }) =>
          row.original.type === 'recurring' ? (
            <span className="text-sm">
              {row.original.charge_timing === 'in_arrears'
                ? t('billing.items.charge_timing.in_arrears', 'In arrears')
                : t('billing.items.charge_timing.in_advance', 'In advance')}
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        accessorKey: 'bill_account_id',
        header: t('billing.items.columns.account', 'Account'),
        cell: ({ row }) => (
          <Link
            href={`/backend/billing/accounts/${row.original.bill_account_id}`}
            className="text-sm text-primary hover:underline"
            onClick={(e) => e.stopPropagation()}
          >
            {row.original.bill_account_name ?? row.original.bill_account_id}
          </Link>
        ),
      },
      {
        accessorKey: 'bill_start_date',
        header: t('billing.items.columns.start', 'Start'),
        cell: ({ row }) => formatBillingDay(row.original.bill_start_date, locale),
      },
      {
        accessorKey: 'bill_end_date',
        header: t('billing.items.columns.end', 'End'),
        cell: ({ row }) => formatBillingDay(row.original.bill_end_date, locale),
      },
      {
        accessorKey: 'uom_code',
        header: t('billing.items.columns.uom', 'UoM'),
        cell: ({ row }) => row.original.uom_code ?? '—',
      },
      {
        accessorKey: 'is_active',
        header: t('billing.items.columns.status', 'Status'),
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

  return (
    <Page>
      <PageBody>
        <DataTable
          title={t('billing.items.title', 'Billing Items')}
          actions={
            <Button asChild>
              <Link href="/backend/billing/items/create">
                <Plus size={16} />
                {t('billing.items.create.action', 'New item')}
              </Link>
            </Button>
          }
          refreshButton={{
            label: t('billing.common.refresh', 'Refresh'),
            onRefresh: loadRows,
            isRefreshing: loading,
          }}
          columnChooser={{ auto: true }}
          perspective={{ tableId: 'billing-items' }}
          columns={columns}
          data={rows}
          onRowClick={(row) => router.push(itemDetailHref(row.id, { fromItemsList: true }))}
          isLoading={loading}
          pagination={{
            page,
            pageSize,
            total,
            totalPages,
            onPageChange: setPage,
          }}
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
