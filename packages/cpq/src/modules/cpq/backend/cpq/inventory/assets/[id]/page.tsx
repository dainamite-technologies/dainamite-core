"use client"
import * as React from 'react'
import { useRouter, useParams } from 'next/navigation'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate, formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { CustomerLink } from '../../../../../components/CustomerLink'
import { DetailHeaderActions } from '../../../../../components/DetailHeaderActions'
import { CPQ_ASSET_HEADER_ACTIONS } from '../../../../../lib/detailHeaderActions'
import {
  assetStatusMap,
  type AssetStatus,
} from '../../../../../components/statusMaps'
import { StatusPath } from '../../../../../components/StatusPath'
import { buildInventoryStatusLabels, inventoryStatusLabel } from '../../shared'
import { assetTypeLabel, chargeTypeLabel, configurationEntries, type ConfigurationAttribute } from '../../../../../lib/viewText'
import { activeFulfillmentAttributes, type FulfillmentAttributeView } from '../../../../../lib/fulfillmentAttributes'
import { formatDesignTimeValue } from '../../../../../lib/designTimeAttributes'
import { AssetDeviceDetailsDialog } from './_components/AssetDeviceDetailsDialog'

/** A specification attribute as the spec route returns it (fulfillment fields included, UC-C2). */
type SpecAttribute = ConfigurationAttribute & FulfillmentAttributeView

type AssetDetail = {
  id: string
  customerId: string
  /** Customer display name (person or company), resolved by the GET; null when it cannot be read. */
  customerName?: string | null
  customerKind?: 'person' | 'company' | null
  subscriptionId: string | null
  subscriptionItemId: string | null
  productId: string | null
  offeringId: string | null
  specId: string | null
  code: string
  name: string
  description: string | null
  status: string
  assetType: string
  currencyCode: string
  purchasePrice: number
  quantity: number
  purchaseDate: string | null
  deliveryDate: string | null
  configuration: Record<string, unknown>
  charges: Array<Record<string, unknown>> | null
  sourceQuoteId: string | null
  /** The source quote is internal (order entry, spec 2026-12-15 C1): no Source Quote field. */
  sourceQuoteInternal?: boolean
  sourceOrderId: string | null
  sourceQuoteLineId: string | null
  metadata: Record<string, unknown> | null
  createdAt: string
  updatedAt: string
}

const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  pending: ['delivered', 'active', 'cancelled'],
  delivered: ['active', 'returned'],
  active: ['returned'],
  returned: [],
  cancelled: [],
}

const ASSET_STATUSES = ['pending', 'delivered', 'active', 'returned', 'cancelled'] as const

function fmt(amount: number | string, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(Number(amount))
}

export default function AssetDetailPage(props: { params?: { id?: string } }) {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const urlParams = useParams()
  const assetId = (props.params?.id ?? urlParams?.id) as string

  const [asset, setAsset] = React.useState<AssetDetail | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [customerName, setCustomerName] = React.useState<string | null>(null)
  const [customerKind, setCustomerKind] = React.useState<'person' | 'company' | null>(null)
  const [subscriptionName, setSubscriptionName] = React.useState<string | null>(null)
  // Resolved names for the other ID references on the page.
  const [productName, setProductName] = React.useState<string | null>(null)
  const [offeringName, setOfferingName] = React.useState<string | null>(null)
  const [specName, setSpecName] = React.useState<string | null>(null)
  // The specification's attributes name the configuration keys and options.
  const [specAttributes, setSpecAttributes] = React.useState<SpecAttribute[]>([])
  const [deviceDetailsOpen, setDeviceDetailsOpen] = React.useState(false)
  const [sourceQuoteNumber, setSourceQuoteNumber] = React.useState<string | null>(null)
  const [sourceOrderNumber, setSourceOrderNumber] = React.useState<string | null>(null)
  const [transitioning, setTransitioning] = React.useState(false)

  const transitionStatus = async (targetStatus: string) => {
    if (!asset) return
    try {
      setTransitioning(true)
      setError(null)
      const res = await fetch('/api/cpq/inventory/assets/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: asset.id, targetStatus }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error ?? t('cpq.inventory.assets.detail.error.transitionFailed', 'Status transition failed'))
      setAsset((prev) => prev ? { ...prev, ...data } : prev)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setTransitioning(false)
    }
  }

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const res = await fetch(`/api/cpq/inventory/assets?id=${assetId}`)
        if (!res.ok) throw new Error(t('cpq.inventory.assets.detail.error.notFound', 'Asset not found'))
        const data: AssetDetail = await res.json()
        if (!cancelled) {
          setAsset(data)

          // The GET resolves the customer's name, for a person and a company alike.
          setCustomerName(data.customerName ?? null)
          setCustomerKind(data.customerKind ?? null)

          // Resolve names for the other FK references. Each lookup is fire-and-
          // forget; the UI falls back to a short UUID until the name lands.

          if (data.subscriptionId) {
            fetch(`/api/cpq/inventory/subscriptions?id=${data.subscriptionId}`)
              .then((r) => r.json())
              .then((sub) => {
                if (sub && !cancelled) setSubscriptionName(sub.name || sub.code || null)
              })
              .catch(() => {})
          }
          if (data.offeringId) {
            fetch(`/api/cpq/product-offerings?id=${data.offeringId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((o) => {
                if (!o || cancelled) return
                if (o.name) setOfferingName(o.name)
                if (o.specification?.name) setSpecName(o.specification.name)
              })
              .catch(() => {})
          }
          if (data.specId) {
            fetch(`/api/cpq/product-specifications?id=${data.specId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((s) => {
                if (!s || cancelled) return
                if (s.name) setSpecName(s.name)
                if (Array.isArray(s.attributes)) setSpecAttributes(s.attributes)
              })
              .catch(() => {})
          }
          if (data.productId) {
            // Catalog products route is paginated; `?id=…` returns one row.
            fetch(`/api/catalog/products?id=${data.productId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((res2) => {
                if (!res2 || cancelled) return
                const p = (res2.items ?? res2)[0] ?? res2
                const name = p?.title ?? p?.name ?? p?.handle ?? null
                if (name) setProductName(name)
              })
              .catch(() => {})
          }
          if (data.sourceQuoteId && !data.sourceQuoteInternal) {
            fetch(`/api/cpq/quotes/${data.sourceQuoteId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((q) => {
                if (q?.quoteNumber && !cancelled) setSourceQuoteNumber(q.quoteNumber)
              })
              .catch(() => {})
          }
          if (data.sourceOrderId) {
            fetch(`/api/cpq/orders/${data.sourceOrderId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((o) => {
                if (o?.orderNumber && !cancelled) setSourceOrderNumber(o.orderNumber)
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
  }, [assetId, t])

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-12 justify-center text-sm text-muted-foreground">
        <Spinner /> {t('cpq.inventory.assets.detail.loading', 'Loading…')}
      </div>
    )
  }

  if (!asset) {
    return (
      <div className="space-y-4">
        <button onClick={() => router.push('/backend/cpq/inventory')} className="text-sm text-muted-foreground hover:text-foreground">← {t('cpq.common.back', 'Back')}</button>
        {error && <ErrorBanner message={error} />}
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">{t('cpq.inventory.assets.detail.notFound', 'Asset not found.')}</div>
      </div>
    )
  }

  const currency = asset.currencyCode || 'USD'
  const statusTransitions = ALLOWED_TRANSITIONS[asset.status] ?? []
  const statusLabels = buildInventoryStatusLabels(t, ASSET_STATUSES)
  // UC-C2: device details captured at installation get their own section.
  const deviceAttributes = activeFulfillmentAttributes(specAttributes)
  const deviceKeys = new Set(deviceAttributes.map((attribute) => attribute.code))
  const configuration = configurationEntries(t, asset.configuration, specAttributes).filter((entry) => !deviceKeys.has(entry.key))
  const yesNo = { yes: t('cpq.common.yes', 'Yes'), no: t('cpq.common.no', 'No') }

  return (
    <div className="space-y-6">
      {/* Header — standard FormHeader detail mode, matches the rest of the
          CPQ admin (quote / order / subscription). The asset code lives
          in the Asset Details card; here we show only the human name +
          status / type tags. */}
      <FormHeader
        mode="detail"
        backHref="/backend/cpq/inventory"
        backLabel={t('cpq.inventory.detail.backToInventory', 'Back to Customer Inventory')}
        entityTypeLabel={t('cpq.inventory.assets.detail.entityType', 'Asset')}
        title={asset.name}
        statusBadge={
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Tag variant={assetStatusMap[asset.status as AssetStatus] ?? 'neutral'} dot>
              {inventoryStatusLabel(t, asset.status)}
            </Tag>
            <Tag variant="brand">{assetTypeLabel(t, asset.assetType)}</Tag>
            {transitioning && <Spinner />}
          </div>
        }
        actionsContent={
          <DetailHeaderActions
            spotId={CPQ_ASSET_HEADER_ACTIONS.spotId}
            context={{ recordId: assetId, record: asset }}
            actions={[]}
          />
        }
      />

      {/* Status path — interactive: clicking a non-current step in the
          breadcrumb invokes /api/cpq/inventory/assets/status. */}
      <div className="flex items-center gap-3 flex-wrap">
        <StatusPath
          current={asset.status}
          path={['pending', 'delivered', 'active', 'returned']}
          terminals={['cancelled']}
          statusMap={assetStatusMap}
          labels={statusLabels}
          onTransition={transitionStatus}
          allowedTransitions={statusTransitions}
          disabled={transitioning}
          ariaLabel={t('cpq.inventory.assets.detail.statusPath', 'Asset status path')}
        />
        {transitioning && <Spinner />}
      </div>

      {error && <ErrorBanner message={error} />}

      {/* Detail Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="rounded-lg border bg-card p-4 space-y-3">
          <h3 className="text-sm font-medium">{t('cpq.inventory.assets.detail.sections.details', 'Asset Details')}</h3>
          <div className="grid grid-cols-2 gap-x-4 gap-y-2">
            <Field label={t('cpq.inventory.assets.detail.fields.code', 'Code')} value={asset.code} mono />
            <Field label={t('cpq.inventory.assets.detail.fields.status', 'Status')} value={inventoryStatusLabel(t, asset.status)} />
            <Field label={t('cpq.inventory.assets.detail.fields.assetType', 'Asset Type')} value={assetTypeLabel(t, asset.assetType)} />
            <Field label={t('cpq.inventory.assets.detail.fields.currency', 'Currency')} value={currency} />
            <Field label={t('cpq.inventory.assets.detail.fields.quantity', 'Quantity')} value={String(asset.quantity)} />
            {asset.purchaseDate && <Field label={t('cpq.inventory.assets.detail.fields.purchaseDate', 'Purchase Date')} value={formatDisplayDate(asset.purchaseDate.slice(0, 10), locale) ?? asset.purchaseDate} />}
            {asset.deliveryDate && <Field label={t('cpq.inventory.assets.detail.fields.deliveryDate', 'Delivery Date')} value={formatDisplayDate(asset.deliveryDate.slice(0, 10), locale) ?? asset.deliveryDate} />}
          </div>
          {asset.description && (
            <div className="pt-1">
              <p className="text-xs text-muted-foreground">{t('cpq.inventory.assets.detail.fields.description', 'Description')}</p>
              <p className="text-sm">{asset.description}</p>
            </div>
          )}
        </div>

        <div className="rounded-lg border bg-card p-4 space-y-3">
          <h3 className="text-sm font-medium">{t('cpq.inventory.assets.detail.sections.pricing', 'Pricing & References')}</h3>
          <div>
            <p className="text-xs text-muted-foreground">{t('cpq.inventory.assets.detail.fields.purchasePrice', 'Purchase Price')}</p>
            <p className="text-lg font-semibold font-mono">{fmt(asset.purchasePrice, currency)}</p>
          </div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-2 pt-1">
            <Field label={t('cpq.inventory.assets.detail.fields.customer', 'Customer')} value={<CustomerLink customerId={asset.customerId} customerKind={customerKind} name={customerName} />} />
            <Field label={t('cpq.inventory.assets.detail.fields.created', 'Created')} value={formatDisplayDateTime(asset.createdAt, locale) ?? asset.createdAt} />
            {asset.subscriptionId && (
              <RefField
                label={t('cpq.inventory.assets.detail.fields.linkedSubscription', 'Linked Subscription')}
                name={subscriptionName ?? undefined}
                fallback={asset.subscriptionId}
                onClick={() => router.push(`/backend/cpq/inventory/subscriptions/${asset.subscriptionId}`)}
              />
            )}
            {asset.offeringId && (
              <RefField
                label={t('cpq.inventory.assets.detail.fields.offering', 'Offering')}
                name={offeringName ?? undefined}
                fallback={asset.offeringId}
                onClick={() => router.push(`/backend/cpq/offerings/${asset.offeringId}`)}
              />
            )}
            {asset.specId && (
              <RefField
                label={t('cpq.inventory.assets.detail.fields.specification', 'Specification')}
                name={specName ?? undefined}
                fallback={asset.specId}
                onClick={() => router.push(`/backend/cpq/specifications/${asset.specId}`)}
              />
            )}
            {asset.productId && (
              <RefField
                label={t('cpq.inventory.assets.detail.fields.product', 'Product')}
                name={productName ?? undefined}
                fallback={asset.productId}
                onClick={() => router.push(`/backend/catalog/products/${asset.productId}`)}
              />
            )}
            {asset.sourceQuoteId && !asset.sourceQuoteInternal && (
              <RefField
                label={t('cpq.inventory.assets.detail.fields.sourceQuote', 'Source Quote')}
                name={sourceQuoteNumber ?? undefined}
                fallback={asset.sourceQuoteId}
                onClick={() => router.push(`/backend/cpq/quotes/${asset.sourceQuoteId}`)}
              />
            )}
            {asset.sourceOrderId && (
              <RefField
                label={t('cpq.inventory.assets.detail.fields.sourceOrder', 'Source Order')}
                name={sourceOrderNumber ?? undefined}
                fallback={asset.sourceOrderId}
                onClick={() => router.push(`/backend/cpq/orders/${asset.sourceOrderId}`)}
              />
            )}
          </div>
        </div>
      </div>

      {/* Device details (spec 2026-12-10 UC-C2): fulfillment-time values, editable after installation. */}
      {deviceAttributes.length > 0 && (
        <div className="rounded-lg border bg-card p-4" data-testid="cpq-asset-device-details">
          <div className="flex items-center justify-between gap-2 mb-2">
            <h3 className="text-sm font-medium">{t('cpq.inventory.assets.deviceDetails.title', 'Device details')}</h3>
            <Button type="button" variant="outline" size="sm" onClick={() => setDeviceDetailsOpen(true)} data-testid="cpq-asset-device-details-edit">
              {t('cpq.common.edit', 'Edit')}
            </Button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1">
            {deviceAttributes.map((attribute) => {
              const text = formatDesignTimeValue(
                { attributeType: attribute.attributeType ?? 'text', defaultValue: null },
                asset.configuration?.[attribute.code],
                [...(attribute.options ?? [])],
                yesNo,
              )
              return (
                <div key={attribute.code} className="text-xs">
                  <span className="text-muted-foreground">{attribute.name}: </span>
                  <span className="font-medium">{text || '-'}</span>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {deviceDetailsOpen && (
        <AssetDeviceDetailsDialog<AssetDetail>
          assetId={asset.id}
          attributes={deviceAttributes}
          configuration={asset.configuration ?? {}}
          onClose={() => setDeviceDetailsOpen(false)}
          onSaved={(saved) => setAsset((prev) => (prev ? { ...prev, ...saved } : saved))}
        />
      )}

      {/* Configuration */}
      {configuration.length > 0 && (
        <div className="rounded-lg border bg-card p-4">
          <h3 className="text-sm font-medium mb-2">{t('cpq.inventory.assets.detail.sections.configuration', 'Configuration')}</h3>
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

      {/* Charges */}
      {asset.charges && asset.charges.length > 0 && (
        <div className="rounded-lg border bg-card p-4">
          <h3 className="text-sm font-medium mb-2">{t('cpq.inventory.assets.detail.sections.charges', 'Charges')}</h3>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50 text-muted-foreground">
                <th className="text-left px-3 py-2 font-medium">{t('cpq.inventory.assets.detail.charges.charge', 'Charge')}</th>
                <th className="text-left px-3 py-2 font-medium">{t('cpq.inventory.assets.detail.charges.type', 'Type')}</th>
                <th className="text-right px-3 py-2 font-medium">{t('cpq.inventory.assets.detail.charges.unitPrice', 'Unit Price')}</th>
                <th className="text-right px-3 py-2 font-medium">{t('cpq.inventory.assets.detail.charges.qty', 'Qty')}</th>
                <th className="text-right px-3 py-2 font-medium">{t('cpq.inventory.assets.detail.charges.total', 'Total')}</th>
              </tr>
            </thead>
            <tbody>
              {asset.charges.map((c, i) => (
                <tr key={i} className="border-b">
                  <td className="px-3 py-2">{(c as any).chargeName ?? '—'}</td>
                  <td className="px-3 py-2">{chargeTypeLabel(t, typeof c.chargeType === 'string' ? c.chargeType : null)}</td>
                  <td className="px-3 py-2 text-right font-mono">{(c as any).unitPrice != null ? fmt((c as any).unitPrice, currency) : '—'}</td>
                  <td className="px-3 py-2 text-right font-mono">{(c as any).quantity ?? '—'}</td>
                  <td className="px-3 py-2 text-right font-mono">{(c as any).totalPrice != null ? fmt((c as any).totalPrice, currency) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Metadata */}
      {asset.metadata && Object.keys(asset.metadata).length > 0 && (
        <div className="rounded-lg border bg-card p-4">
          <h3 className="text-sm font-medium mb-2">{t('cpq.inventory.assets.detail.sections.metadata', 'Metadata')}</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1">
            {Object.entries(asset.metadata).map(([key, value]) => (
              <div key={key} className="text-xs">
                <span className="text-muted-foreground">{key}: </span>
                <span className="font-medium">{String(value)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function Field({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <div className={`text-sm ${mono ? 'font-mono' : ''}`}>{value}</div>
    </div>
  )
}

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
