"use client"
import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Plus } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatBillingDay } from '../../../lib/displayDate'
import { formatBillingMoney } from '../../../lib/displayMoney'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { BillingDataTable as DataTable } from '../../../components/BillingDataTable'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Button } from '@open-mercato/ui/primitives/button'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { CustomerLabel } from '../../../components/CustomerLabel'
import { AccountBillingPill } from '../../../components/account/AccountBillingPill'
import { localTodayIso } from '../../../lib/dateOnly'
import { accountCycleSpec, rowCycle } from '../../../lib/accountCycle'
import type { BillCycle } from '../../../lib/billCycle'
import { useBillCycleSummary } from '../../../components/account/useBillCycleSummary'
import { fetchCustomerNames } from '../../../components/customerNames'
import { useLatestRequest } from '../../../components/useLatestRequest'
import type { CustomerSummary } from '../../../lib/customerLookup'

/**
 * Billing Accounts admin list.
 *
 * Search + filter by bill cycle / currency / active state, and the
 * accounts that need attention (spec 2026-12-15 B1: funding state,
 * shortfall, suspended lines, overdue). The "New account" CTA opens the
 * create page; rows link into the detail page for inspect + edit + soft-delete.
 */

// API list rows are snake_case — the billing list endpoints project
// raw column names (see `api/accounts/route.ts` `fields`).
type BillingAccountRow = {
  id: string
  customer_id: string
  customer_kind: 'company' | 'person'
  name: string
  currency_code: string
  bill_cycle: BillCycle
  bill_cycle_interval: number
  bill_cycle_day: string | null
  invoice_email: string
  next_bill_date: string
  last_bill_date: string | null
  billing_mode: 'postpaid' | 'prepaid'
  // Spec F (F8): open receivables and the overdue subset.
  balance_due?: string
  overdue_amount?: string
  // Spec 2026-12-15 B1: funding (prepaid `reserve` mode) and suspended lines.
  funding_state?: FundingState | null
  grace_until?: string | null
  unfunded_from?: string | null
  shortfall?: string | null
  suspended_items?: number
  is_active: boolean
  created_at: string
}

type FundingState = 'not_started' | 'funded' | 'grace' | 'lapsed'

const FUNDING_TAG_VARIANT: Record<FundingState, 'success' | 'warning' | 'error' | 'neutral'> = {
  not_started: 'neutral',
  funded: 'success',
  grace: 'warning',
  lapsed: 'error',
}

/** The comma-separated `fundingState` query value of the multi-select filter. */
function fundingStateParam(value: unknown): string | null {
  const values = Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : []
  const cleaned = values.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  return cleaned.length > 0 ? cleaned.join(',') : null
}

type ListResponse = {
  items: BillingAccountRow[]
  total: number
  totalPages: number
}

export default function BillingAccountsListPage() {
  const t = useT()
  const locale = useLocale()
  const today = React.useMemo(() => localTodayIso(), [])
  const summarizeCycle = useBillCycleSummary()
  const router = useRouter()
  const [rows, setRows] = React.useState<BillingAccountRow[]>([])
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(25)
  const [filters, setFilters] = React.useState<FilterValues>({})
  const [search, setSearch] = React.useState('')
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [loading, setLoading] = React.useState(true)
  const [customerNames, setCustomerNames] = React.useState<Record<string, CustomerSummary>>({})
  const [customerNamesPending, setCustomerNamesPending] = React.useState(true)

  const filterDefs = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'billCycle',
        label: t('billing.accounts.filters.cycle', 'Bill cycle'),
        type: 'select',
        options: [
          { value: 'daily', label: t('billing.cycle.daily', 'Daily') },
          { value: 'weekly', label: t('billing.cycle.weekly', 'Weekly') },
          { value: 'monthly', label: t('billing.cycle.monthly', 'Monthly') },
          { value: 'annually', label: t('billing.cycle.annually', 'Annually') },
        ],
      },
      {
        id: 'currencyCode',
        label: t('billing.accounts.filters.currency', 'Currency'),
        type: 'text',
      },
      {
        id: 'customerKind',
        label: t('billing.accounts.filters.customer_kind', 'Customer type'),
        type: 'select',
        options: [
          { value: 'company', label: t('billing.accounts.kind.company', 'Company') },
          { value: 'person', label: t('billing.accounts.kind.person', 'Person') },
        ],
      },
      {
        id: 'billingMode',
        label: t('billing.accounts.columns.mode', 'Mode'),
        type: 'select',
        options: [
          { value: 'postpaid', label: t('billing.mode.postpaid', 'Postpaid') },
          { value: 'prepaid', label: t('billing.mode.prepaid', 'Prepaid') },
        ],
      },
      {
        id: 'needsAttention',
        label: t('billing.accounts.filters.needs_attention', 'Needs attention'),
        type: 'select',
        options: [{ value: 'true', label: t('billing.common.yes', 'Yes') }],
      },
      {
        id: 'hasOverdue',
        label: t('billing.accounts.filters.has_overdue', 'Has overdue'),
        type: 'select',
        options: [{ value: 'true', label: t('billing.common.yes', 'Yes') }],
      },
      {
        id: 'fundingState',
        label: t('billing.accounts.filters.funding_state', 'Funding state'),
        type: 'select',
        multiple: true,
        options: [
          { value: 'not_started', label: t('billing.funding.state.not_started', 'Not started') },
          { value: 'funded', label: t('billing.funding.state.funded', 'Funded') },
          { value: 'grace', label: t('billing.funding.state.grace', 'Grace') },
          { value: 'lapsed', label: t('billing.funding.state.lapsed', 'Lapsed') },
        ],
      },
      {
        id: 'hasShortfall',
        label: t('billing.accounts.filters.has_shortfall', 'Has shortfall'),
        type: 'select',
        options: [{ value: 'true', label: t('billing.common.yes', 'Yes') }],
      },
      {
        id: 'suspended',
        label: t('billing.accounts.filters.suspended', 'Suspended lines'),
        type: 'select',
        options: [{ value: 'true', label: t('billing.common.yes', 'Yes') }],
      },
      {
        id: 'isActive',
        label: t('billing.accounts.filters.active', 'Active'),
        type: 'select',
        options: [
          { value: 'true', label: t('billing.common.active', 'Active') },
          { value: 'false', label: t('billing.common.inactive', 'Inactive') },
        ],
      },
    ],
    [t],
  )

  // Last-issued request wins: a saved Perspective applies its filters after
  // the first load, and the unfiltered answer must not replace the filtered one.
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
      if (typeof filters.billCycle === 'string' && filters.billCycle) {
        params.set('billCycle', filters.billCycle)
      }
      if (typeof filters.currencyCode === 'string' && filters.currencyCode.trim()) {
        params.set('currencyCode', filters.currencyCode.trim().toUpperCase())
      }
      if (typeof filters.billingMode === 'string' && filters.billingMode) {
        params.set('billingMode', filters.billingMode)
      }
      if (typeof filters.customerKind === 'string' && filters.customerKind) {
        params.set('customerKind', filters.customerKind)
      }
      if (filters.hasOverdue === 'true') params.set('hasOverdue', 'true')
      if (filters.needsAttention === 'true') params.set('needsAttention', 'true')
      if (filters.hasShortfall === 'true') params.set('hasShortfall', 'true')
      if (filters.suspended === 'true') params.set('suspended', 'true')
      const fundingState = fundingStateParam(filters.fundingState)
      if (fundingState) params.set('fundingState', fundingState)
      if (filters.isActive === 'true') params.set('isActive', 'true')
      if (filters.isActive === 'false') params.set('isActive', 'false')
      const result = await readApiResultOrThrow<ListResponse>(
        `/api/billing/accounts?${params.toString()}`,
        { signal: request.signal },
      )
      if (!request.isCurrent()) return
      const items = result.items ?? []
      setRows(items)
      setTotal(result.total ?? 0)
      setTotalPages(result.totalPages ?? 1)
      // One batched lookup per customer kind for the whole page (no N+1).
      // Names arrive after the rows; until then a placeholder is shown, and
      // a customer the lookup cannot find reads "Unknown customer".
      setCustomerNamesPending(true)
      void fetchCustomerNames(
        items.map((row) => ({ customerId: row.customer_id, customerKind: row.customer_kind })),
      ).then((names) => {
        if (!request.isCurrent()) return
        setCustomerNames(names)
        setCustomerNamesPending(false)
      })
    } catch (err) {
      // A superseded (aborted) request is not an error.
      if (!request.isCurrent()) return
      throw err
    } finally {
      if (request.isCurrent()) setLoading(false)
    }
  }, [
    requests,
    filters.billCycle,
    filters.currencyCode,
    filters.billingMode,
    filters.customerKind,
    filters.isActive,
    filters.hasOverdue,
    filters.needsAttention,
    filters.hasShortfall,
    filters.suspended,
    filters.fundingState,
    page,
    pageSize,
    search,
  ])

  React.useEffect(() => {
    void loadRows()
  }, [loadRows])

  const columns = React.useMemo<ColumnDef<BillingAccountRow>[]>(
    () => [
      {
        accessorKey: 'name',
        header: t('billing.accounts.columns.name', 'Name'),
        cell: ({ row }) => (
          <span className="text-sm font-medium text-primary">{row.original.name}</span>
        ),
      },
      {
        accessorKey: 'customer_id',
        header: t('billing.accounts.columns.customer', 'Customer'),
        cell: ({ row }) => (
          <CustomerLabel
            customerId={row.original.customer_id}
            customerKind={row.original.customer_kind ?? 'company'}
            name={customerNames[row.original.customer_id]?.name}
            pending={customerNamesPending}
          />
        ),
      },
      {
        accessorKey: 'currency_code',
        header: t('billing.accounts.columns.currency', 'Currency'),
      },
      {
        accessorKey: 'bill_cycle',
        header: t('billing.accounts.columns.cycle', 'Cycle'),
        cell: ({ row }) => summarizeCycle(accountCycleSpec(rowCycle(row.original))),
      },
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
        id: 'billing_state',
        header: t('billing.accounts.columns.billing', 'Billing'),
        cell: ({ row }) => <AccountBillingPill account={row.original} today={today} />,
      },
      {
        accessorKey: 'balance_due',
        header: t('billing.accounts.columns.balance_due', 'Balance due'),
        cell: ({ row }) =>
          row.original.billing_mode === 'prepaid' ? (
            <span className="text-muted-foreground">—</span>
          ) : (
            <span className="tabular-nums">
              {formatBillingMoney(row.original.balance_due ?? 0, row.original.currency_code, locale)}
            </span>
          ),
      },
      {
        accessorKey: 'overdue_amount',
        header: t('billing.accounts.columns.overdue', 'Overdue'),
        cell: ({ row }) => {
          const overdue = Number(row.original.overdue_amount ?? 0)
          if (row.original.billing_mode === 'prepaid' || !(overdue > 0)) {
            return <span className="text-muted-foreground">—</span>
          }
          return (
            <span className="font-medium tabular-nums text-status-error-text">
              {formatBillingMoney(overdue, row.original.currency_code, locale)}
            </span>
          )
        },
      },
      {
        id: 'funding_state',
        accessorKey: 'funding_state',
        header: t('billing.accounts.columns.funding', 'Funding'),
        cell: ({ row }) => {
          const state = row.original.funding_state
          if (!state) return <span className="text-muted-foreground">—</span>
          return <Tag variant={FUNDING_TAG_VARIANT[state] ?? 'neutral'}>{t(`billing.funding.state.${state}`, state)}</Tag>
        },
      },
      {
        id: 'shortfall',
        accessorKey: 'shortfall',
        header: t('billing.accounts.columns.shortfall', 'Shortfall'),
        cell: ({ row }) => {
          const shortfall = Number(row.original.shortfall ?? 0)
          if (row.original.shortfall == null || !(shortfall > 0)) {
            return <span className="text-muted-foreground">—</span>
          }
          return (
            <span className="font-medium tabular-nums text-status-error-text">
              {formatBillingMoney(shortfall, row.original.currency_code, locale)}
            </span>
          )
        },
      },
      {
        id: 'grace_until',
        accessorKey: 'grace_until',
        header: t('billing.accounts.columns.grace_until', 'Grace until'),
        cell: ({ row }) =>
          row.original.grace_until ? (
            formatBillingDay(row.original.grace_until, locale)
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        id: 'suspended_items',
        accessorKey: 'suspended_items',
        header: t('billing.accounts.columns.suspended_items', 'Suspended lines'),
        // Off by default (column chooser): the Suspended lines filter finds them.
        meta: { hidden: true },
        cell: ({ row }) =>
          row.original.suspended_items ? (
            <span className="tabular-nums">{row.original.suspended_items}</span>
          ) : (
            <span className="text-muted-foreground">—</span>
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
    [customerNames, customerNamesPending, summarizeCycle, t, today, locale],
  )

  return (
    <Page>
      <PageBody>
        <DataTable
          title={t('billing.accounts.title', 'Billing Accounts')}
          actions={
            <Button asChild>
              <Link href="/backend/billing/accounts/create">
                <Plus size={16} />
                {t('billing.accounts.create.action', 'New account')}
              </Link>
            </Button>
          }
          refreshButton={{
            label: t('billing.common.refresh', 'Refresh'),
            onRefresh: loadRows,
            isRefreshing: loading,
          }}
          columnChooser={{ auto: true }}
          perspective={{ tableId: 'billing-accounts' }}
          columns={columns}
          data={rows}
          onRowClick={(row) => router.push(`/backend/billing/accounts/${row.id}`)}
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
