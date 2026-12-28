"use client"
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Plus, SlidersHorizontal } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatBillingDateTime } from '../lib/displayDate'
import { formatBillingMoney } from '../lib/displayMoney'
import { loadPrepaidStatus } from '../lib/prepaidStatus'
import { mayCall, QUIET_FORBIDDEN_HEADERS } from '../lib/featureAccess'
import { useFeatureAccess } from './useFeatureAccess'
import { useOptionalBillingSettings } from './useOptionalBillingSettings'
import { BillingDataTable as DataTable } from './BillingDataTable'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { TransactionDescription } from './TransactionDescription'
import { Button } from '@open-mercato/ui/primitives/button'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { StatCard, Stat } from './DetailFields'
import { ReservationPanel } from './ReservationPanel'
import { useLatestRequest } from './useLatestRequest'
import { useRegisteredComponent } from '@open-mercato/ui/backend/injection/useRegisteredComponent'
import { BILLING_PREPAID_BALANCE_CARD_HANDLE } from '../lib/componentHandles'

/**
 * Prepaid panel (SPEC-002 P4) injected into the Billing Account detail page
 * for `billing_mode='prepaid'` accounts: balance + status, credit status,
 * a top-up launcher, and the recent balance transactions. In funded prepaid
 * (spec 2026-12-10, UC-B2) it also shows the wallet reservation.
 */

type BalanceSnapshot = {
  balance: string
  balanceStatus: 'ok' | 'low' | 'exhausted'
  lowBalanceThreshold: string
  lastMovementAt: string | null
}

type CreditSnapshot = {
  mode: string
  creditLimit: string
  creditUsed: string
  availableCredit: string
  creditStatus: 'within_limit' | 'near_limit' | 'over_limit'
}

type TransactionRow = {
  id: string
  type: string
  amount: string
  balance_after: string
  currency_code?: string | null
  description: string
  metadata: Record<string, unknown> | null
  created_at: string
}

export type PrepaidBalanceCardProps = {
  balance: BalanceSnapshot | null
  credit: CreditSnapshot | null
  currencyCode: string
}

/**
 * The "Prepaid balance" card of the account's Balance tab: balance and its
 * status, low threshold, credit, last movement. Rendered through the UMES
 * handle `BILLING_PREPAID_BALANCE_CARD_HANDLE`, so an app can hide it
 * (`replacement` returning null) or wrap it; without an override it renders
 * as before.
 */
export function PrepaidBalanceCard({ balance, credit, currencyCode }: PrepaidBalanceCardProps) {
  const t = useT()
  const locale = useLocale()
  return (
    <StatCard title={t('billing.prepaid.panel.title', 'Prepaid balance')}>
      <Stat
        label={t('billing.prepaid.panel.balance', 'Balance')}
        value={
          <span className="flex items-center gap-2">
            <span className="font-mono tabular-nums">
              {formatBillingMoney(balance?.balance, currencyCode, locale)}
            </span>
            {balance ? (
              <Tag variant={balanceVariant(balance.balanceStatus)}>
                {t(`billing.prepaid.status.${balance.balanceStatus}`, balance.balanceStatus)}
              </Tag>
            ) : null}
          </span>
        }
      />
      <Stat
        label={t('billing.prepaid.panel.threshold', 'Low threshold')}
        value={
          <span className="font-mono tabular-nums">{formatBillingMoney(balance?.lowBalanceThreshold, currencyCode, locale)}</span>
        }
      />
      {credit ? (
        <Stat
          label={t('billing.prepaid.panel.credit', 'Credit')}
          value={
            <span className="flex items-center gap-2">
              <span className="font-mono tabular-nums">
                {formatBillingMoney(credit.creditUsed, currencyCode, locale)} / {formatBillingMoney(credit.creditLimit, currencyCode, locale)}
              </span>
              <Tag variant={creditVariant(credit.creditStatus)}>
                {t(`billing.prepaid.credit.${credit.creditStatus}`, credit.creditStatus)}
              </Tag>
            </span>
          }
        />
      ) : null}
      <Stat
        label={t('billing.prepaid.panel.last_movement', 'Last movement')}
        value={formatBillingDateTime(balance?.lastMovementAt, locale)}
      />
    </StatCard>
  )
}

function balanceVariant(status: string): 'success' | 'warning' | 'error' {
  if (status === 'low') return 'warning'
  if (status === 'exhausted') return 'error'
  return 'success'
}

function creditVariant(status: string): 'success' | 'warning' | 'error' {
  if (status === 'near_limit') return 'warning'
  if (status === 'over_limit') return 'error'
  return 'success'
}

function txnVariant(type: string): 'success' | 'info' | 'neutral' {
  if (type === 'topup' || type === 'adjustment') return 'success'
  if (type === 'usage') return 'info'
  return 'neutral'
}

export function PrepaidPanel({
  accountId,
  currencyCode,
  onChanged,
}: {
  accountId: string
  currencyCode: string
  /** After a top-up or adjustment, so the page can refresh what it shows about the account. */
  onChanged?: () => void
}) {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const [balance, setBalance] = React.useState<BalanceSnapshot | null>(null)
  const [credit, setCredit] = React.useState<CreditSnapshot | null>(null)
  // UMES handle: an app may hide or replace the balance card (stable per handle).
  const BalanceCard = useRegisteredComponent<PrepaidBalanceCardProps>(BILLING_PREPAID_BALANCE_CARD_HANDLE, PrepaidBalanceCard)
  const [rows, setRows] = React.useState<TransactionRow[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [loading, setLoading] = React.useState(true)
  const [search, setSearch] = React.useState('')
  const [topupOpen, setTopupOpen] = React.useState(false)
  const [amount, setAmount] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [adjustOpen, setAdjustOpen] = React.useState(false)
  const [adjAmount, setAdjAmount] = React.useState('')
  const [adjReason, setAdjReason] = React.useState('')
  const [adjSubmitting, setAdjSubmitting] = React.useState(false)
  // Reads and actions behind features the role may lack (Walix iteration 2,
  // B3). The framework toasts "Access denied" and throws on every 403, so a
  // route the role cannot use is not called at all (features from the shell
  // payload); without that payload the read goes out quietly and a 403 hides
  // only its own part.
  const creditAccess = useFeatureAccess('billing.credit.view')
  const topupAccess = useFeatureAccess('billing.topup.create')
  const adjustAccess = useFeatureAccess('billing.balance.adjust')
  // Spec 0 (E-D1): online top-ups need the optional payment gateways module,
  // reported by `GET /api/billing/settings` (`billing.settings.view`). Read
  // only for a role that may start a top-up; a role that may not read the
  // settings gets no Top up button (nothing tells it a gateway exists).
  const settings = useOptionalBillingSettings<{ capabilities?: { gatewayTopups?: boolean } }>(mayCall(topupAccess))
  const gatewayTopups = settings?.capabilities?.gatewayTopups === true
  const pageSize = 10
  // The reservation and the page follow the balance: both reload after a change.
  const [fundingKey, setFundingKey] = React.useState(0)
  const balanceChanged = React.useCallback(() => {
    setFundingKey((key) => key + 1)
    onChanged?.()
  }, [onChanged])

  // Balance and credit load independently: a role without `billing.credit.view`
  // still sees the balance; the credit row is hidden and credit-status is not
  // called (no 403, no toast).
  const canReadCredit = mayCall(creditAccess)
  // The status loads once while the features are still loading (credit
  // skipped) and again once access is known; the answers arrive in any
  // order, so only the latest request writes (the first one could otherwise
  // clear the credit row last).
  const statusRequests = useLatestRequest()
  const loadStatus = React.useCallback(async () => {
    const request = statusRequests.begin()
    const status = await loadPrepaidStatus(
      () => readApiResultOrThrow<BalanceSnapshot>(`/api/billing/accounts/${accountId}/balance`),
      canReadCredit
        ? () =>
            readApiResultOrThrow<CreditSnapshot>(`/api/billing/accounts/${accountId}/credit-status`, {
              headers: { ...QUIET_FORBIDDEN_HEADERS },
            })
        : null,
    )
    if (!request.isCurrent()) return
    // A failed refresh keeps the balance shown before; a credit read the role
    // may not do stays hidden.
    setBalance((previous) => status.balance ?? previous)
    setCredit(status.credit)
  }, [accountId, canReadCredit, statusRequests])

  const transactionRequests = useLatestRequest()
  const loadTransactions = React.useCallback(async () => {
    const request = transactionRequests.begin()
    setLoading(true)
    try {
      const result = await readApiResultOrThrow<{
        items: TransactionRow[]
        total: number
        totalPages: number
      }>(
        `/api/billing/transactions?billAccountId=${accountId}&page=${page}` +
          `&pageSize=${pageSize}&sortField=createdAt&sortDir=desc` +
          (search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''),
        { signal: request.signal },
      )
      if (!request.isCurrent()) return
      setRows(result.items ?? [])
      setTotal(result.total ?? 0)
      setTotalPages(result.totalPages ?? 1)
    } catch (err) {
      // A superseded (aborted) request is not an error.
      if (request.isCurrent()) throw err
    } finally {
      if (request.isCurrent()) setLoading(false)
    }
  }, [transactionRequests, accountId, page, search])

  React.useEffect(() => {
    void loadStatus().catch(() => undefined)
  }, [loadStatus])
  React.useEffect(() => {
    void loadTransactions()
  }, [loadTransactions])

  const handleTopup = React.useCallback(async () => {
    const value = Number.parseFloat(amount)
    if (!Number.isFinite(value) || value <= 0) {
      flash(t('billing.prepaid.topup.invalid', 'Enter a positive amount'), 'error')
      return
    }
    setSubmitting(true)
    try {
      const res = await apiCallOrThrow<{ redirectUrl?: string | null }>(
        `/api/billing/accounts/${accountId}/topups`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            amount: value,
            successUrl: typeof window !== 'undefined' ? window.location.href : undefined,
            cancelUrl: typeof window !== 'undefined' ? window.location.href : undefined,
          }),
        },
      )
      const redirectUrl = res.result?.redirectUrl
      if (redirectUrl && typeof window !== 'undefined') {
        window.location.href = redirectUrl
        return
      }
      flash(t('billing.prepaid.topup.created', 'Top-up session created'), 'success')
      setTopupOpen(false)
      setAmount('')
      void loadStatus().catch(() => undefined)
      void loadTransactions()
      balanceChanged()
    } catch (err) {
      const { message } = normalizeCrudServerError(err)
      flash(message || t('billing.prepaid.topup.error', 'Top-up failed'), 'error')
    } finally {
      setSubmitting(false)
    }
  }, [accountId, amount, balanceChanged, loadStatus, loadTransactions, t])

  const handleAdjust = React.useCallback(async () => {
    const value = Number.parseFloat(adjAmount)
    if (!Number.isFinite(value) || value === 0) {
      flash(t('billing.prepaid.adjust.invalid_amount', 'Enter a non-zero amount'), 'error')
      return
    }
    if (!adjReason.trim()) {
      flash(t('billing.prepaid.adjust.invalid_description', 'Enter a reason'), 'error')
      return
    }
    setAdjSubmitting(true)
    try {
      await apiCallOrThrow('/api/billing/transactions/adjust', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          billAccountId: accountId,
          amount: value,
          description: adjReason.trim(),
        }),
      })
      flash(t('billing.prepaid.adjust.success', 'Balance adjusted'), 'success')
      setAdjustOpen(false)
      setAdjAmount('')
      setAdjReason('')
      void loadStatus().catch(() => undefined)
      void loadTransactions()
      balanceChanged()
    } catch (err) {
      const { message } = normalizeCrudServerError(err)
      flash(message || t('billing.prepaid.adjust.error', 'Adjustment failed'), 'error')
    } finally {
      setAdjSubmitting(false)
    }
  }, [accountId, adjAmount, adjReason, balanceChanged, loadStatus, loadTransactions, t])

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
            {formatBillingMoney(row.original.amount, row.original.currency_code || currencyCode, locale)}
          </span>
        ),
      },
      {
        accessorKey: 'balance_after',
        header: t('billing.transactions.columns.balance_after', 'Balance'),
        cell: ({ row }) => (
          <span className="font-mono tabular-nums">
            {formatBillingMoney(row.original.balance_after, row.original.currency_code || currencyCode, locale)}
          </span>
        ),
      },
    ],
    [t, locale, currencyCode],
  )

  return (
    <div className="mt-6 space-y-4">
      {/* eslint-disable-next-line react-hooks/static-components -- stable per handle, like DetailHeaderActions */}
      <BalanceCard balance={balance} credit={credit} currencyCode={currencyCode} />

      <ReservationPanel accountId={accountId} currencyCode={currencyCode} refreshKey={fundingKey} onChanged={onChanged} />

      <div className="flex flex-wrap items-center gap-2">
        {!topupOpen && !adjustOpen ? (
          <>
            {gatewayTopups ? (
              <Button type="button" onClick={() => setTopupOpen(true)}>
                <Plus size={16} />
                {t('billing.prepaid.topup.action', 'Top up')}
              </Button>
            ) : null}
            {mayCall(adjustAccess) ? (
              <Button type="button" variant="outline" onClick={() => setAdjustOpen(true)}>
                <SlidersHorizontal size={16} />
                {t('billing.prepaid.adjust.action', 'Adjust')}
              </Button>
            ) : null}
          </>
        ) : null}

        {topupOpen ? (
          <div className="flex items-center gap-2">
            <input
              type="number"
              min="0"
              step="0.01"
              autoFocus
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleTopup()
                if (e.key === 'Escape') setTopupOpen(false)
              }}
              placeholder={t('billing.prepaid.topup.amount', 'Amount')}
              className="h-9 w-32 rounded-md border border-border bg-background px-3 text-sm"
            />
            <Button type="button" onClick={handleTopup} disabled={submitting}>
              {submitting
                ? t('billing.prepaid.topup.submitting', 'Starting…')
                : t('billing.prepaid.topup.confirm', 'Start checkout')}
            </Button>
            <Button type="button" variant="outline" onClick={() => setTopupOpen(false)}>
              {t('billing.common.cancel', 'Cancel')}
            </Button>
          </div>
        ) : null}

        {adjustOpen ? (
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="number"
              step="0.01"
              autoFocus
              value={adjAmount}
              onChange={(e) => setAdjAmount(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleAdjust()
                if (e.key === 'Escape') setAdjustOpen(false)
              }}
              placeholder={t('billing.prepaid.adjust.amount', 'Amount (+credit / −debit)')}
              className="h-9 w-48 rounded-md border border-border bg-background px-3 text-sm"
            />
            <input
              type="text"
              value={adjReason}
              onChange={(e) => setAdjReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleAdjust()
                if (e.key === 'Escape') setAdjustOpen(false)
              }}
              placeholder={t('billing.prepaid.adjust.description', 'Reason')}
              className="h-9 w-64 rounded-md border border-border bg-background px-3 text-sm"
            />
            <Button type="button" onClick={handleAdjust} disabled={adjSubmitting}>
              {adjSubmitting
                ? t('billing.prepaid.adjust.submitting', 'Applying…')
                : t('billing.prepaid.adjust.confirm', 'Apply adjustment')}
            </Button>
            <Button type="button" variant="outline" onClick={() => setAdjustOpen(false)}>
              {t('billing.common.cancel', 'Cancel')}
            </Button>
          </div>
        ) : null}
      </div>

      <DataTable
        title={t('billing.prepaid.panel.transactions', 'Balance transactions')}
        columns={columns}
        data={rows}
        isLoading={loading}
        searchValue={search}
        onSearchChange={(value) => {
          setPage(1)
          setSearch(value)
        }}
        onRowClick={(row) => router.push(`/backend/billing/transactions/${row.id}`)}
        pagination={{ page, pageSize, total, totalPages, onPageChange: setPage }}
        emptyState={search.trim() ? undefined : (
          <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
            {t('billing.prepaid.panel.no_transactions', 'No balance movements yet.')}
          </div>
        )}
      />
    </div>
  )
}

export default PrepaidPanel
