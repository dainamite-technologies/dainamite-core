"use client"
import * as React from 'react'
import { useRouter, useParams } from 'next/navigation'
import { useLocale, useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate, formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { CustomerLink } from '../../../../../components/CustomerLink'
import { DetailHeaderActions } from '../../../../../components/DetailHeaderActions'
import { SubscriptionItemStopTags } from '../../../../../components/SubscriptionItemStopTags'
import { CPQ_SUBSCRIPTION_HEADER_ACTIONS } from '../../../../../lib/detailHeaderActions'
import { CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT } from '../../../../../lib/detailCards'
import { groupFulfillmentEntries } from '../../../../../lib/changeLogFulfillment'
import { subscriptionStartDay } from '../../../../../lib/subscriptionStartDay'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import {
  subscriptionStatusMap,
  type SubscriptionStatus,
} from '../../../../../components/statusMaps'
import { StatusPath } from '../../../../../components/StatusPath'
import { DepthBadge, PriceWaterfall } from '../../../../../components/PriceWaterfall'
import { parseStoredCharge } from '../../../../../lib/priceAdjustmentView'
import { ChargePeriodTotal } from '../../../../../components/ChargePeriodTotal'
import { PriceScheduleTable } from '../../../../../components/PriceScheduleTable'
import { StatusActionDialog, statusActionLabel, type StatusActionTarget } from './_components/StatusActionDialog'
import {
  SUBSCRIPTION_STATUS_ACTIONS,
  SUBSCRIPTION_STATUS_ACTION_FROM,
  type SubscriptionStatusAction,
  isArcSubscriptionStatus,
} from '../../../../../lib/subscriptionStatusActions'
import { STARTED_SUBSCRIPTION_STATUSES } from '../../../../../lib/subscriptionStatusRollup'
import { buildInventoryStatusLabels, inventoryStatusLabel } from '../../shared'
import {
  arcReasonLabel,
  assetTypeLabel,
  chargeTypeLabel,
  configurationEntries,
  quoteTypeLabel,
  statusChangeText,
  assetChangeText,
  isAssetChangeAction,
  type CancelledScheduledView,
  type ConfigurationAttribute,
} from '../../../../../lib/viewText'
import {
  alsoResumedItemNames,
  billingCycleText,
  scheduledStatusText,
  changeLogStatusReasonCode,
  statusReasonCodeLabel,
  statusReasonText,
  stopPeriodText,
  type ScheduledStatusView,
  visibleMetadataEntries,
} from '../../../../../lib/statusActionText'

// XD-250 — ARC integration on subscription detail.
//   • header buttons (Amend / Renew / Cancel) call /from-subscription
//     and redirect to the new ARC quote
//   • "Change History" section reads /change-log

type SnapshotItem = {
  id: string
  name?: string
  mrcAmount?: number | string
  nrcAmount?: number | string
  quantity?: number
  status?: string
}

type SubscriptionSnapshot = {
  id?: string
  currencyCode?: string
  items?: SnapshotItem[]
} | null

type LineChangeEntry = {
  /**
   * `status`: a D6 status action on one item (`fromStatus` → `toStatus`).
   * `fulfillment`: a device detail captured on an asset (spec 2026-12-10 UC-C2).
   * `add_asset` / `retire_asset` / `move_asset`: a device an ARC change added,
   * took back, or kept for the new plan (Walix item 4).
   */
  action: 'add' | 'modify' | 'cancel' | 'status' | 'fulfillment' | 'add_asset' | 'retire_asset' | 'move_asset'
  /** Fulfillment entries: the asset and the attribute whose value changed. */
  assetId?: string
  assetCode?: string
  assetName?: string
  attributeKey?: string
  attributeName?: string
  previousValue?: unknown
  value?: unknown
  /** Fulfillment entries: the option labels of `value` / `previousValue` (change-log API, Walix item 6). */
  valueLabel?: string
  previousValueLabel?: string
  /** Device entries: the device name and its status after the change. */
  name?: string
  status?: string
  itemId?: string
  fromStatus?: string
  toStatus?: string
  /** Status entries: the action's date; `scheduled` = taking effect then; `applied` = by the daily job. */
  effectiveDate?: string
  scheduled?: boolean
  applied?: boolean
  /** Resume: the scheduled stops it cancelled on this item. */
  cancelledScheduled?: CancelledScheduledView[]
  /** Status entries: the action's structured reason code, when the caller gave one. */
  statusReasonCode?: string
  quoteLineId?: string | null
  mrcDelta?: number
  mrcAmount?: number
  nrcAmount?: number
  quantity?: number
}

type ChangeLogRow = {
  id: string
  changeType: string
  sourceQuoteId: string | null
  /** The source quote is internal (order entry, spec 2026-12-15 C1): no quote link. */
  sourceQuoteInternal?: boolean
  sourceOrderId: string | null
  performedByUserId: string | null
  /** UC-C5 rule 12: the performer's name and email (null for system jobs). */
  performedByName?: string | null
  performedByEmail?: string | null
  /** When the change was performed; null on rows written before 2026-12-10. */
  performedAt?: string | null
  effectiveAt: string
  createdAt: string
  reasonCode: string | null
  reasonText: string | null
  etfAmount: string | null
  etfCurrency: string | null
  termChange: Record<string, unknown> | null
  lineChanges: LineChangeEntry[] | null
  beforeSnapshot: SubscriptionSnapshot
  afterSnapshot: SubscriptionSnapshot
  mergedIntoSubscriptionId: string | null
  mergedFromSubscriptionIds: string[] | null
}

function changeTypeLabel(t: TranslateFn, changeType: string): string {
  switch (changeType) {
    case 'created': return t('cpq.inventory.subscriptions.detail.changeType.created', 'Created')
    case 'amend': return t('cpq.inventory.subscriptions.detail.changeType.amend', 'Amended')
    case 'renew': return t('cpq.inventory.subscriptions.detail.changeType.renew', 'Renewed')
    case 'cancel': return t('cpq.inventory.subscriptions.detail.changeType.cancel', 'Cancelled')
    case 'merge-result': return t('cpq.inventory.subscriptions.detail.changeType.mergeResult', 'Created from merging contracts')
    case 'merge-source': return t('cpq.inventory.subscriptions.detail.changeType.mergeSource', 'Merged into a new contract')
    case 'status': return t('cpq.inventory.subscriptions.detail.changeType.status', 'Status changed')
    case 'fulfillment': return t('cpq.inventory.subscriptions.detail.changeType.fulfillment', 'Device details')
    default: return t('cpq.inventory.subscriptions.detail.changeType.other', 'Changed')
  }
}

const CHANGE_TYPE_VARIANTS: Record<string, 'info' | 'success' | 'error' | 'brand' | 'warning' | 'neutral'> = {
  created: 'neutral',
  amend: 'info',
  renew: 'success',
  cancel: 'error',
  'merge-result': 'brand',
  'merge-source': 'warning',
  status: 'warning',
  fulfillment: 'info',
}

type SubscriptionItem = {
  id: string
  subscriptionId: string
  parentItemId: string | null
  productId: string | null
  offeringId: string | null
  specId: string | null
  name: string
  status: string
  configuration: Record<string, unknown>
  charges: Array<Record<string, unknown>> | null
  mrcAmount: number
  nrcAmount: number
  currencyCode: string
  quantity: number
  capacityTotal: string | null
  capacityUsed: string | null
  capacityUnit: string | null
  sourceQuoteLineId: string | null
  metadata: Record<string, unknown> | null
  sortOrder: number
  createdAt: string
  updatedAt: string
  /** D6: the current stop period (present once a status action ran). */
  statusFromDate?: string | null
  statusToDate?: string | null
  statusChargeBehavior?: string | null
  statusReason?: string | null
  /** Structured reason code of the stop in force, when one was given (label via `statusReasonText`). */
  statusReasonCode?: string | null
  /** Status changes waiting for their date, in date order (review #3). */
  scheduledStatuses?: ScheduledStatusView[] | null
  children?: SubscriptionItem[]
}

type LinkedAsset = {
  id: string
  code: string
  name: string
  status: string
  assetType: string
  currencyCode: string
  purchasePrice: number
  quantity: number
  subscriptionItemId: string | null
  createdAt: string
}

type SubscriptionDetail = {
  id: string
  customerId: string
  /** Resolved by the GET (`?id=`); null when the customer cannot be read. */
  customerName?: string | null
  customerKind?: 'person' | 'company' | null
  code: string
  name: string
  description: string | null
  status: string
  billingCycle: string
  currencyCode: string
  mrcAmount: number
  nrcAmount: number
  startDate: string | null
  currentTermEnd: string | null
  termMonths: number | null
  autoRenew: boolean
  activatedAt: string | null
  suspendedAt: string | null
  terminatedAt: string | null
  statusFromDate?: string | null
  statusToDate?: string | null
  statusChargeBehavior?: string | null
  statusReason?: string | null
  /** Structured reason code of the stop in force, when one was given (label via `statusReasonText`). */
  statusReasonCode?: string | null
  scheduledStatuses?: ScheduledStatusView[] | null
  pricingSummary: Record<string, unknown> | null
  sourceQuoteId: string | null
  /** The source quote is internal (order entry, spec 2026-12-15 C1): no Source Quote field. */
  sourceQuoteInternal?: boolean
  sourceOrderId: string | null
  metadata: Record<string, unknown> | null
  createdAt: string
  updatedAt: string
  items: SubscriptionItem[]
}

// Mirrors INVENTORY_SUBSCRIPTION_TRANSITIONS (XD-215 + D6) minus the
// order-driven moves (superseded) the operator never picks here.
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  pending: ['active', 'terminated'],
  active: ['paused', 'suspended', 'grace', 'terminated', 'expired'],
  suspended: ['active', 'terminated'],
  paused: ['active', 'terminated'],
  grace: ['active', 'suspended', 'terminated'],
  terminated: [],
  expired: [],
}

const SUBSCRIPTION_STATUSES = ['pending', 'active', 'paused', 'suspended', 'grace', 'terminated', 'expired'] as const

/** The D6 action behind a status-path click, or null for a plain transition. */
function statusPathAction(current: string, target: string): SubscriptionStatusAction | null {
  if (target === 'paused') return 'pause'
  if (target === 'suspended') return 'suspend'
  if (target === 'grace') return 'grace'
  if (target === 'terminated') return current === 'pending' ? null : 'terminate'
  if (target === 'active' && (current === 'paused' || current === 'suspended' || current === 'grace')) return 'resume'
  return null
}

function allowedActions(status: string, scheduled?: ScheduledStatusView[] | null): SubscriptionStatusAction[] {
  // A scheduled stop can be cancelled (or given an end) with a resume, also while the row still runs.
  const scheduledStop = (scheduled ?? []).some((entry) => entry.action !== 'terminate')
  return SUBSCRIPTION_STATUS_ACTIONS.filter((action) =>
    SUBSCRIPTION_STATUS_ACTION_FROM[action].includes(status as never) || (action === 'resume' && scheduledStop))
}

function fmt(amount: number | string, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(Number(amount))
}

function StatusBadge({ status }: { status: string }) {
  const t = useT()
  return (
    <Tag variant={subscriptionStatusMap[status as SubscriptionStatus] ?? 'neutral'} dot>
      {inventoryStatusLabel(t, status)}
    </Tag>
  )
}

export default function SubscriptionDetailPage(props: { params?: { id?: string } }) {
  const t = useT()
  const locale = useLocale()
  const fmtDay = React.useCallback((day: string) => formatDisplayDate(day, locale) ?? day, [locale])
  // Every date on the page in the UI language, the format injected cards use too (e.g. the billing account card).
  const fmtTime = React.useCallback((value: string) => formatDisplayDateTime(value, locale) ?? value, [locale])
  const router = useRouter()
  const urlParams = useParams()
  const subId = (props.params?.id ?? urlParams?.id) as string

  const [sub, setSub] = React.useState<SubscriptionDetail | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [assets, setAssets] = React.useState<LinkedAsset[]>([])
  const [expandedItems, setExpandedItems] = React.useState<Set<string>>(new Set())
  const [transitioning, setTransitioning] = React.useState(false)
  const [statusTarget, setStatusTarget] = React.useState<StatusActionTarget | null>(null)
  // Resolved display names for ID references — fetched alongside the main
  // subscription record so the UI never shows "62e90a3d…" placeholders.
  const [sourceQuoteNumber, setSourceQuoteNumber] = React.useState<string | null>(null)
  const [sourceOrderNumber, setSourceOrderNumber] = React.useState<string | null>(null)
  const [productNames, setProductNames] = React.useState<Record<string, string>>({})
  const [offeringNames, setOfferingNames] = React.useState<Record<string, string>>({})
  const [specNames, setSpecNames] = React.useState<Record<string, string>>({})
  // Each specification's attributes name the configuration keys and options of its items.
  const [specAttributes, setSpecAttributes] = React.useState<Record<string, ConfigurationAttribute[]>>({})
  // Resolved quote / order numbers per change log row (id → number).
  const [logQuoteNumbers, setLogQuoteNumbers] = React.useState<Record<string, string>>({})
  const [logOrderNumbers, setLogOrderNumbers] = React.useState<Record<string, string>>({})
  // Names of the subscriptions a merge moved this one into (id → name).
  const [logSubscriptionNames, setLogSubscriptionNames] = React.useState<Record<string, string>>({})
  // XD-250 ARC state
  const [arcInFlight, setArcInFlight] = React.useState<'amend' | 'renew' | 'cancel' | null>(null)
  const [changeLog, setChangeLog] = React.useState<ChangeLogRow[]>([])
  const [changeLogLoading, setChangeLogLoading] = React.useState(false)
  const [changeLogReload, setChangeLogReload] = React.useState(0)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const startArcQuote = React.useCallback(
    async (type: 'amend' | 'renew' | 'cancel') => {
      if (!sub) return
      setArcInFlight(type)
      try {
        const res = await fetch('/api/cpq/quotes/from-subscription', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ subscriptionId: sub.id, type }),
        })
        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { error?: string; existingQuoteId?: string; existingQuoteNumber?: string | null }
          // XD-250 spec § UI: when the subscription already has a non-terminal
          // ARC quote attached, the server returns 409 with `existingQuoteId`.
          // Offer to navigate to that quote instead of showing a dead alert.
          if (body.existingQuoteId) {
            // Framework dialog, not window.confirm: Escape cancels, Cmd/Ctrl+Enter opens the quote.
            const ok = await confirm({
              title: body.existingQuoteNumber
                ? t('cpq.inventory.subscriptions.detail.arc.existingQuoteInProgressNumber', 'Subscription has another ARC quote in progress ({number}).', { number: body.existingQuoteNumber })
                : t('cpq.inventory.subscriptions.detail.arc.existingQuoteInProgress', 'Subscription has another ARC quote in progress.'),
              text: t('cpq.inventory.subscriptions.detail.arc.existingQuoteOpen', 'Open the existing quote now?'),
              confirmText: t('cpq.inventory.subscriptions.detail.arc.existingQuoteOpenAction', 'Open quote'),
              cancelText: t('cpq.common.cancel', 'Cancel'),
            })
            if (ok) {
              router.push(`/backend/cpq/quotes/${body.existingQuoteId}`)
            }
            return
          }
          flash(t('cpq.inventory.subscriptions.detail.arc.startFailed', 'Failed to start {type} quote: {error}', { type: quoteTypeLabel(t, type), error: body.error ?? res.statusText }), 'error')
          return
        }
        const data = await res.json()
        router.push(`/backend/cpq/quotes/${data.quoteId}`)
      } finally {
        setArcInFlight(null)
      }
    },
    [confirm, router, sub, t],
  )

  // Status writes cascade to items, assets and the change log server-side;
  // re-fetch the detail (item tree), the assets and the history.
  const reloadAfterStatusChange = async () => {
    if (!sub) return
    const [freshSub, freshAssets] = await Promise.all([
      fetch(`/api/cpq/inventory/subscriptions?id=${sub.id}`).then((r) => (r.ok ? r.json() : null)),
      fetch(`/api/cpq/inventory/assets?subscriptionId=${sub.id}&pageSize=50`)
        .then((r) => (r.ok ? r.json() : null))
        .then((r) => (r?.items ?? []) as LinkedAsset[]),
    ])
    if (freshSub) setSub(freshSub)
    setAssets(freshAssets)
    setChangeLogReload((n) => n + 1)
  }

  // Whole-subscription target; a resume lists the items it resumes on top (review #8).
  const subscriptionTarget = (action: SubscriptionStatusAction): StatusActionTarget => ({
    subscriptionId: sub!.id,
    label: sub!.name,
    action,
    ...(action === 'resume' ? { alsoResumes: alsoResumedItemNames(sub!, sub!.items ?? []) } : {}),
  })

  const onStatusPathTransition = (targetStatus: string) => {
    if (!sub) return
    const action = statusPathAction(sub.status, targetStatus)
    if (action) {
      setStatusTarget(subscriptionTarget(action))
      return
    }
    void transitionStatus(targetStatus)
  }

  const transitionStatus = async (targetStatus: string) => {
    if (!sub) return
    try {
      setTransitioning(true)
      setError(null)
      const res = await fetch('/api/cpq/inventory/subscriptions/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sub.id, targetStatus }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error ?? t('cpq.inventory.subscriptions.detail.error.transitionFailed', 'Status transition failed'))
      // The status endpoint cascades to items and linked assets server-side,
      // but only returns the subscription scalar fields. Re-fetch the full
      // detail (which includes the item tree) and the asset list so the UI
      // reflects every cascaded change without a hard refresh.
      const [freshSub, freshAssets] = await Promise.all([
        fetch(`/api/cpq/inventory/subscriptions?id=${sub.id}`).then((r) => (r.ok ? r.json() : null)),
        fetch(`/api/cpq/inventory/assets?subscriptionId=${sub.id}&pageSize=50`)
          .then((r) => (r.ok ? r.json() : null))
          .then((r) => (r?.items ?? []) as LinkedAsset[]),
      ])
      if (freshSub) {
        setSub(freshSub)
      } else {
        setSub((prev) => prev ? { ...prev, ...data } : prev)
      }
      setAssets(freshAssets)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setTransitioning(false)
    }
  }

  React.useEffect(() => {
    let cancelled = false
    async function loadLog() {
      setChangeLogLoading(true)
      try {
        const r = await fetch(`/api/cpq/inventory/subscriptions/${subId}/change-log?pageSize=50`)
        if (r.ok && !cancelled) {
          const data = await r.json()
          const rows: ChangeLogRow[] = data.items ?? []
          setChangeLog(rows)
          // Resolve the quote / order numbers referenced by each row so
          // the history list shows "Quote QUOTE-…-00005" instead of
          // "Quote 270b8e08…".
          // Internal quotes (spec 2026-12-15, C1) get no link, so no number either.
          const qIds = new Set(rows.filter((r2) => !r2.sourceQuoteInternal).map((r2) => r2.sourceQuoteId).filter((x): x is string => !!x))
          const oIds = new Set(rows.map((r2) => r2.sourceOrderId).filter((x): x is string => !!x))
          const mergedIds = new Set(rows.map((r2) => r2.mergedIntoSubscriptionId).filter((x): x is string => !!x))
          for (const mergedId of mergedIds) {
            fetch(`/api/cpq/inventory/subscriptions?id=${mergedId}`)
              .then((r2) => (r2.ok ? r2.json() : null))
              .then((merged) => {
                const name = merged?.name || merged?.code
                if (name && !cancelled) setLogSubscriptionNames((prev) => ({ ...prev, [mergedId]: name }))
              })
              .catch(() => {})
          }
          for (const qId of qIds) {
            fetch(`/api/cpq/quotes/${qId}`)
              .then((r2) => (r2.ok ? r2.json() : null))
              .then((q) => {
                if (q?.quoteNumber && !cancelled) {
                  setLogQuoteNumbers((prev) => ({ ...prev, [qId]: q.quoteNumber }))
                }
              })
              .catch(() => {})
          }
          for (const oId of oIds) {
            fetch(`/api/cpq/orders/${oId}`)
              .then((r2) => (r2.ok ? r2.json() : null))
              .then((o) => {
                if (o?.orderNumber && !cancelled) {
                  setLogOrderNumbers((prev) => ({ ...prev, [oId]: o.orderNumber }))
                }
              })
              .catch(() => {})
          }
        }
      } finally {
        if (!cancelled) setChangeLogLoading(false)
      }
    }
    if (subId) void loadLog()
    return () => { cancelled = true }
  }, [subId, changeLogReload])

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const res = await fetch(`/api/cpq/inventory/subscriptions?id=${subId}`)
        if (!res.ok) throw new Error(t('cpq.inventory.subscriptions.detail.error.notFound', 'Subscription not found'))
        const data: SubscriptionDetail = await res.json()
        if (!cancelled) {
          setSub(data)
          fetch(`/api/cpq/inventory/assets?subscriptionId=${subId}&pageSize=50`)
            .then((r) => r.json())
            .then((result) => {
              if (!cancelled) setAssets(result.items ?? [])
            })
            .catch(() => {})

          // Resolve display names for the ID references shown in the
          // header and on every item row. Each lookup is fire-and-forget;
          // the UI falls back to a short UUID until the name lands.
          if (data.sourceQuoteId && !data.sourceQuoteInternal) {
            fetch(`/api/cpq/quotes/${data.sourceQuoteId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((q) => {
                if (q && !cancelled) setSourceQuoteNumber(q.quoteNumber ?? null)
              })
              .catch(() => {})
          }
          if (data.sourceOrderId) {
            fetch(`/api/cpq/orders/${data.sourceOrderId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((o) => {
                if (o && !cancelled) setSourceOrderNumber(o.orderNumber ?? null)
              })
              .catch(() => {})
          }

          // For items, dedupe IDs across the tree and resolve each once.
          const flatChildren = (nodes: SubscriptionItem[]): SubscriptionItem[] =>
            nodes.flatMap((n) => [n, ...flatChildren(n.children ?? [])])
          const allItems = flatChildren(data.items ?? [])
          const productIds = new Set(allItems.map((i) => i.productId).filter((x): x is string => !!x))
          const offeringIds = new Set(allItems.map((i) => i.offeringId).filter((x): x is string => !!x))
          const specIds = new Set(allItems.map((i) => i.specId).filter((x): x is string => !!x))

          for (const offeringId of offeringIds) {
            fetch(`/api/cpq/product-offerings?id=${offeringId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((o) => {
                if (!o || cancelled) return
                if (o.name) setOfferingNames((prev) => ({ ...prev, [offeringId]: o.name }))
                if (o.specification?.name) setSpecNames((prev) => ({ ...prev, [o.specification.id]: o.specification.name }))
              })
              .catch(() => {})
          }
          for (const specId of specIds) {
            fetch(`/api/cpq/product-specifications?id=${specId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((s) => {
                if (!s || cancelled) return
                if (s.name) setSpecNames((prev) => ({ ...prev, [specId]: s.name }))
                if (Array.isArray(s.attributes)) setSpecAttributes((prev) => ({ ...prev, [specId]: s.attributes }))
              })
              .catch(() => {})
          }
          for (const productId of productIds) {
            // Catalog products route is paginated — `?id=…` filters to one
            // row but the response is still `{ items: […] }`.
            fetch(`/api/catalog/products?id=${productId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((res) => {
                if (!res || cancelled) return
                const p = (res.items ?? res)[0] ?? res
                const name = p?.title ?? p?.name ?? p?.handle ?? null
                if (name) setProductNames((prev) => ({ ...prev, [productId]: name }))
              })
              .catch(() => {})
          }
        }
      } catch (err) {
        if (!cancelled) setError((err as Error).message)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [subId, t])

  const toggleItem = (id: string) => {
    setExpandedItems((prev) => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-12 justify-center text-sm text-muted-foreground">
        <Spinner /> {t('cpq.inventory.subscriptions.detail.loading', 'Loading…')}
      </div>
    )
  }

  if (!sub) {
    return (
      <div className="space-y-4">
        <button onClick={() => router.push('/backend/cpq/inventory')} className="text-sm text-muted-foreground hover:text-foreground">← {t('cpq.common.back', 'Back')}</button>
        {error && <ErrorBanner message={error} />}
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">{t('cpq.inventory.subscriptions.detail.notFound', 'Subscription not found.')}</div>
      </div>
    )
  }

  const currency = sub.currencyCode || 'USD'
  const startDay = subscriptionStartDay(sub)
  const flatItems = flattenItems(sub.items)

  const canArc = isArcSubscriptionStatus(sub.status)
  // A paused subscription shows the ARC buttons disabled with the reason.
  const showArc = canArc || sub.status === 'paused'
  const arcBlockedHint = canArc ? undefined : t('cpq.inventory.subscriptions.detail.arc.blockedHint', 'Amend, renew and cancel work on subscriptions that are active, in grace or suspended. Resume the subscription first.')
  const subscriptionActions = allowedActions(sub.status, sub.scheduledStatuses)
  // Item-level actions need a subscription that has started and not ended.
  const itemActionsEnabled = STARTED_SUBSCRIPTION_STATUSES.includes(sub.status)
  const subStopText = stopPeriodText(t, sub, fmtDay)
  const subScheduledText = scheduledStatusText(t, sub.scheduledStatuses, fmtDay)
  const statusTransitions = ALLOWED_TRANSITIONS[sub.status] ?? []
  // A chip that runs a status action says what that action does (the header buttons say the same).
  const statusPathHints: Record<string, string> = {}
  for (const targetStatus of statusTransitions) {
    const action = statusPathAction(sub.status, targetStatus)
    if (action) statusPathHints[targetStatus] = statusActionButtonHint(t, action)
  }
  const statusLabels = buildInventoryStatusLabels(t, SUBSCRIPTION_STATUSES)

  return (
    <div className="space-y-6">
      {ConfirmDialogElement}
      {/* Header — standard FormHeader detail mode, mirrors the CPQ quote /
          order layout. Title is the human subscription name; status /
          cycle tags sit under it; ARC actions (Amend / Renew / Cancel)
          + a "Change status" dropdown live on the right. The short
          subscription code lives in the Subscription Details card
          below — it's reference info, not header content. */}
      <FormHeader
        mode="detail"
        backHref="/backend/cpq/inventory"
        backLabel={t('cpq.inventory.detail.backToInventory', 'Back to Customer Inventory')}
        entityTypeLabel={t('cpq.inventory.subscriptions.detail.entityType', 'Subscription')}
        title={sub.name}
        statusBadge={
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Tag variant={subscriptionStatusMap[sub.status as SubscriptionStatus] ?? 'neutral'} dot>
              {inventoryStatusLabel(t, sub.status)}
            </Tag>
            <SubscriptionItemStopTags subscriptionStatus={sub.status} items={sub.items} />
            <Tag variant="neutral">{billingCycleText(t, sub.billingCycle)}</Tag>
            {transitioning && <Spinner />}
          </div>
        }
        actionsContent={
          <DetailHeaderActions
            spotId={CPQ_SUBSCRIPTION_HEADER_ACTIONS.spotId}
            context={{ recordId: subId, record: sub, reload: reloadAfterStatusChange }}
            actions={[
              ...subscriptionActions.map((action) => ({
                id: CPQ_SUBSCRIPTION_HEADER_ACTIONS.statusActionIds[action],
                priority: CPQ_SUBSCRIPTION_HEADER_ACTIONS.priorities.statusActions,
                node: (
                  <Button
                    type="button"
                    variant={action === 'terminate' ? 'destructive-outline' : 'outline'}
                    disabled={transitioning}
                    title={statusActionButtonHint(t, action)}
                    onClick={() => setStatusTarget(subscriptionTarget(action))}
                  >
                    {statusActionLabel(t, action)}
                  </Button>
                ),
              })),
              {
                id: CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds.amend,
                priority: CPQ_SUBSCRIPTION_HEADER_ACTIONS.priorities.amend,
                node: showArc ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={arcInFlight !== null || !canArc}
                    title={arcBlockedHint ?? t('cpq.inventory.subscriptions.detail.arc.amendHint', 'Starts an amend quote: the change applies when its order is activated.')}
                    onClick={() => startArcQuote('amend')}
                  >
                    {t('cpq.inventory.subscriptions.detail.arc.amend', 'Amend')}
                  </Button>
                ) : null,
              },
              {
                id: CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds.renew,
                priority: CPQ_SUBSCRIPTION_HEADER_ACTIONS.priorities.renew,
                node: showArc ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={arcInFlight !== null || !canArc}
                    title={arcBlockedHint ?? t('cpq.inventory.subscriptions.detail.arc.renewHint', 'Starts a renewal quote for a new term.')}
                    onClick={() => startArcQuote('renew')}
                  >
                    {t('cpq.inventory.subscriptions.detail.arc.renew', 'Renew')}
                  </Button>
                ) : null,
              },
              {
                id: CPQ_SUBSCRIPTION_HEADER_ACTIONS.actionIds.cancel,
                priority: CPQ_SUBSCRIPTION_HEADER_ACTIONS.priorities.cancel,
                node: showArc ? (
                  <Button
                    type="button"
                    variant="destructive-outline"
                    disabled={arcInFlight !== null || !canArc}
                    title={arcBlockedHint ?? t('cpq.inventory.subscriptions.detail.arc.cancelHint', 'Starts a cancellation quote: the subscription ends when its order is activated (an early termination fee may apply). To stop the service right away without a quote, use Terminate.')}
                    onClick={() => startArcQuote('cancel')}
                  >
                    {t('cpq.inventory.subscriptions.detail.arc.cancel', 'Cancel')}
                  </Button>
                ) : null,
              },
            ]}
          />
        }
      />

      {/* Status path — visual progress only, like the order page.
          Transitions still happen via the dedicated endpoints. */}
      <div className="flex items-center gap-3 flex-wrap">
        <StatusPath
          current={sub.status}
          path={['pending', 'active']}
          terminals={['paused', 'suspended', 'grace', 'terminated', 'expired']}
          statusMap={subscriptionStatusMap}
          labels={statusLabels}
          onTransition={onStatusPathTransition}
          allowedTransitions={statusTransitions}
          hints={statusPathHints}
          disabled={transitioning}
          ariaLabel={t('cpq.inventory.subscriptions.detail.statusPath', 'Subscription status path')}
        />
      </div>

      {subStopText && (
        <p className="text-xs text-muted-foreground">
          {t('cpq.inventory.statusActions.subscriptionPeriod', '{status} {period}', { status: inventoryStatusLabel(t, sub.status), period: subStopText })}
          {statusReasonText(t, sub.statusReasonCode, sub.statusReason) ? ` · ${statusReasonText(t, sub.statusReasonCode, sub.statusReason)}` : ''}
        </p>
      )}
      {subScheduledText && (
        <p className="text-xs text-status-warning-text" data-testid="cpq-subscription-scheduled-status">{subScheduledText}</p>
      )}

      {error && <ErrorBanner message={error} />}

      <StatusActionDialog target={statusTarget} onClose={() => setStatusTarget(null)} onDone={() => void reloadAfterStatusChange()} />

      {/* Detail Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="rounded-lg border bg-card p-4 space-y-3">
          <h3 className="text-sm font-medium">{t('cpq.inventory.subscriptions.detail.sections.details', 'Subscription Details')}</h3>
          <div className="grid grid-cols-2 gap-x-4 gap-y-2">
            <Field label={t('cpq.inventory.subscriptions.detail.fields.code', 'Code')} value={sub.code} mono />
            <Field label={t('cpq.inventory.subscriptions.detail.fields.status', 'Status')} value={inventoryStatusLabel(t, sub.status)} />
            <Field label={t('cpq.inventory.subscriptions.detail.fields.billingCycle', 'Billing Cycle')} value={billingCycleText(t, sub.billingCycle)} />
            <Field label={t('cpq.inventory.subscriptions.detail.fields.currency', 'Currency')} value={currency} />
            <Field label={t('cpq.inventory.subscriptions.detail.fields.autoRenew', 'Auto-Renew')} value={sub.autoRenew ? t('cpq.common.yes', 'Yes') : t('cpq.common.no', 'No')} />
            {sub.termMonths != null && <Field label={t('cpq.inventory.subscriptions.detail.fields.term', 'Term')} value={t('cpq.inventory.subscriptions.detail.fields.termMonths', '{count} months', { count: sub.termMonths })} />}
            {/* No start date of its own: the activation day (UI test follow-up U5). */}
            {startDay && <Field label={t('cpq.inventory.subscriptions.detail.fields.startDate', 'Start Date')} value={fmtDay(startDay)} />}
            {sub.currentTermEnd && <Field label={t('cpq.inventory.subscriptions.detail.fields.termEnd', 'Term End')} value={fmtDay(sub.currentTermEnd.slice(0, 10))} />}
            {sub.activatedAt && <Field label={t('cpq.inventory.subscriptions.detail.fields.activated', 'Activated')} value={fmtTime(sub.activatedAt)} />}
            {sub.suspendedAt && <Field label={t('cpq.inventory.subscriptions.detail.fields.suspended', 'Suspended')} value={fmtTime(sub.suspendedAt)} />}
            {sub.terminatedAt && <Field label={t('cpq.inventory.subscriptions.detail.fields.terminated', 'Terminated')} value={fmtTime(sub.terminatedAt)} />}
          </div>
          {sub.description && (
            <div className="pt-1">
              <p className="text-xs text-muted-foreground">{t('cpq.inventory.subscriptions.detail.fields.description', 'Description')}</p>
              <p className="text-sm">{sub.description}</p>
            </div>
          )}
        </div>

        <div className="rounded-lg border bg-card p-4 space-y-3">
          <h3 className="text-sm font-medium">{t('cpq.inventory.subscriptions.detail.sections.pricing', 'Pricing & References')}</h3>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <p className="text-xs text-muted-foreground">{t('cpq.inventory.subscriptions.detail.fields.mrc', 'Monthly Recurring (MRC)')}</p>
              <p className="text-lg font-semibold font-mono">{fmt(sub.mrcAmount, currency)}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('cpq.inventory.subscriptions.detail.fields.nrc', 'Non-Recurring (NRC)')}</p>
              <p className="text-lg font-semibold font-mono">{fmt(sub.nrcAmount, currency)}</p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-2 pt-1">
            <Field label={t('cpq.inventory.subscriptions.detail.fields.customer', 'Customer')} value={<CustomerLink customerId={sub.customerId} customerKind={sub.customerKind} name={sub.customerName} />} />
            <Field label={t('cpq.inventory.subscriptions.detail.fields.created', 'Created')} value={fmtTime(sub.createdAt)} />
            {sub.sourceQuoteId && !sub.sourceQuoteInternal && (
              <div>
                <p className="text-xs text-muted-foreground">{t('cpq.inventory.subscriptions.detail.fields.sourceQuote', 'Source Quote')}</p>
                <button
                  onClick={() => router.push(`/backend/cpq/quotes/${sub.sourceQuoteId}`)}
                  className="text-sm text-primary hover:underline"
                >
                  {sourceQuoteNumber ?? `${sub.sourceQuoteId.slice(0, 8)}…`}
                </button>
              </div>
            )}
            {sub.sourceOrderId && (
              <div>
                <p className="text-xs text-muted-foreground">{t('cpq.inventory.subscriptions.detail.fields.sourceOrder', 'Source Order')}</p>
                <button
                  onClick={() => router.push(`/backend/cpq/orders/${sub.sourceOrderId}`)}
                  className="text-sm text-primary hover:underline"
                >
                  {sourceOrderNumber ?? `${sub.sourceOrderId.slice(0, 8)}…`}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Injected full-width cards (spec 2026-12-15 C4), e.g. the connector's
          billing account card. Renders nothing without a widget. */}
      <InjectionSpot
        spotId={CPQ_SUBSCRIPTION_DETAIL_CARDS_SPOT}
        context={{ recordId: subId, record: sub, reload: reloadAfterStatusChange }}
        data={sub}
      />

      {/* Metadata */}
      {visibleMetadataEntries(sub.metadata).length > 0 && (
        <div className="rounded-lg border bg-card p-4">
          <h3 className="text-sm font-medium mb-2">{t('cpq.inventory.subscriptions.detail.sections.metadata', 'Metadata')}</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1">
            {visibleMetadataEntries(sub.metadata).map(([key, value]) => (
              <div key={key} className="text-xs">
                <span className="text-muted-foreground">{key}: </span>
                <span className="font-medium">{String(value)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Subscription Items */}
      <div>
        <h3 className="text-sm font-medium mb-2 px-1">{t('cpq.inventory.subscriptions.detail.items.title', 'Subscription Items ({count})', { count: flatItems.length })}</h3>
        {flatItems.length === 0 ? (
          <div className="rounded-lg border bg-card py-8 text-center text-sm text-muted-foreground">{t('cpq.inventory.subscriptions.detail.items.empty', 'No items.')}</div>
        ) : (
          <div className="rounded-lg border bg-card divide-y">
            {flatItems.map((item) => {
              const isExpanded = expandedItems.has(item.id)
              const indent = item._depth ?? 0
              const configuration = isExpanded
                ? configurationEntries(t, item.configuration, item.specId ? specAttributes[item.specId] : undefined)
                : []
              return (
                <div key={item.id}>
                  <div
                    className="flex items-center gap-3 px-4 py-3 hover:bg-muted/30 transition-colors cursor-pointer"
                    style={{ paddingLeft: `${16 + indent * 24}px` }}
                    onClick={() => toggleItem(item.id)}
                  >
                    <button className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground">
                      <svg className={`h-4 w-4 transition-transform ${isExpanded ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" strokeWidth="2" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
                      </svg>
                    </button>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-sm">{item.name}</span>
                        {item.quantity > 1 && <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium">x{item.quantity}</span>}
                        <StatusBadge status={item.status} />
                        {stopPeriodText(t, item, fmtDay) && (
                          <span className="text-xs text-muted-foreground">{stopPeriodText(t, item, fmtDay)}</span>
                        )}
                        {scheduledStatusText(t, item.scheduledStatuses, fmtDay) && (
                          <span className="text-xs text-status-warning-text" data-testid="cpq-item-scheduled-status">{scheduledStatusText(t, item.scheduledStatuses, fmtDay)}</span>
                        )}
                      </div>
                    </div>
                    <div className="shrink-0 text-right text-xs space-y-0.5">
                      {Number(item.mrcAmount) > 0 && <div><span className="text-muted-foreground">{t('cpq.inventory.subscriptions.detail.items.mrc', 'MRC')}{' '}</span><span className="font-mono font-medium">{fmt(item.mrcAmount, item.currencyCode || currency)}</span></div>}
                      {Number(item.nrcAmount) > 0 && <div><span className="text-muted-foreground">{t('cpq.inventory.subscriptions.detail.items.nrc', 'NRC')}{' '}</span><span className="font-mono font-medium">{fmt(item.nrcAmount, item.currencyCode || currency)}</span></div>}
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="border-t bg-muted/10 px-12 py-3 space-y-3" style={{ paddingLeft: `${40 + indent * 24}px` }}>
                      {itemActionsEnabled && allowedActions(item.status, item.scheduledStatuses).length > 0 && (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs text-muted-foreground">{t('cpq.inventory.statusActions.itemActions', 'This item:')}</span>
                          {allowedActions(item.status, item.scheduledStatuses).map((action) => (
                            <Button
                              key={action}
                              type="button"
                              size="sm"
                              variant={action === 'terminate' ? 'destructive-outline' : 'outline'}
                              onClick={() => setStatusTarget({ subscriptionId: sub.id, subscriptionItemId: item.id, label: item.name, action })}
                            >
                              {statusActionLabel(t, action)}
                            </Button>
                          ))}
                        </div>
                      )}
                      {statusReasonText(t, item.statusReasonCode, item.statusReason) && (
                        <Field label={t('cpq.inventory.statusActions.fields.reason', 'Reason')} value={statusReasonText(t, item.statusReasonCode, item.statusReason)} />
                      )}
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2">
                        {item.offeringId && (
                          <RefField
                            label={t('cpq.inventory.subscriptions.detail.fields.offering', 'Offering')}
                            name={offeringNames[item.offeringId]}
                            fallback={item.offeringId}
                            onClick={() => router.push(`/backend/cpq/offerings/${item.offeringId}`)}
                          />
                        )}
                        {item.specId && (
                          <RefField
                            label={t('cpq.inventory.subscriptions.detail.fields.specification', 'Specification')}
                            name={specNames[item.specId]}
                            fallback={item.specId}
                            onClick={() => router.push(`/backend/cpq/specifications/${item.specId}`)}
                          />
                        )}
                        {item.productId && (
                          <RefField
                            label={t('cpq.inventory.subscriptions.detail.fields.product', 'Product')}
                            name={productNames[item.productId]}
                            fallback={item.productId}
                            onClick={() => router.push(`/backend/catalog/products/${item.productId}`)}
                          />
                        )}
                        <Field label={t('cpq.inventory.subscriptions.detail.fields.currency', 'Currency')} value={item.currencyCode || currency} />
                        <Field label={t('cpq.inventory.subscriptions.detail.fields.quantity', 'Quantity')} value={String(item.quantity)} />
                        {item.capacityTotal && <Field label={t('cpq.inventory.subscriptions.detail.fields.capacity', 'Capacity')} value={`${item.capacityUsed ?? '0'} / ${item.capacityTotal} ${item.capacityUnit ?? ''}`} />}
                      </div>

                      {configuration.length > 0 && (
                        <div>
                          <p className="text-xs font-medium text-muted-foreground mb-1">{t('cpq.inventory.subscriptions.detail.items.configuration', 'Configuration')}</p>
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1">
                            {configuration.map((entry) => (
                              <div key={entry.key} className="text-xs">
                                <span className="text-muted-foreground">{entry.label}: </span>
                                <span className="font-medium">{entry.value}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {item.charges && item.charges.length > 0 && (
                        <div>
                          <p className="text-xs font-medium text-muted-foreground mb-1">{t('cpq.inventory.subscriptions.detail.items.charges', 'Charges')}</p>
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="text-muted-foreground">
                                <th className="text-left py-1 font-medium">{t('cpq.inventory.subscriptions.detail.charges.charge', 'Charge')}</th>
                                <th className="text-left py-1 font-medium">{t('cpq.inventory.subscriptions.detail.charges.type', 'Type')}</th>
                                <th className="text-right py-1 font-medium">{t('cpq.inventory.subscriptions.detail.charges.list', 'List')}</th>
                                <th className="text-right py-1 font-medium">{t('cpq.inventory.subscriptions.detail.charges.offer', 'Offer')}</th>
                                <th className="text-right py-1 font-medium">{t('cpq.inventory.subscriptions.detail.charges.qty', 'Qty')}</th>
                                <th className="text-right py-1 font-medium">{t('cpq.inventory.subscriptions.detail.charges.total', 'Total')}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {item.charges.map((raw, i) => {
                                const c = parseStoredCharge(raw)
                                if (!c) return null
                                return (
                                  <React.Fragment key={i}>
                                    <tr className="border-t border-dashed border-border/50">
                                      <td className="py-1">{c.chargeName}</td>
                                      <td className="py-1">{chargeTypeLabel(t, c.chargeType)}</td>
                                      <td className="py-1 text-right font-mono text-muted-foreground">{fmt(c.listUnitPrice ?? c.unitPrice, currency)}</td>
                                      <td className="py-1 text-right font-mono">
                                        <span className="inline-flex items-center gap-1">
                                          <DepthBadge before={c.listUnitPrice ?? c.unitPrice} after={c.unitPrice} />
                                          {fmt(c.unitPrice, currency)}
                                        </span>
                                      </td>
                                      <td className="py-1 text-right font-mono">{c.quantity ?? '—'}</td>
                                      <td className="py-1 text-right font-mono">{c.totalPrice != null ? <ChargePeriodTotal charge={c} currency={currency} format={fmt} /> : '-'}</td>
                                    </tr>
                                    {c.schedule?.length ? (
                                      <tr>
                                        <td colSpan={6} className="pb-2 pl-4">
                                          <div className="font-medium text-muted-foreground mb-1 text-xs">{t('cpq.phases.scheduleTitle', 'Price phases')}</div>
                                          <PriceScheduleTable schedule={c.schedule} currency={currency} />
                                        </td>
                                      </tr>
                                    ) : null}
                                    {(c.adjustments?.length ?? 0) > 0 && (
                                      <tr>
                                        <td colSpan={6} className="pb-2 pl-4">
                                          <PriceWaterfall charge={c} currency={currency} />
                                        </td>
                                      </tr>
                                    )}
                                  </React.Fragment>
                                )
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {visibleMetadataEntries(item.metadata).length > 0 && (
                        <div>
                          <p className="text-xs font-medium text-muted-foreground mb-1">{t('cpq.inventory.subscriptions.detail.items.metadata', 'Metadata')}</p>
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1">
                            {visibleMetadataEntries(item.metadata).map(([key, value]) => (
                              <div key={key} className="text-xs">
                                <span className="text-muted-foreground">{key}: </span>
                                <span className="font-medium">{String(value)}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* The subscriptions API does not always send item timestamps: show only valid ones (never "Invalid Date"). */}
                      <div className="flex gap-4 text-xs text-muted-foreground">
                        {item.createdAt && !Number.isNaN(Date.parse(String(item.createdAt))) && (
                          <span>{t('cpq.inventory.subscriptions.detail.items.createdAt', 'Created: {date}', { date: fmtTime(item.createdAt) })}</span>
                        )}
                        {item.updatedAt && !Number.isNaN(Date.parse(String(item.updatedAt))) && (
                          <span>{t('cpq.inventory.subscriptions.detail.items.updatedAt', 'Updated: {date}', { date: fmtTime(item.updatedAt) })}</span>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* XD-250 Change History */}
      <div>
        <h3 className="text-sm font-medium mb-2 px-1">{t('cpq.inventory.subscriptions.detail.changeLog.title', 'Change History ({count})', { count: changeLog.length })}</h3>
        {changeLogLoading ? (
          <div className="rounded-lg border bg-card py-6 text-center text-sm text-muted-foreground">{t('cpq.inventory.subscriptions.detail.loading', 'Loading…')}</div>
        ) : changeLog.length === 0 ? (
          <div className="rounded-lg border bg-card py-6 text-center text-sm text-muted-foreground">{t('cpq.inventory.subscriptions.detail.changeLog.empty', 'No ARC changes yet.')}</div>
        ) : (
          <div className="rounded-lg border bg-card divide-y">
            {changeLog.map((row) => (
              <div key={row.id} className="px-4 py-3 space-y-1">
                <div className="flex items-center gap-2">
                  <Tag variant={CHANGE_TYPE_VARIANTS[row.changeType] ?? 'neutral'}>
                    {changeTypeLabel(t, row.changeType)}
                  </Tag>
                  <span className="text-xs text-muted-foreground">
                    {fmtTime(row.performedAt ?? row.effectiveAt)}
                  </span>
                  {/* UC-C5: an amendment that takes effect on another day than it was performed. */}
                  {row.performedAt && row.effectiveAt.slice(0, 10) !== row.performedAt.slice(0, 10) && (
                    <span className="text-xs text-muted-foreground" data-testid="cpq-change-log-effective">
                      {t('cpq.inventory.subscriptions.detail.changeLog.effective', 'Effective {date}', { date: fmtDay(row.effectiveAt.slice(0, 10)) })}
                    </span>
                  )}
                  {(row.performedByName || row.performedByEmail) && (
                    <span className="text-xs text-muted-foreground" data-testid="cpq-change-log-performer">
                      {t('cpq.inventory.subscriptions.detail.changeLog.performedBy', 'by {name}', { name: row.performedByName ?? row.performedByEmail ?? '' })}
                    </span>
                  )}
                  {row.sourceQuoteId && !row.sourceQuoteInternal && (
                    <button
                      onClick={() => router.push(`/backend/cpq/quotes/${row.sourceQuoteId}`)}
                      className="text-xs text-primary hover:underline"
                    >
                      {t('cpq.inventory.subscriptions.detail.changeLog.quote', 'Quote {number}', { number: logQuoteNumbers[row.sourceQuoteId] ?? `${row.sourceQuoteId.slice(0, 8)}…` })}
                    </button>
                  )}
                  {row.sourceOrderId && (
                    <button
                      onClick={() => router.push(`/backend/cpq/orders/${row.sourceOrderId}`)}
                      className="text-xs text-primary hover:underline"
                    >
                      {t('cpq.inventory.subscriptions.detail.changeLog.order', 'Order {number}', { number: logOrderNumbers[row.sourceOrderId] ?? `${row.sourceOrderId.slice(0, 8)}…` })}
                    </button>
                  )}
                </div>
                <ChangeLogLineDetails row={row} currency={currency} />
                {row.termChange && (
                  <div className="text-xs text-muted-foreground">
                    {t('cpq.inventory.subscriptions.detail.changeLog.term', 'Term: {from} → {to}', {
                      from: termDayText(row.termChange.oldTermEnd, fmtDay),
                      to: termDayText(row.termChange.newTermEnd, fmtDay),
                    })}
                  </div>
                )}
                {row.changeType === 'status' && (statusReasonCodeLabel(t, row.reasonCode) || statusReasonText(t, changeLogStatusReasonCode(row.lineChanges), row.reasonText)) && (
                  <div className="text-xs text-muted-foreground" data-testid="cpq-change-log-status-reason">
                    {[
                      statusReasonCodeLabel(t, row.reasonCode)
                        ? t('cpq.inventory.subscriptions.detail.changeLog.statusAction', 'Action: {action}', { action: statusReasonCodeLabel(t, row.reasonCode) ?? '' })
                        : null,
                      statusReasonText(t, changeLogStatusReasonCode(row.lineChanges), row.reasonText)
                        ? t('cpq.inventory.subscriptions.detail.changeLog.reason', 'Reason: {code}', { code: statusReasonText(t, changeLogStatusReasonCode(row.lineChanges), row.reasonText) ?? '' })
                        : null,
                    ].filter(Boolean).join(' · ')}
                  </div>
                )}
                {row.changeType !== 'status' && row.reasonCode && (
                  <div className="text-xs text-muted-foreground">
                    {row.reasonText
                      ? t('cpq.inventory.subscriptions.detail.changeLog.reasonWithText', 'Reason: {code} ({text})', { code: arcReasonLabel(t, row.reasonCode), text: row.reasonText })
                      : t('cpq.inventory.subscriptions.detail.changeLog.reason', 'Reason: {code}', { code: arcReasonLabel(t, row.reasonCode) })}
                  </div>
                )}
                {row.etfAmount && (
                  <div className="text-xs text-muted-foreground">
                    {t('cpq.inventory.subscriptions.detail.changeLog.etf', 'ETF: {amount} {currency}', { amount: row.etfAmount, currency: row.etfCurrency ?? '' })}
                  </div>
                )}
                {row.mergedIntoSubscriptionId && (
                  <div className="text-xs text-muted-foreground">
                    {t('cpq.inventory.subscriptions.detail.changeLog.mergedInto', 'Merged into')}{' '}
                    <button
                      onClick={() =>
                        router.push(`/backend/cpq/inventory/subscriptions/${row.mergedIntoSubscriptionId}`)
                      }
                      className="text-primary hover:underline"
                    >
                      {logSubscriptionNames[row.mergedIntoSubscriptionId] ?? t('cpq.inventory.subscriptions.detail.changeLog.mergedIntoSubscription', 'the new subscription')}
                    </button>
                  </div>
                )}
                {row.mergedFromSubscriptionIds && row.mergedFromSubscriptionIds.length > 0 && (
                  <div className="text-xs text-muted-foreground">
                    {t('cpq.inventory.subscriptions.detail.changeLog.mergedFrom', 'Merged from {count} subscriptions', { count: row.mergedFromSubscriptionIds.length })}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Linked Assets */}
      <div>
        <h3 className="text-sm font-medium mb-2 px-1">{t('cpq.inventory.subscriptions.detail.assets.title', 'Linked Assets ({count})', { count: assets.length })}</h3>
        {assets.length === 0 ? (
          <div className="rounded-lg border bg-card py-8 text-center text-sm text-muted-foreground">{t('cpq.inventory.subscriptions.detail.assets.empty', 'No assets linked to this subscription.')}</div>
        ) : (
          <div className="rounded-lg border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium">{t('cpq.inventory.subscriptions.detail.assets.table.code', 'Code')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('cpq.inventory.subscriptions.detail.assets.table.name', 'Name')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('cpq.inventory.subscriptions.detail.assets.table.type', 'Type')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('cpq.inventory.subscriptions.detail.assets.table.status', 'Status')}</th>
                  <th className="px-4 py-3 text-right font-medium">{t('cpq.inventory.subscriptions.detail.assets.table.price', 'Price')}</th>
                  <th className="px-4 py-3 text-right font-medium">{t('cpq.inventory.subscriptions.detail.assets.table.qty', 'Qty')}</th>
                </tr>
              </thead>
              <tbody>
                {assets.map((a) => (
                  <tr key={a.id} onClick={() => router.push(`/backend/cpq/inventory/assets/${a.id}`)} className="border-b cursor-pointer hover:bg-muted/30 transition-colors">
                    <td className="px-4 py-3 text-muted-foreground">{a.code}</td>
                    <td className="px-4 py-3 font-medium text-primary">{a.name}</td>
                    <td className="px-4 py-3">{assetTypeLabel(t, a.assetType)}</td>
                    <td className="px-4 py-3"><StatusBadge status={a.status} /></td>
                    <td className="px-4 py-3 text-right font-mono">{fmt(a.purchasePrice, a.currencyCode || currency)}</td>
                    <td className="px-4 py-3 text-right font-mono">{a.quantity}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

type FlatItem = SubscriptionItem & { _depth: number }

/** A term end of the change log (`YYYY-MM-DD` or a timestamp) in the UI locale; "-" when missing. */
function termDayText(value: unknown, fmtDay: (day: string) => string): string {
  return typeof value === 'string' && value ? fmtDay(value) : '-'
}

function flattenItems(items: SubscriptionItem[], depth = 0): FlatItem[] {
  const result: FlatItem[] = []
  for (const item of items) {
    result.push({ ...item, _depth: depth })
    if (item.children && item.children.length > 0) {
      result.push(...flattenItems(item.children, depth + 1))
    }
  }
  return result
}

/** Tooltip of a status action button (and of the status path chip that runs it). */
function statusActionButtonHint(t: TranslateFn, action: SubscriptionStatusAction): string {
  switch (action) {
    case 'pause': return t('cpq.inventory.subscriptions.detail.pauseHint', 'Stops the service for a while at the customer\'s request. By default billing does not charge paused days.')
    case 'suspend': return t('cpq.inventory.subscriptions.detail.suspendHint', 'Cuts the service, usually for non-payment. By default billing keeps charging.')
    case 'grace': return t('cpq.inventory.subscriptions.detail.graceHint', 'Payment is overdue but the service stays on: billed normally, a warning before a suspension.')
    case 'resume': return t('cpq.inventory.subscriptions.detail.resumeHint', 'Runs the service again from a date; also cancels a pause, suspension or grace period scheduled on or after it.')
    case 'terminate': return t('cpq.inventory.subscriptions.detail.terminateHint', 'Ends the service now or on a date, without a quote. Billing ends the items like a cancellation.')
  }
}

function Field({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className={`text-sm ${mono ? 'font-mono' : ''}`}>{value}</div>
    </div>
  )
}

// Field for a foreign-key reference: shows the resolved display name as
// a primary-coloured link, falling back to a short UUID until the name
// lands. Clicking navigates to the referenced record.
function RefField({
  label,
  name,
  fallback,
  onClick,
}: {
  label: string
  name: string | undefined
  fallback: string
  onClick: () => void
}) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <button
        type="button"
        onClick={onClick}
        className="text-sm text-primary hover:underline text-left truncate max-w-full"
        title={name ?? fallback}
      >
        {name ?? `${fallback.slice(0, 12)}…`}
      </button>
    </div>
  )
}

function Spinner() {
  return (
    <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
    </svg>
  )
}

function ErrorBanner({ message }: { message: string }) {
  return <Alert variant="destructive">{message}</Alert>
}

// XD-250 — render the per-line summary of an ARC change, with inline product
// names and before/after MRC values. Falls back gracefully when snapshots are
// missing (older log rows) or when lineChanges is null (cancel / merge).
/** A captured device detail as text: lists joined, booleans as yes / no, empty as a dash. */
function fulfillmentValueText(t: TranslateFn, value: unknown): string {
  if (value === null || value === undefined || value === '') return '-'
  if (typeof value === 'boolean') return value ? t('cpq.common.yes', 'Yes') : t('cpq.common.no', 'No')
  if (Array.isArray(value)) return value.map(String).join(', ')
  return String(value)
}

/**
 * Spec 2026-12-10 UC-C2: the device details a `fulfillment` entry captured.
 * Grouped by asset (spec 2026-12-15 C3): the device name once, then one line
 * per attribute. `initial`: the values the activation captured, shown on the
 * `created` entry as part of the subscription's definition (no "from").
 */
function FulfillmentChangeDetails({ entries, initial = false }: { entries: LineChangeEntry[]; initial?: boolean }) {
  const t = useT()
  const groups = groupFulfillmentEntries(entries)
  return (
    <div className="mt-1.5 rounded border bg-muted/20 px-3 py-2 space-y-2" data-testid="cpq-change-log-fulfillment">
      {groups.map((group) => (
        <div key={group.key} className="space-y-0.5 text-xs">
          <div className="font-medium">
            {group.assetLabel ?? t('cpq.inventory.subscriptions.detail.changeLog.device', 'Device')}
          </div>
          {group.entries.map((entry, index) => {
            const attribute = entry.attributeName ?? entry.attributeKey ?? ''
            const to = entry.valueLabel ?? fulfillmentValueText(t, entry.value)
            return (
              <div key={`${entry.attributeKey ?? ''}-${index}`} className="pl-3">
                {initial
                  ? t('cpq.inventory.subscriptions.detail.changeLog.fulfillmentAttributeValue', '{attribute}: {value}', { attribute, value: to })
                  : t('cpq.inventory.subscriptions.detail.changeLog.fulfillmentAttributeChange', '{attribute}: {from} → {to}', {
                      attribute,
                      from: entry.previousValueLabel ?? fulfillmentValueText(t, entry.previousValue),
                      to,
                    })}
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}

function ChangeLogLineDetails({ row, currency }: { row: ChangeLogRow; currency: string }) {
  const fulfillment = (row.lineChanges ?? []).filter((entry) => entry.action === 'fulfillment')
  if (row.changeType === 'fulfillment') {
    return fulfillment.length > 0 ? <FulfillmentChangeDetails entries={fulfillment} /> : null
  }
  // A `created` entry may carry the device details its activation captured:
  // they are shown with the items, as part of the initial definition.
  const items = <ChangeLogItemDetails row={row} currency={currency} />
  if (row.changeType !== 'created' || fulfillment.length === 0) return items
  return (
    <>
      {items}
      <FulfillmentChangeDetails entries={fulfillment} initial />
    </>
  )
}

function ChangeLogItemDetails({ row, currency }: { row: ChangeLogRow; currency: string }) {
  const t = useT()
  const itemFallback = t('cpq.inventory.subscriptions.detail.changeLog.item', 'Item')
  const beforeItems = new Map<string, SnapshotItem>(
    (row.beforeSnapshot?.items ?? []).map((it) => [it.id, it]),
  )
  const afterItems = new Map<string, SnapshotItem>(
    (row.afterSnapshot?.items ?? []).map((it) => [it.id, it]),
  )

  type DerivedChange = {
    key: string
    action: ChangeLineAction
    name: string
    beforeMrc: number | null
    afterMrc: number | null
    delta: number | null
    fromStatus?: string
    toStatus?: string
    effectiveDate?: string
    scheduled?: boolean
    applied?: boolean
    cancelledScheduled?: CancelledScheduledView[]
    assetStatus?: string
  }

  const derived: DerivedChange[] = []

  if (row.lineChanges && row.lineChanges.length > 0) {
    for (let i = 0; i < row.lineChanges.length; i++) {
      const lc = row.lineChanges[i]
      // Device details render on their own (`FulfillmentChangeDetails`).
      if (lc.action === 'fulfillment') continue
      const itemId = lc.itemId ?? ''
      const before = beforeItems.get(itemId)
      const after = afterItems.get(itemId)
      const item = after ?? before
      if (lc.action === 'status') {
        derived.push({
          key: `${itemId}-${i}`, action: 'status', name: item?.name ?? itemFallback,
          beforeMrc: null, afterMrc: null, delta: null, fromStatus: lc.fromStatus, toStatus: lc.toStatus,
          effectiveDate: lc.effectiveDate, scheduled: lc.scheduled === true, applied: lc.applied === true,
          cancelledScheduled: lc.cancelledScheduled,
        })
        continue
      }
      if (isAssetChangeAction(lc.action)) {
        derived.push({
          key: `${lc.assetId ?? itemId}-${i}`, action: lc.action,
          name: lc.name ?? t('cpq.inventory.subscriptions.detail.changeLog.device', 'Device'),
          beforeMrc: null, afterMrc: null, delta: null, assetStatus: lc.status,
        })
        continue
      }
      const beforeMrc = before ? Number(before.mrcAmount ?? 0) : null
      const afterMrc = after ? Number(after.mrcAmount ?? 0) : null
      const explicitDelta = lc.mrcDelta != null ? Number(lc.mrcDelta) : null
      const computedDelta =
        beforeMrc != null && afterMrc != null ? afterMrc - beforeMrc : null
      derived.push({
        key: `${itemId}-${i}`,
        action: lc.action,
        name: item?.name ?? (lc.action === 'add' ? t('cpq.inventory.subscriptions.detail.changeLog.newItem', 'New item') : itemFallback),
        beforeMrc,
        afterMrc:
          lc.action === 'add' && afterMrc == null && lc.mrcAmount != null
            ? Number(lc.mrcAmount)
            : afterMrc,
        delta: explicitDelta ?? computedDelta,
      })
    }
  } else if (row.changeType === 'cancel' && row.beforeSnapshot?.items) {
    // applyCancel writes lineChanges=null; surface the items that got terminated.
    for (const it of row.beforeSnapshot.items) {
      const mrc = Number(it.mrcAmount ?? 0)
      derived.push({
        key: it.id,
        action: 'cancel',
        name: it.name ?? itemFallback,
        beforeMrc: mrc,
        afterMrc: 0,
        delta: -mrc,
      })
    }
  } else if (row.changeType === 'merge-result' && row.afterSnapshot?.items) {
    for (const it of row.afterSnapshot.items) {
      const mrc = Number(it.mrcAmount ?? 0)
      derived.push({
        key: it.id,
        action: 'add',
        name: it.name ?? itemFallback,
        beforeMrc: null,
        afterMrc: mrc,
        delta: null,
      })
    }
  } else if (row.changeType === 'merge-source' && row.beforeSnapshot?.items) {
    for (const it of row.beforeSnapshot.items) {
      const mrc = Number(it.mrcAmount ?? 0)
      derived.push({
        key: it.id,
        action: 'cancel',
        name: it.name ?? itemFallback,
        beforeMrc: mrc,
        afterMrc: 0,
        delta: -mrc,
      })
    }
  }

  if (derived.length === 0) {
    // Amend / renew without any actual line edits — service writes lineChanges=[]
    // because line 1641 of cpqInventoryService.applyLineChanges only records modify
    // entries with a real delta. Show an explicit note so the operator knows
    // the activation happened but nothing on items moved.
    if (row.changeType === 'amend' || row.changeType === 'renew') {
      return (
        <div className="mt-1.5 text-xs text-muted-foreground italic">
          {t('cpq.inventory.subscriptions.detail.changeLog.noItemChanges', 'No item-level changes recorded.')}
        </div>
      )
    }
    return null
  }

  return (
    <div className="mt-1.5 rounded border bg-muted/20 px-3 py-2 space-y-1">
      {derived.map((d) => (
        <ChangeLogLineRow key={d.key} change={d} currency={currency} />
      ))}
    </div>
  )
}

type ChangeLineAction = LineChangeEntry['action']

const ACTION_GLYPH: Record<ChangeLineAction, { sign: string; color: string }> = {
  add: { sign: '+', color: 'text-status-success-text' },
  modify: { sign: '~', color: 'text-status-info-text' },
  cancel: { sign: '−', color: 'text-destructive' },
  status: { sign: '•', color: 'text-status-warning-text' },
  fulfillment: { sign: '•', color: 'text-status-info-text' },
  add_asset: { sign: '+', color: 'text-status-success-text' },
  retire_asset: { sign: '−', color: 'text-destructive' },
  move_asset: { sign: '↪', color: 'text-status-info-text' },
}

function actionGlyphLabel(t: TranslateFn, action: ChangeLineAction): string {
  switch (action) {
    case 'add': return t('cpq.inventory.subscriptions.detail.changeLog.action.add', 'added')
    case 'modify': return t('cpq.inventory.subscriptions.detail.changeLog.action.modify', 'modified')
    case 'cancel': return t('cpq.inventory.subscriptions.detail.changeLog.action.cancel', 'removed')
    case 'status': return t('cpq.inventory.subscriptions.detail.changeLog.action.status', 'status changed')
    case 'fulfillment': return t('cpq.inventory.subscriptions.detail.changeLog.action.fulfillment', 'device details captured')
    case 'add_asset': return t('cpq.inventory.subscriptions.detail.changeLog.action.addAsset', 'device added')
    case 'retire_asset': return t('cpq.inventory.subscriptions.detail.changeLog.action.retireAsset', 'device taken back')
    case 'move_asset': return t('cpq.inventory.subscriptions.detail.changeLog.action.moveAsset', 'device kept')
    default: return String(action)
  }
}

function ChangeLogLineRow({
  change,
  currency,
}: {
  change: {
    action: ChangeLineAction
    name: string
    beforeMrc: number | null
    afterMrc: number | null
    delta: number | null
    fromStatus?: string
    toStatus?: string
    effectiveDate?: string
    scheduled?: boolean
    applied?: boolean
    cancelledScheduled?: CancelledScheduledView[]
    assetStatus?: string
  }
  currency: string
}) {
  const t = useT()
  const locale = useLocale()
  // A change-log action this page does not know yet must not take the whole page down.
  const glyph = ACTION_GLYPH[change.action] ?? ACTION_GLYPH.modify
  const showPriceChange =
    change.action === 'modify' &&
    change.beforeMrc != null &&
    change.afterMrc != null &&
    change.beforeMrc !== change.afterMrc
  const showSinglePrice =
    !showPriceChange &&
    ((change.action === 'add' && change.afterMrc != null && change.afterMrc > 0) ||
      (change.action === 'cancel' && change.beforeMrc != null && change.beforeMrc > 0))
  const showDelta = change.delta != null && change.delta !== 0
  const isNoopModify =
    change.action === 'modify' && !showPriceChange && !showDelta

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
      <span className={`font-bold w-3 text-center ${glyph.color}`} title={actionGlyphLabel(t, change.action)}>
        {glyph.sign}
      </span>
      <span className="font-medium text-foreground">{change.name}</span>
      {change.action === 'status' && change.toStatus && (
        <span className="text-muted-foreground" data-testid="cpq-change-log-status">
          {statusChangeText(t, change, (day) => formatDisplayDate(day, locale) ?? day, (status) => inventoryStatusLabel(t, status))}
        </span>
      )}
      {isAssetChangeAction(change.action) && (
        <span className="text-muted-foreground" data-testid="cpq-change-log-device">
          {assetChangeText(t, { action: change.action, status: change.assetStatus }, (status) => inventoryStatusLabel(t, status))}
        </span>
      )}
      {showPriceChange && (
        <span className="font-mono text-muted-foreground">
          {t('cpq.inventory.subscriptions.detail.changeLog.priceChangePerMonth', '{before} → {after}/mo', {
            before: fmt(change.beforeMrc!, currency),
            after: fmt(change.afterMrc!, currency),
          })}
        </span>
      )}
      {showSinglePrice && change.action === 'add' && (
        <span className="font-mono text-muted-foreground">
          {t('cpq.inventory.subscriptions.detail.changeLog.pricePerMonth', '{price}/mo', { price: fmt(change.afterMrc!, currency) })}
        </span>
      )}
      {showSinglePrice && change.action === 'cancel' && (
        <span className="font-mono text-muted-foreground">
          {t('cpq.inventory.subscriptions.detail.changeLog.wasPricePerMonth', 'was {price}/mo', { price: fmt(change.beforeMrc!, currency) })}
        </span>
      )}
      {showDelta && (
        <span
          className={`font-mono font-medium ${change.delta! > 0 ? 'text-status-success-text' : 'text-destructive'}`}
        >
          {t('cpq.inventory.subscriptions.detail.changeLog.deltaPerMonth', '({delta}/mo)', {
            delta: `${change.delta! > 0 ? '+' : ''}${fmt(change.delta!, currency)}`,
          })}
        </span>
      )}
      {isNoopModify && (
        <span className="text-muted-foreground italic">{t('cpq.inventory.subscriptions.detail.changeLog.noPriceChange', 'no price change')}</span>
      )}
    </div>
  )
}
