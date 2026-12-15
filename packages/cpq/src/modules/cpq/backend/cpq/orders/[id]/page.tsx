"use client"
import * as React from 'react'
import { useRouter, useParams } from 'next/navigation'
import { ArrowRight, ExternalLink, Play, X } from 'lucide-react'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { DetailHeaderActions } from '../../../../components/DetailHeaderActions'
import { CPQ_ORDER_HEADER_ACTIONS } from '../../../../lib/detailHeaderActions'
import {
  orderCpqStatusMap,
  type OrderCpqStatus,
} from '../../../../components/statusMaps'
import { StatusPath } from '../../../../components/StatusPath'
import { ChargeBreakdownTable, type ChargeRowView } from '../../../../components/ChargeBreakdownTable'
import { OrderPriceAdjustmentsPanel, type OrderPriceAdjustment } from './_components/OrderPriceAdjustmentsPanel'
import { ActivateOrderDialog } from './_components/ActivateOrderDialog'
import { activeFulfillmentAttributes, type FulfillmentAttributeView } from '../../../../lib/fulfillmentAttributes'
import { PricingSummaryCard, type PricingSummaryView } from '../../../../components/PricingSummaryCard'
import { ArcLineDiff, LineActionBadge } from '../../../../components/ArcLineDiff'
import { arcRecurringDelta } from '../../../../lib/quoteSummaryView'
import { isArcCancelledLine } from '../../../../services/arcLineRemoval'
import { useLocale, useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate, formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { InjectedDetailTabs } from '../../../../components/InjectedDetailTabs'
import { CustomerLink } from '../../../../components/CustomerLink'
import { ORDER_PATH_STATUSES, ORDER_TERMINAL_STATUSES, configurationEntries, orderStatusLabel, quoteTypeLabel, type ConfigurationAttribute } from '../../../../lib/viewText'
import { apiErrorText } from '../../../../lib/quoteErrorText'
import { inventoryStatusLabel } from '../../inventory/shared'

import { CPQ_ORDER_DETAIL_TABS_SPOT, type CpqOrderDetailInjectionContext } from '../../../../lib/orderDetailInjection'

// ─── Types ───────────────────────────────────────────────────────

type ArcLineSource = {
  subscriptionItemId: string
  name: string
  mrcAmount: number
  nrcAmount: number
  quantity: number
}

type TierBreakdownEntry = { tier: number; from: number; to: number; pricePerUnit: number; quantity: number; subtotal: number }
type RuleAdjustment = { ruleCode: string; ruleName: string; ruleType: string; value: number; unitPriceBefore: number; unitPriceAfter: number; delta: number; origin?: 'rule' | 'manual'; adjustmentId?: string; reasonCode?: string }

type ResolvedCharge = {
  chargeName?: string
  chargeType?: string
  pricingMethod?: 'flat' | 'tiered' | 'per_unit'
  unitPrice?: number
  quantity?: number | null
  totalPrice?: number | null
  note?: string | null
  breakdown?: { tiers: TierBreakdownEntry[] } | null
  adjustments?: RuleAdjustment[] | null
  listUnitPrice?: number
  listTotalPrice?: number | null
  standardUnitPrice?: number
  standardTotalPrice?: number | null
}

/** Order lines carry the quote's stored waterfall verbatim (no recalculation at conversion). */
/** Specification attributes per spec id, so line configurations show attribute names and option labels. */
/** A specification attribute as the spec route returns it (fulfillment fields included, UC-C2). */
type SpecAttribute = ConfigurationAttribute & FulfillmentAttributeView

const SpecAttributesContext = React.createContext<Record<string, SpecAttribute[]>>({})

function toChargeRow(c: ResolvedCharge): ChargeRowView {
  return { ...c, chargeName: c.chargeName ?? '—', chargeType: (c.chargeType ?? 'mrc') as 'nrc' | 'mrc' | 'usage', unitPrice: c.unitPrice ?? 0, totalPrice: c.totalPrice ?? null }
}

type OrderLineResult = {
  lineId: string
  offeringId: string | null
  offeringName: string
  offeringType: string | null
  productId: string | null
  specId: string | null
  action: string
  parentLineId: string | null
  quantity: number
  configuration: Record<string, unknown>
  startDate: string | null
  termMonths: number | null
  endDate: string | null
  nrcTotal: number
  mrcTotal: number
  charges: ResolvedCharge[]
  sourceQuoteLineId: string | null
  arcSource: ArcLineSource | null
}

type OrderResult = {
  id: string
  orderId: string
  orderNumber: string
  customerId: string
  /** Customer display name (person or company), resolved by the GET; null when it cannot be read. */
  customerName?: string | null
  customerKind?: 'person' | 'company' | null
  cpqStatus: string
  sourceQuoteId: string | null
  /** The source quote is internal (order entry, spec 2026-12-15 C1): no Source Quote link. */
  sourceQuoteInternal?: boolean
  quoteType: string
  currencyCode: string
  pricingSummary: PricingSummaryView & { currencyCode: string }
  activatedAt: string | null
  /** Amend orders (UC-C5): the chosen effective date, `YYYY-MM-DD`; null = the activation day. */
  arcEffectiveDate?: string | null
  createdAt: string
  lines: OrderLineResult[]
  /** The source quote's negotiated prices, read-only (D8). */
  priceAdjustments?: OrderPriceAdjustment[]
}

const ARC_BADGE_VARIANTS: Record<string, 'brand' | 'success' | 'error'> = {
  amend: 'brand',
  renew: 'success',
  cancel: 'error',
}


// ─── Constants ───────────────────────────────────────────────────

function fmt(amount: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount)
}

async function apiJson<T>(t: TranslateFn, url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  const json = await res.json()
  if (!res.ok) {
    // Coded refusals (BUNDLE_INCOMPLETE, PRICING_UNAVAILABLE, ...) explain themselves in `errors[]`;
    // V-LINE codes and the PRICING_UNAVAILABLE hint are shown in the UI language.
    throw new Error(apiErrorText(t, json, res.status))
  }
  return json as T
}

// ─── Main Page ───────────────────────────────────────────────────

export default function CpqOrderDetailPage(props: { params?: { id?: string } }) {
  const router = useRouter()
  const t = useT()
  const locale = useLocale()
  const orderStatusLabels = React.useMemo(
    () => Object.fromEntries([...ORDER_PATH_STATUSES, ...ORDER_TERMINAL_STATUSES].map((status) => [status, orderStatusLabel(t, status)])),
    [t],
  )
  const urlParams = useParams()
  const cpqOrderId = (props.params?.id ?? urlParams?.id) as string

  const [order, setOrder] = React.useState<OrderResult | null>(null)
  const [specAttributes, setSpecAttributes] = React.useState<Record<string, SpecAttribute[]>>({})
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [activateOpen, setActivateOpen] = React.useState(false)
  const [expandedLines, setExpandedLines] = React.useState<Set<string>>(new Set())
  const [pricingDetail, setPricingDetail] = React.useState<{ lineIdx: number; chargeIdx: number } | null>(null)
  const [customerName, setCustomerName] = React.useState<string | null>(null)
  const [linkedSubscriptions, setLinkedSubscriptions] = React.useState<Array<{
    id: string
    name: string
    code: string
    status: string
  }>>([])

  // Find every subscription this order touches. NEW orders write
  // `sourceOrderId` on the freshly-created subscription, so a
  // `?sourceOrderId=…` filter is enough there. ARC orders (amend /
  // renew / cancel) mutate existing subscriptions in place — the
  // subscription's `sourceOrderId` stays pinned to the original
  // order, so we also resolve targets via the source quote.
  const fetchLinkedSubscriptions = React.useCallback(
    async (orderConfigId: string, sourceQuoteId: string | null) => {
      const byOrderId = fetch(
        `/api/cpq/inventory/subscriptions?sourceOrderId=${orderConfigId}&pageSize=10`,
      )
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => (d?.items ?? (Array.isArray(d) ? d : [])) as Array<{ id: string; name: string; code: string; status: string }>)
        .catch(() => [])

      const byTargets = sourceQuoteId
        ? fetch(`/api/cpq/quotes/${sourceQuoteId}/target-subscriptions`)
            .then((r) => (r.ok ? r.json() : null))
            .then(async (d) => {
              const targets: Array<{ subscriptionId: string }> = d?.items ?? []
              const fetched = await Promise.all(
                targets.map((target) =>
                  fetch(`/api/cpq/inventory/subscriptions?id=${target.subscriptionId}`)
                    .then((r) => (r.ok ? r.json() : null))
                    .catch(() => null),
                ),
              )
              return fetched.filter(Boolean) as Array<{ id: string; name: string; code: string; status: string }>
            })
            .catch(() => [] as Array<{ id: string; name: string; code: string; status: string }>)
        : Promise.resolve([] as Array<{ id: string; name: string; code: string; status: string }>)

      const [a, b] = await Promise.all([byOrderId, byTargets])
      // Dedupe by id — a single subscription may appear in both lists
      // (e.g. a NEW order that was later amended into the same sub).
      const seen = new Set<string>()
      const merged: Array<{ id: string; name: string; code: string; status: string }> = []
      for (const sub of [...a, ...b]) {
        if (!sub || seen.has(sub.id)) continue
        seen.add(sub.id)
        merged.push({ id: sub.id, name: sub.name, code: sub.code, status: sub.status })
      }
      setLinkedSubscriptions(merged)
    },
    [],
  )

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const result = await apiJson<OrderResult>(t, `/api/cpq/orders/${cpqOrderId}`)
        if (!cancelled) {
          setOrder(result)
          // One fetch per distinct specification (not per line), like the subscription page.
          const specIds = new Set(result.lines.map((line) => line.specId).filter((id): id is string => !!id))
          for (const specId of specIds) {
            fetch(`/api/cpq/product-specifications?id=${specId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((spec) => {
                if (!spec || cancelled || !Array.isArray(spec.attributes)) return
                setSpecAttributes((prev) => ({ ...prev, [specId]: spec.attributes }))
              })
              .catch(() => {})
          }
          // The GET resolves the name for a person and a company alike.
          setCustomerName(result.customerName ?? null)
          if (result.cpqStatus === 'active' || result.cpqStatus === 'fulfilled') {
            void fetchLinkedSubscriptions(result.id, result.sourceQuoteId)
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
  }, [cpqOrderId, fetchLinkedSubscriptions, t])

  // Activation goes through a dialog: installation date and, for a new sale,
  // activating the subscription in the same step (spec 2026-12-10 UC-C1).
  const onActivated = React.useCallback((result: OrderResult) => {
    setError(null)
    setOrder(result)
    void fetchLinkedSubscriptions(result.id, result.sourceQuoteId)
  }, [fetchLinkedSubscriptions])

  // Lets an injected header button refresh the order after it changed it
  // (an app's own activation, for example). Refreshes what the page loads
  // next to the order too: the customer name and the linked subscriptions,
  // which only exist once the order is active.
  const reloadOrder = React.useCallback(async () => {
    try {
      const result = await apiJson<OrderResult>(t, `/api/cpq/orders/${cpqOrderId}`)
      setOrder(result)
      setCustomerName(result.customerName ?? null)
      if (result.cpqStatus === 'active' || result.cpqStatus === 'fulfilled') {
        await fetchLinkedSubscriptions(result.id, result.sourceQuoteId)
      } else {
        setLinkedSubscriptions([])
      }
    } catch (err) {
      setError((err as Error).message)
    }
  }, [cpqOrderId, fetchLinkedSubscriptions, t])

  const cancelOrder = async () => {
    if (!order) return
    try {
      setError(null)
      const result = await apiJson<OrderResult>(t, `/api/cpq/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetStatus: 'cancelled' }),
      })
      setOrder(result)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const toggleLine = (id: string) => {
    setExpandedLines((prev) => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }

  // ─── Render: loading / error ─────────────────────────────────

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-12 justify-center text-sm text-muted-foreground">
        <Spinner /> {t('cpq.orders.detail.loading', 'Loading…')}
      </div>
    )
  }

  if (!order) {
    return (
      <div className="space-y-4">
        <button onClick={() => router.push('/backend/cpq/orders')} className="text-sm text-muted-foreground hover:text-foreground">{t('cpq.orders.detail.backToOrders', '← Back to Orders')}</button>
        {error && <ErrorBanner message={error} />}
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">{t('cpq.orders.detail.notFound', 'Order not found.')}</div>
      </div>
    )
  }

  // ─── Render: detail ──────────────────────────────────────────

  const canActivate = order.cpqStatus === 'draft' || order.cpqStatus === 'pending_activation'
  const canCancel = order.cpqStatus === 'draft' || order.cpqStatus === 'pending_activation' || order.cpqStatus === 'active'
  const currency = order.currencyCode

  const togglePricingDetail = (lineIdx: number, chargeIdx: number) => {
    setPricingDetail((prev) =>
      prev?.lineIdx === lineIdx && prev?.chargeIdx === chargeIdx ? null : { lineIdx, chargeIdx },
    )
  }

  return (
    <div className="space-y-6">
      {/* Header — standard FormHeader detail mode, mirrors the CPQ quote
          layout so order ↔ quote stays consistent. Title is just the order
          number; status / ARC / converted tags sit underneath; primary
          actions (Activate, then Cancel) live on the right next to the
          View Sales Order / Source Quote utility links. */}
      <FormHeader
        mode="detail"
        backHref="/backend/cpq/orders"
        backLabel={t('cpq.orders.detail.backLabel', 'Back to CPQ Orders')}
        entityTypeLabel={t('cpq.orders.detail.entityType', 'CPQ Order')}
        title={order.orderNumber || order.orderId.slice(0, 8)}
        statusBadge={
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Tag variant={orderCpqStatusMap[order.cpqStatus as OrderCpqStatus] ?? 'neutral'} dot>
              {orderStatusLabel(t, order.cpqStatus)}
            </Tag>
            {order.quoteType && order.quoteType !== 'new' && (
              <Tag variant={ARC_BADGE_VARIANTS[order.quoteType] ?? 'neutral'} className="uppercase">
                {quoteTypeLabel(t, order.quoteType)}
              </Tag>
            )}
          </div>
        }
        actionsContent={
          <DetailHeaderActions
            spotId={CPQ_ORDER_HEADER_ACTIONS.spotId}
            context={{ recordId: cpqOrderId, record: order, reload: reloadOrder }}
            actions={[
              {
                id: CPQ_ORDER_HEADER_ACTIONS.actionIds.viewSalesOrder,
                priority: CPQ_ORDER_HEADER_ACTIONS.priorities.viewSalesOrder,
                node: (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => router.push(`/backend/sales/orders/${order.orderId}`)}
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    {t('cpq.orders.detail.viewSalesOrder', 'View Sales Order')}
                  </Button>
                ),
              },
              {
                id: CPQ_ORDER_HEADER_ACTIONS.actionIds.sourceQuote,
                priority: CPQ_ORDER_HEADER_ACTIONS.priorities.sourceQuote,
                node: order.sourceQuoteId && !order.sourceQuoteInternal ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => router.push(`/backend/cpq/quotes/${order.sourceQuoteId}`)}
                  >
                    {t('cpq.orders.detail.sourceQuote', 'Source Quote')}
                  </Button>
                ) : null,
              },
              {
                id: CPQ_ORDER_HEADER_ACTIONS.actionIds.activate,
                priority: CPQ_ORDER_HEADER_ACTIONS.priorities.activate,
                node: canActivate ? (
                  <Button type="button" onClick={() => setActivateOpen(true)} disabled={activateOpen}>
                    <Play className="h-4 w-4" />
                    {t('cpq.orders.detail.activate', 'Activate')}
                  </Button>
                ) : null,
              },
              {
                id: CPQ_ORDER_HEADER_ACTIONS.actionIds.cancel,
                priority: CPQ_ORDER_HEADER_ACTIONS.priorities.cancel,
                node: canCancel ? (
                  <Button type="button" variant="destructive-outline" onClick={cancelOrder}>
                    <X className="h-4 w-4" />
                    {t('cpq.common.cancel', 'Cancel')}
                  </Button>
                ) : null,
              },
            ]}
          />
        }
      />

      {/* Status path — visual progress only. Orders advance via the
          dedicated Activate / Cancel buttons because activation has
          backend side effects (subscription / asset creation). */}
      <div className="flex items-center gap-3 flex-wrap">
        <StatusPath
          // Order path is read-only — activation has backend side effects
          // (subscription / asset creation) so transitions go through the
          // dedicated Activate / Cancel buttons.
          current={order.cpqStatus}
          path={[...ORDER_PATH_STATUSES]}
          terminals={[...ORDER_TERMINAL_STATUSES]}
          statusMap={orderCpqStatusMap}
          labels={orderStatusLabels}
          ariaLabel={t('cpq.orders.detail.statusPath', 'Order status path')}
        />
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      {activateOpen && (
        <ActivateOrderDialog<OrderResult>
          target={{
            orderId: order.id,
            quoteType: order.quoteType ?? 'new',
            createdAt: order.createdAt,
            arcEffectiveDate: order.arcEffectiveDate ?? null,
            // UC-C2: lines whose specification has fulfillment-time attributes (assetizable only).
            deviceLines: order.lines
              .map((line) => ({
                lineId: line.lineId,
                name: line.offeringName,
                attributes: activeFulfillmentAttributes(line.specId ? specAttributes[line.specId] ?? [] : []),
              }))
              .filter((line) => line.attributes.length > 0),
          }}
          onClose={() => setActivateOpen(false)}
          onActivated={onActivated}
        />
      )}

      {/* Linked subscriptions — one card per subscription this order
          touches. NEW orders write one fresh subscription; ARC orders
          (amend / renew / cancel) reach one or more existing
          subscriptions through the source quote's target list. */}
      {linkedSubscriptions.length > 0 && (
        <div className="space-y-2">
          {linkedSubscriptions.map((sub) => (
            <div
              key={sub.id}
              className="rounded-lg border bg-card p-4 flex items-center gap-4"
            >
              <div className="flex-1 min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    {t('cpq.orders.detail.linkedSubscription', 'Linked Subscription')}
                  </span>
                  <Tag
                    variant={sub.status === 'active' ? 'success' : 'info'}
                    dot
                    className="text-[10px] px-1.5"
                  >
                    {inventoryStatusLabel(t, sub.status)}
                  </Tag>
                </div>
                <div className="text-sm font-medium">
                  {sub.name}
                  {/* A subscription named by its code (CPQ settings) shows the code once. */}
                  {sub.code && sub.code !== sub.name ? (
                    <> <span className="text-muted-foreground font-mono text-xs">({sub.code})</span></>
                  ) : null}
                </div>
                {order.activatedAt && (
                  <div className="text-xs text-muted-foreground">
                    {t('cpq.orders.detail.activatedOn', 'Activated on {date}', { date: formatDisplayDateTime(order.activatedAt, locale) ?? order.activatedAt })}
                  </div>
                )}
              </div>
              <Button
                type="button"
                variant="outline"
                onClick={() => router.push(`/backend/cpq/inventory/subscriptions/${sub.id}`)}
              >
                <ArrowRight className="h-3.5 w-3.5" />
                {t('cpq.orders.actions.open', 'Open')}
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Meta cards — secondary reference info, matches the quote layout. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        <MetaCard label={t('cpq.orders.detail.meta.customer', 'Customer')}>
          <CustomerLink
            className="font-medium"
            customerId={order.customerId}
            customerKind={order.customerKind}
            name={customerName}
          />
        </MetaCard>
        <MetaCard label={t('cpq.orders.detail.meta.created', 'Created')}>
          <span className="font-medium">{formatDisplayDate(order.createdAt, locale) ?? order.createdAt}</span>
        </MetaCard>
        <MetaCard label={t('cpq.orders.detail.meta.currency', 'Currency')}>
          <span className="font-medium">{currency}</span>
        </MetaCard>
      </div>

      <PricingSummaryCard
        summary={order.pricingSummary}
        currency={currency}
        arcDelta={order.quoteType === 'amend' || order.quoteType === 'renew'
          ? arcRecurringDelta(order.lines.map((l) => ({ ...l, action: l.action as 'add' | 'modify' | 'cancel' })))
          : null}
      />

      {/* Order Lines — plus any tabs other modules inject into
          `cpq.order.detail:tabs` (e.g. a billing connector). Without an
          injected tab the line tree renders alone, exactly as before. */}
      <InjectedDetailTabs<CpqOrderDetailInjectionContext, OrderResult>
        spotId={CPQ_ORDER_DETAIL_TABS_SPOT}
        ariaLabel={t('cpq.orders.detail.tabs', 'Order sections')}
        context={{
          orderId: order.id,
          salesOrderId: order.orderId,
          cpqStatus: order.cpqStatus,
          customerId: order.customerId,
          currencyCode: order.currencyCode,
          quoteType: order.quoteType,
        }}
        data={order}
        baseTabs={[
          {
            id: 'lines',
            label: t('cpq.orders.detail.tabs.lines', 'Line items'),
            render: () => (
              <>
                <SpecAttributesContext.Provider value={specAttributes}>
                <OrderLineTree
                  lines={order.lines}
                  quoteType={order.quoteType}
                  currency={currency}
                  expandedLines={expandedLines}
                  pricingDetail={pricingDetail}
                  onToggleLine={toggleLine}
                  onTogglePricingDetail={togglePricingDetail}
                />
                </SpecAttributesContext.Provider>
                <OrderPriceAdjustmentsPanel orderId={order.id} adjustments={order.priceAdjustments ?? []} lines={order.lines} />
              </>
            ),
          },
        ]}
      />
    </div>
  )
}

function MetaCard({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border bg-card p-4">
      <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 text-sm">{children}</div>
    </div>
  )
}

// ─── Sub-components ──────────────────────────────────────────────

function OrderLineTree({
  lines,
  quoteType,
  currency,
  expandedLines,
  pricingDetail,
  onToggleLine,
  onTogglePricingDetail,
}: {
  lines: OrderLineResult[]
  quoteType: string
  currency: string
  expandedLines: Set<string>
  pricingDetail: { lineIdx: number; chargeIdx: number } | null
  onToggleLine: (id: string) => void
  onTogglePricingDetail: (lineIdx: number, chargeIdx: number) => void
}) {
  const t = useT()
  const rootLines = lines.filter((l) => !l.parentLineId)
  const childrenByParent = new Map<string, OrderLineResult[]>()
  for (const line of lines) {
    if (line.parentLineId) {
      const arr = childrenByParent.get(line.parentLineId) ?? []
      arr.push(line)
      childrenByParent.set(line.parentLineId, arr)
    }
  }

  // Stable index per visible line so the pricing-detail toggle can be
  // keyed by (lineIdx, chargeIdx) the same way the quote page does.
  const indexOf = new Map<string, number>()
  lines.forEach((l, i) => indexOf.set(l.lineId, i))

  return (
    <div>
      <h3 className="text-sm font-medium mb-2 px-1">{t('cpq.orders.detail.lineItems', 'Line Items ({count})', { count: lines.length })}</h3>
      {lines.length === 0 ? (
        <div className="rounded-lg border bg-card py-8 text-center text-sm text-muted-foreground">
          {t('cpq.orders.detail.noLineItems', 'No line items.')}
        </div>
      ) : (
        <div className="rounded-lg border bg-card divide-y">
          {rootLines.map((line) => {
            const isBundle = line.offeringType === 'bundle'
            const children = childrenByParent.get(line.lineId) ?? []
            const isExpanded = expandedLines.has(line.lineId)
            const lineIdx = indexOf.get(line.lineId) ?? 0
            return (
              <div key={line.lineId}>
                <OrderLineRow
                  line={line}
                  lineIdx={lineIdx}
                  quoteType={quoteType}
                  currency={currency}
                  isExpanded={isExpanded}
                  isBundle={isBundle}
                  childCount={children.length}
                  indent={0}
                  pricingDetail={pricingDetail}
                  onToggle={() => onToggleLine(line.lineId)}
                  onTogglePricingDetail={onTogglePricingDetail}
                />
                {isBundle && isExpanded && children.length > 0 && (
                  <div className="border-t border-dashed border-brand-violet/30 bg-brand-violet/5">
                    <div className="px-6 py-1.5">
                      <span className="text-[10px] font-medium text-brand-violet uppercase tracking-wider">{t('cpq.lines.bundleComponents', 'Bundle Components ({count})', { count: children.length })}</span>
                    </div>
                    {children.map((child) => {
                      const childIdx = indexOf.get(child.lineId) ?? 0
                      return (
                        <OrderLineRow
                          key={child.lineId}
                          line={child}
                          lineIdx={childIdx}
                          quoteType={quoteType}
                          currency={currency}
                          isExpanded={expandedLines.has(child.lineId)}
                          isBundle={false}
                          childCount={0}
                          indent={1}
                          pricingDetail={pricingDetail}
                          onToggle={() => onToggleLine(child.lineId)}
                          onTogglePricingDetail={onTogglePricingDetail}
                        />
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function OrderLineRow({ line, lineIdx, quoteType, currency, isExpanded, isBundle, childCount, indent, pricingDetail, onToggle, onTogglePricingDetail }: {
  line: OrderLineResult; lineIdx: number; quoteType: string; currency: string; isExpanded: boolean; isBundle: boolean; childCount: number; indent: number
  pricingDetail: { lineIdx: number; chargeIdx: number } | null
  onToggle: () => void
  onTogglePricingDetail: (lineIdx: number, chargeIdx: number) => void
}) {
  const t = useT()
  const locale = useLocale()
  const specAttributes = React.useContext(SpecAttributesContext)
  const paddingLeft = indent > 0 ? `${indent * 2 + 1}rem` : undefined
  // Same presentation as the quote page: an existing item removed on an
  // Amend / Renew quote reads as "remove", struck through.
  const isRemoved = isArcCancelledLine(line, quoteType)

  return (
    <div>
      <div
        className={`flex items-center gap-3 px-4 py-3 hover:bg-muted/30 transition-colors cursor-pointer ${isRemoved ? 'bg-muted/20' : ''}`}
        style={paddingLeft ? { paddingLeft } : undefined}
        onClick={onToggle}
        data-testid="cpq-order-line"
        data-removed={isRemoved ? 'true' : undefined}
      >
        <button className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground">
          <svg className={`h-4 w-4 transition-transform ${isExpanded ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" strokeWidth="2" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
          </svg>
        </button>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            {indent > 0 && <span className="text-muted-foreground text-xs">└</span>}
            {isBundle && (
              <Tag variant="brand" className="px-1.5 text-xs">{t('cpq.lines.bundle', 'bundle')}</Tag>
            )}
            <span className={`font-medium text-sm ${isRemoved ? 'text-muted-foreground line-through' : ''}`}>{line.offeringName}</span>
            {line.quantity > 1 && <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium">×{line.quantity}</span>}
            <LineActionBadge
              action={line.action}
              label={isRemoved ? t('cpq.quotes.arc.lineRemoved', 'remove') : undefined}
              title={isRemoved ? t('cpq.quotes.arc.lineRemovedHint', 'This item is cancelled on the subscription when the order is activated') : undefined}
            />
            {isBundle && (
              <span className="text-xs text-muted-foreground">
                {childCount !== 1
                  ? t('cpq.lines.componentCount.other', '{count} components', { count: childCount })
                  : t('cpq.lines.componentCount.one', '{count} component', { count: childCount })}
              </span>
            )}
          </div>
        </div>

        <div className="shrink-0 text-right text-xs space-y-0.5">
          {isRemoved && line.arcSource && line.arcSource.mrcAmount > 0 && (
            <div>
              <span className="text-muted-foreground">{t('cpq.lines.mrc', 'MRC')} </span>
              <span className="font-mono text-muted-foreground line-through">{fmt(line.arcSource.mrcAmount, currency)}</span>
            </div>
          )}
          {line.nrcTotal > 0 && <div><span className="text-muted-foreground">{t('cpq.lines.nrc', 'NRC')} </span><span className="font-mono font-medium">{fmt(line.nrcTotal, currency)}</span></div>}
          {line.mrcTotal > 0 && <div><span className="text-muted-foreground">{t('cpq.lines.mrc', 'MRC')} </span><span className="font-mono font-medium">{fmt(line.mrcTotal, currency)}</span></div>}
        </div>
      </div>

      {isExpanded && (() => {
        const visibleConfigEntries = configurationEntries(t, line.configuration, line.specId ? specAttributes[line.specId] : undefined)
        const hasConfig = visibleConfigEntries.length > 0
        const hasCharges = line.charges.length > 0
        const hasTerm = !!(line.startDate || line.termMonths || line.endDate)
        const hasArcDiff = !!line.arcSource
        const mirroredFromItemId = (line.configuration?._arcMirroredFromItemId as string | undefined) ?? null
        const isEmpty = !hasConfig && !hasCharges && !hasTerm && !hasArcDiff

        return (
          <div
            className="border-t bg-muted/10 px-12 py-3 space-y-3"
            style={paddingLeft ? { paddingLeft: `calc(${paddingLeft} + 2rem)` } : undefined}
          >
            {isEmpty ? (
              <div className="text-xs text-muted-foreground space-y-1">
                <div>
                  {t('cpq.orders.detail.noBreakdown', 'No detailed breakdown for this line.')}
                  {mirroredFromItemId && ' '}
                  {mirroredFromItemId && t('cpq.orders.detail.mirroredItem', 'Mirrored from existing subscription item.')}
                </div>
                {(line.nrcTotal > 0 || line.mrcTotal > 0) && (
                  <div className="flex gap-4">
                    {line.nrcTotal > 0 && (
                      <span>{t('cpq.lines.nrc', 'NRC')} <span className="font-mono font-medium text-foreground">{fmt(line.nrcTotal, currency)}</span></span>
                    )}
                    {line.mrcTotal > 0 && (
                      <span>{t('cpq.lines.mrc', 'MRC')} <span className="font-mono font-medium text-foreground">{fmt(line.mrcTotal, currency)}</span></span>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <>
                {hasConfig && (
                  <div>
                    <p className="text-xs font-medium text-muted-foreground mb-1">{t('cpq.lines.configuration', 'Configuration')}</p>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1">
                      {visibleConfigEntries.map((entry) => (
                        <div key={entry.key} className="text-xs">
                          <span className="text-muted-foreground">{entry.label}: </span>
                          <span className="font-medium">{entry.value}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {hasCharges && (
                  <ChargeBreakdownTable
                    charges={line.charges.map(toChargeRow)}
                    currency={currency}
                    termMonths={line.termMonths}
                    openDetailIndex={pricingDetail?.lineIdx === lineIdx ? pricingDetail.chargeIdx : null}
                    onToggleDetail={(chargeIdx) => onTogglePricingDetail(lineIdx, chargeIdx)}
                  />
                )}

                {hasTerm && (
                  <div className="flex gap-4 text-xs text-muted-foreground">
                    {line.startDate && <span>{t('cpq.lines.term.start', 'Start: {date}', { date: formatDisplayDate(line.startDate.slice(0, 10), locale) ?? line.startDate })}</span>}
                    {line.termMonths && <span>{t('cpq.lines.term.months', 'Term: {months}mo', { months: line.termMonths })}</span>}
                    {line.endDate && <span>{t('cpq.lines.term.end', 'End: {date}', { date: formatDisplayDate(line.endDate.slice(0, 10), locale) ?? line.endDate })}</span>}
                  </div>
                )}

                {/* XD-250 ARC: before/after preview below the charges, as on the quote. */}
                {hasArcDiff && <ArcLineDiff line={line} currency={currency} />}
              </>
            )}
          </div>
        )
      })()}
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

function ErrorBanner({ message, onDismiss }: { message: string; onDismiss?: () => void }) {
  const t = useT()
  return (
    <Alert variant="destructive" className="flex items-start gap-2">
      <span className="flex-1">{message}</span>
      {onDismiss && (
        <button
          onClick={onDismiss}
          className="text-destructive/70 hover:text-destructive text-sm font-bold"
          aria-label={t('cpq.common.dismiss', 'Dismiss')}
        >
          ×
        </button>
      )}
    </Alert>
  )
}
