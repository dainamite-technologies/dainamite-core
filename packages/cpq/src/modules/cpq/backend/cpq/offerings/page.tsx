"use client"
import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { type BulkAction } from '@open-mercato/ui/backend/DataTable'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { CpqListView, useCpqListData } from '../../../components/CpqListView'
import { NumberInput } from '../../../components/NumberInput'
import { catalogChargePeriodSuffix } from '../../../lib/chargeBillingPeriodLabel'
import {
  chargeTypeMap,
  lifecycleStatusMap,
  type ChargeType,
  type LifecycleStatus,
} from '../../../components/statusMaps'
import { offeringLifecycleLabel } from '../../../lib/viewText'

type Charge = {
  id: string
  code: string
  name: string
  description: string | null
  chargeType: string
  pricingMethod: string
  fixedPrice: string | null
  currencyCode: string | null
  billingPeriodUnit?: string | null
  billingPeriodInterval?: number | null
  isActive: boolean
}

type Offering = {
  id: string
  specId: string
  code: string
  name: string
  description: string | null
  offeringType: string
  designTimeValues: Record<string, unknown>
  lifecycleStatus: string
  isSellable?: boolean
  isActive: boolean
  createdAt: string
  charges?: Charge[]
}

const PAGE_SIZE = 50

function ChargePopover({ charge }: { charge: Charge }) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const variant = chargeTypeMap[charge.chargeType as ChargeType] ?? 'neutral'
  return (
    <span
      className="relative inline-flex"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <Tag variant={variant} className="cursor-default px-2 text-[10px]">
        {charge.chargeType.toUpperCase()}
      </Tag>
      {open && (
        <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 z-50 w-56 rounded-lg border bg-popover p-3 shadow-md text-popover-foreground text-xs space-y-1.5">
          <div className="font-medium text-sm">{charge.name}</div>
          <div className="text-muted-foreground font-mono">{charge.code}</div>
          {charge.description && <div className="text-muted-foreground">{charge.description}</div>}
          <div className="flex items-center justify-between pt-1 border-t">
            <span>{t('cpq.offerings.list.chargePopover.pricing', 'Pricing: {method}', { method: charge.pricingMethod })}</span>
            {charge.fixedPrice != null && (
              <span className="font-medium">
                {charge.currencyCode ?? 'USD'} {charge.fixedPrice} {catalogChargePeriodSuffix(t, charge)}
              </span>
            )}
          </div>
          {!charge.isActive && <Tag variant="warning" dot>{t('cpq.common.inactive', 'Inactive')}</Tag>}
          <div className="absolute left-1/2 -translate-x-1/2 top-full w-2 h-2 bg-popover border-b border-r rotate-45 -mt-1" />
        </div>
      )}
    </span>
  )
}

function buildFilterParams(values: FilterValues, params: URLSearchParams) {
  if (typeof values.lifecycleStatus === 'string' && values.lifecycleStatus) {
    params.set('lifecycleStatus', values.lifecycleStatus)
  }
  if (typeof values.offeringType === 'string' && values.offeringType) {
    params.set('offeringType', values.offeringType)
  }
  if (values.isActive === true) params.set('isActive', 'true')
  if (values.isActive === false) params.set('isActive', 'false')
  if (values.isSellable === true) params.set('isSellable', 'true')
  if (values.isSellable === false) params.set('isSellable', 'false')
}

export default function OfferingsListPage() {
  const t = useT()
  const router = useRouter()

  const data = useCpqListData<Offering>({
    endpoint: '/api/cpq/product-offerings',
    pageSize: PAGE_SIZE,
    buildFilterParams,
    loadErrorMessage: t('cpq.offerings.list.error.load', 'Failed to load offerings'),
  })

  // Bulk charge creation is restricted to `flat` pricing — per_unit/tiered
  // need a pricing table + a numeric quantity attribute that lives on the
  // offering's spec, which differs between selected offerings. We push
  // users to the per-offering detail page for those methods.
  const [bulkChargeOpen, setBulkChargeOpen] = React.useState(false)
  const [bulkChargeTargets, setBulkChargeTargets] = React.useState<Offering[]>([])
  const [chargeForm, setChargeForm] = React.useState({
    code: '',
    name: '',
    description: '',
    chargeType: 'mrc',
  })
  const [chargePrices, setChargePrices] = React.useState<Record<string, string>>({})
  const [chargeCurrency, setChargeCurrency] = React.useState('USD')
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const lifecycleOptions = React.useMemo(
    () => [
      { value: 'draft', label: t('cpq.offerings.lifecycle.draft', 'Draft') },
      { value: 'active', label: t('cpq.offerings.lifecycle.active', 'Active') },
      { value: 'deprecated', label: t('cpq.offerings.lifecycle.deprecated', 'Deprecated') },
    ],
    [t],
  )

  const offeringTypeOptions = React.useMemo(
    () => [
      { value: 'simple', label: t('cpq.offerings.type.simple', 'Simple') },
      { value: 'bundle', label: t('cpq.offerings.type.bundle', 'Bundle') },
    ],
    [t],
  )

  const filters = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'lifecycleStatus',
        label: t('cpq.offerings.filters.lifecycleStatus', 'Lifecycle Status'),
        type: 'select',
        options: lifecycleOptions,
      },
      {
        id: 'offeringType',
        label: t('cpq.offerings.filters.offeringType', 'Type'),
        type: 'select',
        options: offeringTypeOptions,
      },
      {
        id: 'isActive',
        label: t('cpq.offerings.filters.isActive', 'Active'),
        type: 'checkbox',
      },
      {
        id: 'isSellable',
        label: t('cpq.offerings.filters.isSellable', 'Sellable on its own'),
        type: 'checkbox',
      },
    ],
    [lifecycleOptions, offeringTypeOptions, t],
  )

  const openBulkChargeForm = React.useCallback(
    (targets: Offering[]) => {
      setBulkChargeTargets(targets)
      setChargeForm({ code: '', name: '', description: '', chargeType: 'mrc' })
      setChargePrices({})
      setChargeCurrency('USD')
      setError(null)
      setBulkChargeOpen(true)
    },
    [],
  )

  const saveChargesForSelected = React.useCallback(async () => {
    const targets = bulkChargeTargets
    if (!targets.length || !chargeForm.code || !chargeForm.name) return
    setSaving(true)
    setError(null)
    try {
      for (const offering of targets) {
        const chargeCode = targets.length > 1 ? `${offering.code}--${chargeForm.code}` : chargeForm.code
        const payload: Record<string, unknown> = {
          offeringId: offering.id,
          code: chargeCode,
          name: chargeForm.name,
          description: chargeForm.description || null,
          chargeType: chargeForm.chargeType,
          pricingMethod: 'flat',
          fixedPrice: chargePrices[offering.id] || null,
          currencyCode: chargeCurrency,
          isActive: true,
          sortOrder: 0,
        }
        const res = await fetch('/api/cpq/product-charges', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        if (!res.ok) {
          const body = await res.json().catch(() => ({} as { error?: string }))
          setError(body.error ?? t('cpq.offerings.bulk.error.saveChargeFor', 'Failed to save charge for {name}', { name: offering.name }))
          setSaving(false)
          return
        }
      }
      flash(t('cpq.offerings.flash.chargesCreated', 'Charges created'), 'success')
      setBulkChargeOpen(false)
      setBulkChargeTargets([])
      data.reload()
    } catch {
      setError(t('cpq.offerings.bulk.error.saveCharges', 'Failed to save charges'))
    } finally {
      setSaving(false)
    }
  }, [
    bulkChargeTargets,
    chargeCurrency,
    chargeForm,
    chargePrices,
    data,
    t,
  ])

  const columns = React.useMemo<ColumnDef<Offering>[]>(
    () => [
      {
        accessorKey: 'code',
        header: t('cpq.offerings.code', 'Code'),
        cell: ({ row }) => <span className="font-mono text-xs">{row.original.code}</span>,
      },
      {
        accessorKey: 'name',
        header: t('cpq.offerings.name', 'Name'),
        cell: ({ row }) => (
          <span className="font-medium">
            {row.original.name}
            {row.original.offeringType === 'bundle' && (
              <Tag variant="brand" className="ml-2 px-2 text-[10px]">
                {t('cpq.offerings.list.tag.bundle', 'bundle')}
              </Tag>
            )}
            {row.original.isSellable === false && (
              <Tag variant="neutral" className="ml-2 px-2 text-[10px]">
                {t('cpq.offerings.componentOnly', 'Component only')}
              </Tag>
            )}
          </span>
        ),
      },
      {
        accessorKey: 'isActive',
        header: t('cpq.offerings.isActive', 'Is Active?'),
        cell: ({ row }) => <Checkbox checked={row.original.isActive} disabled />,
      },
      {
        accessorKey: 'lifecycleStatus',
        header: t('cpq.offerings.lifecycleStatus', 'Lifecycle Status'),
        cell: ({ row }) => (
          <Tag variant={lifecycleStatusMap[row.original.lifecycleStatus as LifecycleStatus] ?? 'neutral'} dot>
            {offeringLifecycleLabel(t, row.original.lifecycleStatus)}
          </Tag>
        ),
      },
      {
        id: 'charges',
        header: t('cpq.offerings.charges', 'Charges'),
        cell: ({ row }) => {
          const charges = row.original.charges ?? []
          if (charges.length === 0) return <span className="text-xs text-muted-foreground">—</span>
          return (
            <div className="flex flex-wrap gap-1" onClick={(e) => e.stopPropagation()}>
              {charges.map((ch) => (
                <ChargePopover key={ch.id} charge={ch} />
              ))}
            </div>
          )
        },
      },
      {
        accessorKey: 'description',
        header: t('cpq.offerings.description', 'Description'),
        cell: ({ row }) => (
          <span className="text-muted-foreground">{row.original.description ?? '—'}</span>
        ),
        meta: { truncate: true, maxWidth: 320 },
      },
    ],
    [t],
  )

  // Module-specific bulk actions; "Delete selected" is appended automatically
  // by CpqListView when `crud` is provided.
  const bulkActions = React.useMemo<BulkAction<Offering>[]>(
    () => [
      {
        id: 'add-charge',
        label: t('cpq.offerings.bulk.addCharge', 'Add Charge'),
        onExecute: (selectedRows) => {
          if (!selectedRows.length) return { ok: false }
          openBulkChargeForm(selectedRows)
          return { ok: true }
        },
      },
    ],
    [openBulkChargeForm, t],
  )

  const bulkChargeForm = bulkChargeOpen && bulkChargeTargets.length > 0 && (
    <div className="rounded-lg border bg-card p-5 space-y-4">
      <h4 className="font-medium text-sm">
        {t('cpq.offerings.bulk.formTitle', 'New Flat-Price Charge for')} {bulkChargeTargets.length}{' '}
        {bulkChargeTargets.length > 1
          ? t('cpq.offerings.bulk.offeringsPlural', 'offerings')
          : t('cpq.offerings.bulk.offeringsSingular', 'offering')}
      </h4>

      <Alert>
        {t('cpq.offerings.bulk.notice.supports', 'Bulk creation supports')}{' '}
        <strong>{t('cpq.offerings.bulk.notice.flatOnly', 'flat pricing only')}</strong>
        {t('cpq.offerings.bulk.notice.for', '. For')}{' '}
        <em>{t('cpq.offerings.bulk.notice.perUnit', 'per unit')}</em>{' '}
        {t('cpq.offerings.bulk.notice.or', 'or')}{' '}
        <em>{t('cpq.offerings.bulk.notice.tiered', 'tiered')}</em>{' '}
        {t(
          'cpq.offerings.bulk.notice.rest',
          "pricing, open each offering individually — those methods need a pricing table and a numeric attribute that lives on the offering's spec, which usually differs between offerings.",
        )}
      </Alert>

      <div className="grid grid-cols-3 gap-3">
        <div>
          <label className="block text-xs font-medium mb-1">{t('cpq.offerings.bulk.fields.code', 'Code')}</label>
          <Input
            value={chargeForm.code}
            onChange={(e) => setChargeForm({ ...chargeForm, code: e.target.value })}
            placeholder={t('cpq.offerings.bulk.fields.codePlaceholder', 'e.g. mrc-monthly')}
          />
        </div>
        <div>
          <label className="block text-xs font-medium mb-1">{t('cpq.offerings.bulk.fields.name', 'Name')}</label>
          <Input
            value={chargeForm.name}
            onChange={(e) => setChargeForm({ ...chargeForm, name: e.target.value })}
            placeholder={t('cpq.offerings.bulk.fields.namePlaceholder', 'e.g. Monthly Recurring')}
          />
        </div>
        <div>
          <label className="block text-xs font-medium mb-1">{t('cpq.offerings.bulk.fields.type', 'Type')}</label>
          <Select
            value={chargeForm.chargeType}
            onValueChange={(value) => setChargeForm({ ...chargeForm, chargeType: value })}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="nrc">{t('cpq.offerings.chargeType.nrc', 'NRC (Non-Recurring)')}</SelectItem>
              <SelectItem value="mrc">{t('cpq.offerings.chargeType.mrc', 'MRC (Monthly Recurring)')}</SelectItem>
              <SelectItem value="usage">{t('cpq.offerings.chargeType.usage', 'Usage')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div>
        <label className="block text-xs font-medium mb-1">{t('cpq.offerings.bulk.fields.description', 'Description')}</label>
        <Input
          value={chargeForm.description}
          onChange={(e) => setChargeForm({ ...chargeForm, description: e.target.value })}
          placeholder={t('cpq.offerings.bulk.fields.descriptionPlaceholder', 'User-facing charge description')}
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-3">
          <label className="text-xs font-medium">{t('cpq.offerings.bulk.fields.currency', 'Currency')}</label>
          <Input
            value={chargeCurrency}
            onChange={(e) => setChargeCurrency(e.target.value.toUpperCase())}
            maxLength={3}
            className="w-20"
          />
        </div>
        <div className="rounded border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/30">
                <th className="px-3 py-2 text-left font-medium text-xs">{t('cpq.offerings.bulk.table.offering', 'Offering')}</th>
                <th className="px-3 py-2 text-left font-medium text-xs">{t('cpq.offerings.bulk.table.price', 'Price ({currency})', { currency: chargeCurrency })}</th>
              </tr>
            </thead>
            <tbody>
              {bulkChargeTargets.map((o) => (
                <tr key={o.id} className="border-b last:border-0">
                  <td className="px-3 py-2 font-medium text-xs">
                    {o.name} <span className="text-muted-foreground font-mono">({o.code})</span>
                  </td>
                  <td className="px-3 py-2">
                    <NumberInput
                      value={chargePrices[o.id] === undefined || chargePrices[o.id] === '' ? null : Number(chargePrices[o.id])}
                      onChange={(n) =>
                        setChargePrices({ ...chargePrices, [o.id]: n == null ? '' : String(n) })
                      }
                      placeholder="0.00"
                      className="w-32"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="flex gap-2 pt-1">
        <Button
          type="button"
          onClick={saveChargesForSelected}
          disabled={saving || !chargeForm.code || !chargeForm.name}
        >
          {saving
            ? t('cpq.common.saving', 'Saving...')
            : bulkChargeTargets.length > 1
              ? t('cpq.offerings.bulk.submitPlural', 'Create Charge for {count} Offerings', { count: bulkChargeTargets.length })
              : t('cpq.offerings.bulk.submitSingular', 'Create Charge for {count} Offering', { count: bulkChargeTargets.length })}
        </Button>
        <Button type="button" variant="outline" onClick={() => setBulkChargeOpen(false)}>
          {t('cpq.common.cancel', 'Cancel')}
        </Button>
      </div>
    </div>
  )

  const toolbarContent = (
    <>
      {error && <Alert variant="destructive">{error}</Alert>}
      {bulkChargeForm}
    </>
  )

  return (
    <CpqListView<Offering>
      title={t('cpq.offerings.list.title', 'Product Offerings')}
      tableId="cpq.offerings.list"
      data={data}
      columns={columns}
      filters={filters}
      pageSize={PAGE_SIZE}
      searchPlaceholder={t('cpq.offerings.search.placeholder', 'Search offerings...')}
      actions={
        <Button asChild>
          <a href="/backend/cpq/offerings/new">{t('cpq.offerings.add', 'New Offering')}</a>
        </Button>
      }
      bulkActions={bulkActions}
      crud={{
        endpoint: '/api/cpq/product-offerings',
        entityName: t('cpq.offerings.entityName', 'offering'),
        editHref: (row) => `/backend/cpq/offerings/${row.id}`,
      }}
      onRowClick={(row) => router.push(`/backend/cpq/offerings/${row.id}`)}
      toolbarContent={toolbarContent}
      emptyState={
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
          {t(
            'cpq.offerings.empty',
            'No product offerings found. Create one to define a sellable variant of a product specification.',
          )}
        </div>
      }
    />
  )
}
