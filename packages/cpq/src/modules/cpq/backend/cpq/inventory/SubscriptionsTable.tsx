"use client"
import * as React from 'react'
import { useLocale, useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { CpqDataTable } from '../../../components/CpqDataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { useCpqListData } from '../../../components/CpqListView'
import { useCpqRowActions } from '../../../components/useCpqRowActions'
import { StatusBadge, buildInventoryStatusOptions, formatCurrency } from './shared'
import { billingCycleText } from '../../../lib/statusActionText'
import { subscriptionStartDay } from '../../../lib/subscriptionStartDay'
import { CustomerLink } from '../../../components/CustomerLink'

// `all` is a sentinel value because Radix Select disallows empty strings
// as option values. We map it back to "no filter" before writing to the
// query.
function buildExpiringWindows(t: TranslateFn): { value: string; label: string }[] {
  return [
    { value: 'all', label: t('cpq.inventory.subscriptions.expiring.all', 'All subscriptions') },
    { value: '7', label: t('cpq.inventory.subscriptions.expiring.in7Days', 'Expiring in 7 days') },
    { value: '14', label: t('cpq.inventory.subscriptions.expiring.in14Days', 'Expiring in 14 days') },
    { value: '30', label: t('cpq.inventory.subscriptions.expiring.in30Days', 'Expiring in 30 days') },
    { value: '60', label: t('cpq.inventory.subscriptions.expiring.in60Days', 'Expiring in 60 days') },
    { value: '90', label: t('cpq.inventory.subscriptions.expiring.in90Days', 'Expiring in 90 days') },
  ]
}

type Subscription = {
  id: string
  code: string
  name: string
  customerId: string | null
  /** The customer's display name and kind (spec 2026-12-15 C2); null when it cannot be read. */
  customerName?: string | null
  customerKind?: string | null
  status: string
  mrcAmount: number
  nrcAmount: number
  billingCycle: string
  currencyCode: string
  startDate: string | null
  /** Shown as the Start Date when the subscription has no start date of its own. */
  activatedAt?: string | null
  currentTermEnd: string | null
}

const PAGE_SIZE = 50

const SUBSCRIPTION_STATUSES = ['pending', 'active', 'paused', 'suspended', 'grace', 'terminated', 'expired', 'cancelled'] as const
/** Mirrors `INVENTORY_BILLING_CYCLES` (services/types.ts, server side). */
const BILLING_CYCLES = ['monthly', 'quarterly', 'annually'] as const

function buildFilterParams(values: FilterValues, params: URLSearchParams) {
  if (typeof values.status === 'string' && values.status) {
    params.set('status', values.status)
  }
  if (typeof values.billingCycle === 'string' && values.billingCycle.trim()) {
    params.set('billingCycle', values.billingCycle.trim())
  }
  // Expiring window: replaces the standalone /expiring page. Save as a
  // perspective ("Expiring 30d", "Expiring 90d", …) for quick recall.
  if (typeof values.expiringWithinDays === 'string' && values.expiringWithinDays) {
    params.set('expiringWithinDays', values.expiringWithinDays)
  }
}

export function SubscriptionsTable() {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()

  const data = useCpqListData<Subscription>({
    endpoint: '/api/cpq/inventory/subscriptions',
    pageSize: PAGE_SIZE,
    buildFilterParams,
    loadErrorMessage: t('cpq.inventory.subscriptions.error.load', 'Failed to load subscriptions'),
  })

  // Subscriptions are lifecycle-managed: ending an active one is a terminate
  // (status action), not a delete. The API itself does not refuse deleting an
  // active subscription (a delete also ends its billing), so the UI offers
  // Delete only from states without a running service (grace keeps it on).
  const rowActionsApi = useCpqRowActions<Subscription>({
    endpoint: '/api/cpq/inventory/subscriptions',
    entityName: t('cpq.inventory.subscriptions.entityName', 'subscription'),
    editHref: (row) => `/backend/cpq/inventory/subscriptions/${row.id}`,
    onReload: data.reload,
    canDelete: (row) => row.status !== 'active' && row.status !== 'grace',
  })

  const filters = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'status',
        label: t('cpq.inventory.filters.status', 'Status'),
        type: 'select',
        options: buildInventoryStatusOptions(t, SUBSCRIPTION_STATUSES),
      },
      {
        id: 'billingCycle',
        label: t('cpq.inventory.filters.billingCycle', 'Billing Cycle'),
        type: 'select',
        options: BILLING_CYCLES.map((cycle) => ({ value: cycle, label: billingCycleText(t, cycle) })),
      },
      {
        id: 'expiringWithinDays',
        label: t('cpq.inventory.filters.expiringWithinDays', 'Expiring within (days)'),
        type: 'select',
        // Pick from common renewal-watch windows. Backend caps at 365.
        options: [
          { value: '7', label: t('cpq.inventory.filters.days7', '7 days') },
          { value: '14', label: t('cpq.inventory.filters.days14', '14 days') },
          { value: '30', label: t('cpq.inventory.filters.days30', '30 days') },
          { value: '60', label: t('cpq.inventory.filters.days60', '60 days') },
          { value: '90', label: t('cpq.inventory.filters.days90', '90 days') },
        ],
      },
    ],
    [t],
  )

  const columns = React.useMemo<ColumnDef<Subscription>[]>(
    () => [
      {
        accessorKey: 'code',
        header: t('cpq.inventory.subscriptions.table.code', 'Code'),
        cell: ({ row }) => <span className="text-muted-foreground">{row.original.code}</span>,
      },
      {
        accessorKey: 'name',
        header: t('cpq.inventory.subscriptions.table.name', 'Name'),
        cell: ({ row }) => <span className="font-medium text-primary">{row.original.name}</span>,
      },
      {
        id: 'customer',
        header: t('cpq.inventory.subscriptions.table.customer', 'Customer'),
        cell: ({ row }) => (
          <CustomerLink
            className="text-sm"
            customerId={row.original.customerId}
            customerKind={row.original.customerKind}
            name={row.original.customerName}
          />
        ),
      },
      {
        accessorKey: 'status',
        header: t('cpq.inventory.subscriptions.table.status', 'Status'),
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
      },
      {
        id: 'mrc',
        header: t('cpq.inventory.subscriptions.table.mrc', 'MRC'),
        cell: ({ row }) => (
          <span className="font-mono">
            {formatCurrency(row.original.mrcAmount, row.original.currencyCode || 'USD')}
          </span>
        ),
      },
      {
        accessorKey: 'billingCycle',
        header: t('cpq.inventory.subscriptions.table.billing', 'Billing'),
        cell: ({ row }) => <span>{billingCycleText(t, row.original.billingCycle)}</span>,
      },
      {
        accessorKey: 'startDate',
        header: t('cpq.inventory.subscriptions.table.startDate', 'Start Date'),
        cell: ({ row }) => {
          // No start date of its own: the activation day (UI test follow-up U5).
          const day = subscriptionStartDay(row.original)
          return <span>{formatDisplayDate(day, locale) ?? '—'}</span>
        },
      },
      {
        accessorKey: 'currentTermEnd',
        header: t('cpq.inventory.subscriptions.table.termEnd', 'Term End'),
        cell: ({ row }) => (
          <span>
            {formatDisplayDate(row.original.currentTermEnd?.slice(0, 10), locale) ?? '—'}
          </span>
        ),
      },
    ],
    [t, locale],
  )

  // One-click "Expiring within" picker that writes into the same filter
  // key the FilterBar uses (`expiringWithinDays`). Operators get instant
  // access without opening the filter overlay, and the value still rides
  // into perspectives because it's stored in `data.filterValues`.
  const currentExpiring = typeof data.filterValues.expiringWithinDays === 'string' && data.filterValues.expiringWithinDays
    ? data.filterValues.expiringWithinDays
    : 'all'
  const onExpiringChange = (value: string) => {
    const next: FilterValues = { ...data.filterValues }
    if (value && value !== 'all') next.expiringWithinDays = value
    else delete next.expiringWithinDays
    data.setFilterValues(next)
  }

  // Render the picker inline with the DataTable's title-row actions
  // (right next to Refresh / kebab menu) so it sits flush with the
  // card chrome instead of floating outside.
  const expiringWindows = React.useMemo(() => buildExpiringWindows(t), [t])
  const expiringPicker = (
    <Select value={currentExpiring} onValueChange={onExpiringChange}>
      <SelectTrigger className="h-9 w-[200px]">
        <SelectValue placeholder={t('cpq.inventory.subscriptions.expiring.all', 'All subscriptions')} />
      </SelectTrigger>
      <SelectContent>
        {expiringWindows.map((w) => (
          <SelectItem key={w.value} value={w.value}>
            {w.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )

  return (
    <>
      {rowActionsApi.ConfirmDialogElement}
      <CpqDataTable<Subscription>
      title={t('cpq.inventory.subscriptions', 'Subscriptions')}
      actions={expiringPicker}
      refreshButton={{
        label: t('cpq.inventory.actions.refresh', 'Refresh'),
        onRefresh: data.reload,
        isRefreshing: data.isLoading,
      }}
      columns={columns}
      data={data.rows}
      searchValue={data.search}
      onSearchChange={data.setSearch}
      searchPlaceholder={t('cpq.inventory.subscriptions.search.placeholder', 'Search subscriptions...')}
      filters={filters}
      filterValues={data.filterValues}
      onFiltersApply={data.setFilterValues}
      onFiltersClear={data.clearFilters}
      sorting={data.sorting}
      onSortingChange={data.setSorting}
      onRowClick={(row) => router.push(`/backend/cpq/inventory/subscriptions/${row.id}`)}
      rowActions={(row) => <RowActions items={rowActionsApi.buildItems(row)} />}
      perspective={{ tableId: 'cpq.inventory.subscriptions.list' }}
      columnChooser={{ auto: true }}
      pagination={{
        page: data.page,
        pageSize: PAGE_SIZE,
        total: data.total,
        totalPages: data.totalPages,
        onPageChange: data.setPage,
        durationMs: data.durationMs,
      }}
      isLoading={data.isLoading}
      emptyState={
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
          {t('cpq.inventory.subscriptions.empty', 'No subscriptions found.')}
        </div>
      }
    />
    </>
  )
}
