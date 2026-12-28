"use client"
import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Button } from '@open-mercato/ui/primitives/button'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Stat, StatCard } from './DetailFields'
import { formatBillingMoney } from '../lib/displayMoney'
import { formatBillingDay } from '../lib/displayDate'
import { countText } from '../lib/plurals'
import { mayCall, QUIET_FORBIDDEN_HEADERS } from '../lib/featureAccess'
import { useFeatureAccess } from './useFeatureAccess'
import { useServicePeriodEnd } from './useBillingDisplaySettings'
import { ModifyPeriodDialog } from './ModifyPeriodDialog'

/**
 * Wallet reservation of a prepaid account (spec 2026-12-10, UC-B2): Total, Reserved, Available and Shortfall from
 * `GET /api/billing/accounts/{id}/funding`, plus the funding state (UC-B3):
 * grace with its last day of service and the days left, the expected end of
 * grace while the first funding decision is pending, lapsed with the first unfunded day,
 * and the amount still to pay in. A lapsed account shows what a payment
 * must bring to reactivate it and the period it would start (UC-B4, rule
 * 18); a reactivated one lists its unfunded windows with their label (BD6).
 * Shown only when the
 * organization runs `prepaidFundingMode = 'reserve'` and the operator may
 * read funding (`billing.funding.view`); otherwise it renders nothing.
 * "Modify Period" (Walix iteration 5) changes the grace of the current and the
 * following periods, for roles that manage funding and accounts.
 */

type ReservationView = {
  periodStart: string
  periodEnd: string
  total: string
  requirement: string
  reserved: string
  available: string
  shortfall: string
  status: 'open' | 'projected'
}

type ReactivationView = {
  reactivationDate: string
  nextBillDate: string
  periodStart: string
  periodEnd: string
  amountNeeded: string
}

type UnfundedWindowView = { from: string; to: string; reason: 'unfunded_waived' | 'unfunded_charged' }

type FundingView = {
  mode: 'off' | 'reserve'
  state: 'not_started' | 'funded' | 'grace' | 'lapsed' | null
  graceUntil?: string | null
  unfundedFrom?: string | null
  /** `grace`: days left until `graceUntil` (0 = last day, negative = ended). */
  graceDaysLeft?: number | null
  /** Before the first funding decision: the last day of the grace it would get. */
  expectedGraceUntil?: string | null
  amountNeeded?: string | null
  /** Rule 17: the day of the latest funding decision. */
  lastDecisionDate?: string | null
  renewalGraceDays?: number | null
  defaultRenewalGraceDays?: number
  reservation: ReservationView | null
  reactivation?: ReactivationView | null
  unfundedWindows?: UnfundedWindowView[]
}

export type PanelState =
  | { kind: 'loading' }
  | { kind: 'hidden' }
  | { kind: 'error' }
  | { kind: 'ready'; funding: FundingView & { reservation: ReservationView } }

/** Statuses that mean "nothing to show here" rather than a failure. */
const HIDDEN_STATUSES = new Set([403, 404, 409])

/** What the panel shows for one answer of the funding route. */
export function panelStateOf(call: { ok: boolean; status: number; result?: FundingView | null }): PanelState {
  if (!call.ok) return HIDDEN_STATUSES.has(call.status) ? { kind: 'hidden' } : { kind: 'error' }
  const funding = call.result
  if (!funding || funding.mode !== 'reserve' || !funding.reservation) return { kind: 'hidden' }
  return { kind: 'ready', funding: { ...funding, reservation: funding.reservation } }
}

export function ReservationPanel({
  accountId,
  currencyCode,
  refreshKey = 0,
  onChanged,
}: {
  accountId: string
  currencyCode: string
  /** Bump after the balance changed: the panel reads the funding again. */
  refreshKey?: number
  /** After "Modify Period" saved: the page's other funding readings are stale. */
  onChanged?: () => void
}) {
  const [state, setState] = React.useState<PanelState>({ kind: 'loading' })
  const [reloadToken, setReloadToken] = React.useState(0)
  // Without `billing.funding.view` the route is not called (the framework
  // toasts on every 403); unknown access reads quietly, so a 403 reaches
  // `panelStateOf` as "hidden" instead of a toast and a thrown error.
  const access = useFeatureAccess('billing.funding.view')

  React.useEffect(() => {
    if (access === 'pending' || access === 'denied') return
    let cancelled = false
    apiCall<FundingView>(`/api/billing/accounts/${encodeURIComponent(accountId)}/funding`, {
      headers: { ...QUIET_FORBIDDEN_HEADERS },
    })
      .then((call) => {
        if (!cancelled) setState(panelStateOf(call))
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [access, accountId, refreshKey, reloadToken])

  const retry = React.useCallback(() => {
    setState({ kind: 'loading' })
    setReloadToken((token) => token + 1)
  }, [])

  const fundingAccess = useFeatureAccess('billing.funding.manage')
  const accountAccess = useFeatureAccess('billing.account.manage')
  const mayModify = mayCall(fundingAccess) && mayCall(accountAccess)
  const [modifyOpen, setModifyOpen] = React.useState(false)
  const handleSaved = React.useCallback(() => {
    setReloadToken((token) => token + 1)
    onChanged?.()
  }, [onChanged])

  return (
    <>
      <ReservationPanelView
        state={access === 'denied' ? HIDDEN : state}
        currencyCode={currencyCode}
        onRetry={retry}
        onModify={mayModify ? () => setModifyOpen(true) : undefined}
      />
      {state.kind === 'ready' && mayModify && modifyOpen ? (
        <ModifyPeriodDialog
          key={`${state.funding.graceUntil ?? ''}:${state.funding.renewalGraceDays ?? ''}`}
          open
          onOpenChange={setModifyOpen}
          accountId={accountId}
          funding={state.funding}
          onSaved={handleSaved}
        />
      ) : null}
    </>
  )
}

const HIDDEN: PanelState = { kind: 'hidden' }

/** The panel for one state (loading, hidden, error, ready); no data loading. */
export function ReservationPanelView({
  state,
  currencyCode,
  onRetry,
  onModify,
}: {
  state: PanelState
  currencyCode: string
  onRetry: () => void
  /** Opens "Modify Period"; absent = the role may not change it. */
  onModify?: () => void
}) {
  const t = useT()
  const locale = useLocale()
  const periodEnd = useServicePeriodEnd()
  const title = t('billing.funding.panel.title', 'Reservation')
  if (state.kind === 'hidden') return null
  if (state.kind === 'loading') {
    return (
      <StatCard title={title}>
        <p className="text-sm text-muted-foreground" role="status" aria-busy="true">
          {t('billing.funding.panel.loading', 'Loading the reservation...')}
        </p>
      </StatCard>
    )
  }
  if (state.kind === 'error') {
    return (
      <StatCard title={title}>
        <div className="flex items-center gap-3" role="alert">
          <p className="text-sm text-status-error-text">
            {t('billing.funding.panel.error', 'Could not load the reservation.')}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t('billing.funding.panel.retry', 'Retry')}
          </Button>
        </div>
      </StatCard>
    )
  }

  const { funding } = state
  const reservation = funding.reservation
  const shortfall = Number(reservation.shortfall)
  const unfunded = funding.state === 'grace' || funding.state === 'lapsed'
  const money = (value: string) => formatBillingMoney(value, currencyCode, locale)
  const graceLeft = (days: number) => {
    if (days < 0) return t('billing.funding.panel.grace_ended', 'grace ended')
    if (days === 0) return t('billing.funding.panel.last_day', 'last day')
    return countText(t, 'billing.funding.panel.days_left', { one: '{count} day left', other: '{count} days left' }, days, locale)
  }
  return (
    <StatCard title={title}>
      {funding.state === 'not_started' ? (
        <p className="w-full text-sm text-muted-foreground">
          {t('billing.funding.panel.empty', 'Nothing to reserve yet: the account has no billable items.')}
        </p>
      ) : null}
      <Stat label={t('billing.funding.panel.total', 'Total')} value={<span className="font-mono tabular-nums">{money(reservation.total)}</span>} />
      <Stat
        label={t('billing.funding.panel.reserved', 'Reserved')}
        value={
          <span className="flex items-center gap-2">
            <span className="font-mono tabular-nums">{money(reservation.reserved)}</span>
            {reservation.status === 'projected' ? (
              <Tag variant="neutral">{t('billing.funding.panel.projected', 'Not reserved yet')}</Tag>
            ) : null}
          </span>
        }
      />
      <Stat label={t('billing.funding.panel.available', 'Available')} value={<span className="font-mono tabular-nums">{money(reservation.available)}</span>} />
      <Stat
        label={t('billing.funding.panel.shortfall', 'Shortfall')}
        value={
          <span className="flex items-center gap-2">
            <span className={`font-mono tabular-nums${shortfall > 0 ? ' text-status-error-text' : ''}`}>
              {money(reservation.shortfall)}
            </span>
            {funding.state === 'funded' ? (
              <Tag variant="success">{t('billing.funding.state.funded', 'Funded')}</Tag>
            ) : funding.state === 'grace' ? (
              <Tag variant="warning">{t('billing.funding.state.grace', 'Grace')}</Tag>
            ) : funding.state === 'lapsed' ? (
              <Tag variant="error">{t('billing.funding.state.lapsed', 'Lapsed')}</Tag>
            ) : shortfall > 0 ? (
              <Tag variant="warning">{t('billing.funding.state.unfunded', 'Not funded')}</Tag>
            ) : null}
          </span>
        }
      />
      {unfunded ? (
        <Stat
          label={t('billing.funding.panel.amount_needed', 'Amount needed')}
          value={<span className="font-mono tabular-nums text-status-error-text">{money(funding.amountNeeded ?? reservation.shortfall)}</span>}
        />
      ) : null}
      {funding.state === 'grace' && funding.graceUntil ? (
        <Stat
          label={t('billing.funding.panel.grace_until', 'Grace until')}
          value={
            <span className="text-sm font-normal">
              {formatBillingDay(funding.graceUntil, locale)}
              {typeof funding.graceDaysLeft === 'number' ? ` · ${graceLeft(funding.graceDaysLeft)}` : null}
            </span>
          }
        />
      ) : null}
      {funding.state === null && funding.expectedGraceUntil ? (
        <Stat
          label={t('billing.funding.panel.grace_until', 'Grace until')}
          value={
            <span className="text-sm font-normal">
              {t('billing.funding.panel.expected', '{date} (expected)', {
                date: formatBillingDay(funding.expectedGraceUntil, locale),
              })}
            </span>
          }
        />
      ) : null}
      {funding.state === 'lapsed' && funding.unfundedFrom ? (
        <Stat
          label={t('billing.funding.panel.unfunded_from', 'Unfunded since')}
          value={<span className="text-sm font-normal">{formatBillingDay(funding.unfundedFrom, locale)}</span>}
        />
      ) : null}
      {funding.state === 'lapsed' && funding.reactivation ? (
        <Stat
          label={t('billing.funding.panel.reactivate', 'To reactivate')}
          value={
            <span className="text-sm font-normal">
              {t('billing.funding.panel.reactivate_hint', 'pay {amount}: new period {start} - {end}, next bill date {next}', {
                amount: money(funding.reactivation.amountNeeded),
                start: formatBillingDay(funding.reactivation.periodStart, locale),
                end: periodEnd(funding.reactivation.periodEnd),
                next: formatBillingDay(funding.reactivation.nextBillDate, locale),
              })}
            </span>
          }
        />
      ) : null}
      {funding.unfundedWindows && funding.unfundedWindows.length > 0 ? (
        <Stat
          label={t('billing.funding.panel.windows', 'Unfunded windows')}
          value={
            <ul className="flex flex-col gap-1 text-sm font-normal">
              {funding.unfundedWindows.map((window) => (
                <li key={`${window.from}-${window.reason}`} className="flex items-center gap-2">
                  <span>
                    {formatBillingDay(window.from, locale)} - {periodEnd(window.to)}
                  </span>
                  {window.reason === 'unfunded_waived' ? (
                    <Tag variant="neutral">{t('billing.funding.window.waived', 'Not charged: unfunded, waived')}</Tag>
                  ) : (
                    <Tag variant="warning">{t('billing.funding.window.charged', 'Charged: unfunded days')}</Tag>
                  )}
                </li>
              ))}
            </ul>
          }
        />
      ) : null}
      <Stat
        label={t('billing.funding.panel.period', 'Period')}
        value={
          <span className="text-sm font-normal">
            {formatBillingDay(reservation.periodStart, locale)} - {periodEnd(reservation.periodEnd)}
            <span className="ml-1 text-xs text-muted-foreground">
              ({t('billing.funding.panel.requirement', 'needs {amount}', { amount: money(reservation.requirement) })})
            </span>
          </span>
        }
      />
      {onModify ? (
        <div className="ml-auto self-center">
          <Button type="button" variant="outline" size="sm" onClick={onModify}>
            {t('billing.funding.modify.action', 'Modify Period')}
          </Button>
        </div>
      ) : null}
    </StatCard>
  )
}

export default ReservationPanel
