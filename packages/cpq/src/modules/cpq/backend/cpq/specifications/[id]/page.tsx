"use client"
import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useParams, useRouter } from 'next/navigation'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { DetailHeaderActions } from '../../../../components/DetailHeaderActions'
import { CPQ_SPECIFICATION_HEADER_ACTIONS } from '../../../../lib/detailHeaderActions'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { NumberInput } from '../../../../components/NumberInput'
import { DesignTimeValuesEditor } from '../../../../components/DesignTimeValuesEditor'
import { activeDesignTimeAttributes, formatDesignTimeValue, toValueList } from '../../../../lib/designTimeAttributes'
import {
  lifecycleStatusMap,
  specificationLifecycleStatusMap,
  type LifecycleStatus,
  type SpecificationLifecycleStatus,
} from '../../../../components/statusMaps'
import { offeringLifecycleLabel, specificationLifecycleLabel } from '../../../../lib/viewText'
import { DependsOnRulesEditor } from './DependsOnRulesEditor'
import { catalogResponseErrorText } from '../../../../lib/catalogErrorText'
import { detailHeaderFromRecord, detailHeaderToShow, type DetailHeader } from '../../../../lib/detailHeader'

// ─── Types ──────────────────────────────────────────────────────

// Attribute → attribute dependency contract. The validator
// (`cpqValidationService.validateAttributes`) reads `attributeCode` to look
// up the parent value and walks `rules[].when` to decide what happens to
// this attribute. `effect` controls the interpretation of `rules[].then`:
//
//   - `filter_options`: `then` is a comma-separated list of allowed values
//     that this attribute may take when the parent matches `when`.
//   - `set_value`: `then` is a single value to assign to this attribute
//     when the parent matches `when`.
//   - `toggle_required`: `then` is a boolean — `true` makes this attribute
//     required when the parent matches `when`, `false` makes it optional.
//
// Storage stays generic (`{ when: string; then: unknown }`) so we don't
// have to migrate older configs when the surface grows.
export type DependsOnEffect = 'filter_options' | 'set_value' | 'toggle_required'

export type DependsOnRule = {
  when: string
  then: unknown
}

export type AttributeDependsOn = {
  attributeCode: string
  effect: DependsOnEffect
  rules: DependsOnRule[]
}

type Specification = {
  id: string
  productId: string
  code: string
  name: string
  description: string | null
  specType: string
  isAssetizable: boolean
  defaultOfferingSellable?: boolean
  lifecycleStatus: string
  version: number
  effectiveFrom: string | null
  effectiveTo: string | null
  metadata: Record<string, unknown> | null
  isActive: boolean
}

type Attribute = {
  id: string
  code: string
  name: string
  attributeType: string
  resolutionTime: string
  options: Array<{ value: string; label: string }> | null
  constraints: Record<string, unknown> | null
  referenceEntity: string | null
  referenceFilter: Record<string, unknown> | null
  dependsOn: AttributeDependsOn | null
  defaultValue: unknown | null
  helpText: string | null
  sortOrder: number
  isRequired: boolean
  /** Spec 2026-12-10 UC-C2: fulfillment-time attributes only. */
  isUnique?: boolean
  isSearchable?: boolean
  isActive: boolean
}

type Offering = {
  id: string
  code: string
  name: string
  description: string | null
  offeringType: string
  designTimeValues: Record<string, unknown>
  lifecycleStatus: string
  isSellable?: boolean
  isActive: boolean
}

type BundleSlot = {
  id: string
  specId: string
  targetSpecId: string
  targetSpec: { id: string; code: string; name: string; specType: string } | null
  componentGroup: string
  name: string
  description: string | null
  cardinalityMin: number
  cardinalityMax: number | null
  sortOrder: number
  isActive: boolean
}

type EditingSlot = {
  id?: string
  targetSpecId: string
  componentGroup: string
  name: string
  description: string
  cardinalityMin: number
  cardinalityMax: number | null
  sortOrder: number
  /** Edit only: a new slot always starts active (the create API takes no `isActive`). */
  isActive: boolean
}

type Relationship = {
  id: string
  sourceSpecId: string
  targetSpecId: string
  relationshipType: string
  cardinalityMin: number
  cardinalityMax: number | null
  condition: Record<string, unknown> | null
  isActive: boolean
}

type Charge = {
  id: string
  code: string
  name: string
  description: string | null
  chargeType: string
  pricingMethod: string
  pricingTableId: string | null
  priceColumnKey: string | null
  fixedPrice: string | null
  currencyCode: string | null
  quantityAttributeCode: string | null
  applicabilityCondition: Record<string, unknown> | null
  sortOrder: number
  isActive: boolean
}

type PricingTableRef = { id: string; code: string; name: string; dimensions: Array<{ key: string; label: string }>; priceColumns: Array<{ key: string; label: string }> }

type EditingAttribute = Omit<Attribute, 'id'> & { id?: string }
type EditingOffering = Omit<Offering, 'id'> & { id?: string }
type EditingRelationship = Omit<Relationship, 'id'> & { id?: string }
type EditingCharge = Omit<Charge, 'id'> & { id?: string }

// ─── Defaults ───────────────────────────────────────────────────

const EMPTY_SPEC = {
  code: '',
  name: '',
  description: '',
  specType: 'simple' as string,
  isAssetizable: false,
  defaultOfferingSellable: true,
  lifecycleStatus: 'draft',
  version: 1,
  effectiveFrom: null as string | null,
  effectiveTo: null as string | null,
  isActive: true,
}

const EMPTY_SLOT: EditingSlot = {
  targetSpecId: '',
  componentGroup: '',
  name: '',
  description: '',
  cardinalityMin: 0,
  cardinalityMax: null,
  sortOrder: 0,
  isActive: true,
}

const EMPTY_ATTRIBUTE: EditingAttribute = {
  code: '',
  name: '',
  attributeType: 'text',
  resolutionTime: 'run_time',
  options: null,
  constraints: null,
  referenceEntity: null,
  referenceFilter: null,
  dependsOn: null,
  defaultValue: null,
  helpText: null,
  sortOrder: 0,
  isRequired: true,
  isUnique: false,
  isSearchable: false,
  isActive: true,
}

const EMPTY_OFFERING: EditingOffering = {
  code: '',
  name: '',
  description: null,
  offeringType: 'simple',
  designTimeValues: {},
  lifecycleStatus: 'draft',
  isSellable: true,
  isActive: true,
}

const EMPTY_CHARGE: EditingCharge = {
  code: '',
  name: '',
  description: null,
  chargeType: 'mrc',
  pricingMethod: 'flat',
  pricingTableId: null,
  priceColumnKey: null,
  fixedPrice: null,
  currencyCode: null,
  quantityAttributeCode: null,
  applicabilityCondition: null,
  sortOrder: 0,
  isActive: true,
}

const EMPTY_RELATIONSHIP: EditingRelationship = {
  sourceSpecId: '',
  targetSpecId: '',
  relationshipType: 'requires',
  cardinalityMin: 0,
  cardinalityMax: null,
  condition: null,
  isActive: true,
}

// ─── Component ──────────────────────────────────────────────────

export default function SpecificationDetailPage(props: { params?: { id?: string } }) {
  const t = useT()
  const router = useRouter()
  const urlParams = useParams()
  const specId = (props.params?.id ?? urlParams?.id) as string
  const isNew = specId === 'new'

  // ─── State ──────────────────────────────────────────────────

  const [tab, setTab] = React.useState<'general' | 'attributes' | 'offerings' | 'relationships' | 'slots'>('general')
  const [form, setForm] = React.useState(EMPTY_SPEC)
  // Header name and status as stored; the form may hold a refused edit.
  const [savedHeader, setSavedHeader] = React.useState<DetailHeader | null>(null)
  const [attributes, setAttributes] = React.useState<Attribute[]>([])
  const [offerings, setOfferings] = React.useState<Offering[]>([])
  const [relationships, setRelationships] = React.useState<Relationship[]>([])
  const [bundleSlots, setBundleSlots] = React.useState<BundleSlot[]>([])
  const [allSpecs, setAllSpecs] = React.useState<Array<{ id: string; code: string; name: string; specType?: string }>>([])

  const [loading, setLoading] = React.useState(!isNew)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const { confirm: confirmDialog, ConfirmDialogElement } = useConfirmDialog()
  // Every delete on this page asks through the framework dialog (Escape
  // cancels, Cmd/Ctrl+Enter confirms), never the native window.confirm.
  const confirmDelete = (title: string) =>
    confirmDialog({
      title,
      variant: 'destructive',
      confirmText: t('cpq.common.delete', 'Delete'),
      cancelText: t('cpq.common.cancel', 'Cancel'),
    })

  const [editingAttr, setEditingAttr] = React.useState<EditingAttribute | null>(null)
  const [editingOffering, setEditingOffering] = React.useState<EditingOffering | null>(null)
  const [editingRel, setEditingRel] = React.useState<EditingRelationship | null>(null)
  const [editingSlot, setEditingSlot] = React.useState<EditingSlot | null>(null)
  const [editingOptions, setEditingOptions] = React.useState<Array<{ value: string; label: string }>>([])
  const [editingDtValues, setEditingDtValues] = React.useState<Record<string, unknown>>({})
  const [selectedOfferingIds, setSelectedOfferingIds] = React.useState<Set<string>>(new Set())
  const [offeringCharges, setOfferingCharges] = React.useState<Record<string, Charge[]>>({})
  const [chargeFormOpen, setChargeFormOpen] = React.useState(false)
  const [chargeForm, setChargeForm] = React.useState({ code: '', name: '', description: '', chargeType: 'mrc', pricingMethod: 'flat' })
  const [chargePrices, setChargePrices] = React.useState<Record<string, string>>({})
  const [chargePricingTableId, setChargePricingTableId] = React.useState<string | null>(null)
  const [chargePriceColumnKey, setChargePriceColumnKey] = React.useState<string | null>(null)
  const [chargeCurrency, setChargeCurrency] = React.useState('USD')
  const [pricingTables, setPricingTables] = React.useState<PricingTableRef[]>([])
  const [conditionJson, setConditionJson] = React.useState('null')
  const [dependsOnAttrCode, setDependsOnAttrCode] = React.useState('')
  const [dependsOnEffect, setDependsOnEffect] = React.useState<DependsOnEffect>('filter_options')
  const [dependsOnEnabled, setDependsOnEnabled] = React.useState(false)
  const [dependsOnRules, setDependsOnRules] = React.useState<DependsOnRule[]>([])
  // OM-standard detail page contract: existing records open in read-only
  // "view" mode and require an explicit Edit click to allow editing. New
  // records (`/specifications/new`) skip view mode since there's nothing
  // to display yet.
  const [generalMode, setGeneralMode] = React.useState<'view' | 'edit'>(isNew ? 'edit' : 'view')
  // Snapshot of the form taken when entering edit mode — used by Cancel to
  // revert local changes without re-fetching.
  const [formSnapshot, setFormSnapshot] = React.useState<typeof EMPTY_SPEC | null>(null)

  // ─── Load data ──────────────────────────────────────────────

  React.useEffect(() => {
    let cancelled = false

    async function load() {
      try {
        if (isNew) {
          return
        }

        // Load all specs for relationship target selector
        const specsRes = await fetch('/api/cpq/product-specifications?pageSize=200')
        if (specsRes.ok) {
          const d = await specsRes.json()
          if (!cancelled) setAllSpecs(d.items ?? [])
        }

        // Load spec detail with nested data
        const res = await fetch(`/api/cpq/product-specifications?id=${encodeURIComponent(specId)}`)
        if (!res.ok) {
          if (!cancelled) setError(t('cpq.specifications.detail.error.load', 'Failed to load specification'))
          return
        }

        const spec = await res.json()
        if (!cancelled) {
          setForm({
            code: spec.code,
            name: spec.name,
            description: spec.description ?? '',
            specType: spec.specType ?? 'simple',
            isAssetizable: spec.isAssetizable ?? false,
            defaultOfferingSellable: spec.defaultOfferingSellable ?? true,
            lifecycleStatus: spec.lifecycleStatus,
            version: spec.version,
            effectiveFrom: spec.effectiveFrom,
            effectiveTo: spec.effectiveTo,
            isActive: spec.isActive,
          })
          setSavedHeader(detailHeaderFromRecord(spec))
          setAttributes(spec.attributes ?? [])
          setOfferings(spec.offerings ?? [])
          setRelationships(spec.relationships ?? [])
          setBundleSlots(spec.slots ?? [])
        }
      } catch (err) {
        console.error('Failed to load', err)
        if (!cancelled) setError(t('cpq.specifications.detail.error.loadGeneric', 'Failed to load'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    load()
    return () => { cancelled = true }
  }, [specId, isNew])

  // ─── Save specification ─────────────────────────────────────

  const saveSpec = async () => {
    setSaving(true)
    setError(null)
    try {
      const { ...formData } = form
      const payload = isNew
        ? { ...formData, description: formData.description || null }
        : { id: specId, ...formData, description: formData.description || null }

      const res = await fetch('/api/cpq/product-specifications', {
        method: isNew ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })

      if (!res.ok) {
        setError(await catalogResponseErrorText(t, res, t('cpq.specifications.detail.error.save', 'Failed to save')))
        return
      }

      const saved = await res.json()
      if (isNew) {
        router.push(`/backend/cpq/specifications/${saved.id}`)
      } else {
        setForm({
          code: saved.code,
          name: saved.name,
          description: saved.description ?? '',
          specType: saved.specType ?? form.specType,
          isAssetizable: saved.isAssetizable ?? form.isAssetizable,
          defaultOfferingSellable: saved.defaultOfferingSellable ?? form.defaultOfferingSellable,
          lifecycleStatus: saved.lifecycleStatus,
          version: saved.version,
          effectiveFrom: saved.effectiveFrom,
          effectiveTo: saved.effectiveTo,
          isActive: saved.isActive,
        })
        setSavedHeader(detailHeaderFromRecord(saved))
        // Save succeeded — drop the snapshot and flip back to read-only.
        setFormSnapshot(null)
        setGeneralMode('view')
      }
    } catch {
      setError(t('cpq.specifications.detail.error.save', 'Failed to save'))
    } finally {
      setSaving(false)
    }
  }

  const deleteSpec = async () => {
    if (!(await confirmDelete(t('cpq.specifications.confirmDelete', 'Delete this specification? A specification that still has offerings or bundle slots, is the target of a slot of another bundle, or has active inventory items cannot be deleted: remove or end those first.')))) return
    setError(null)
    try {
      const res = await fetch('/api/cpq/product-specifications', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: specId }),
      })
      if (res.ok) {
        router.push('/backend/cpq/specifications')
      } else {
        setError(await catalogResponseErrorText(t, res, t('cpq.specifications.detail.error.delete', 'Failed to delete')))
      }
    } catch {
      setError(t('cpq.specifications.detail.error.delete', 'Failed to delete'))
    }
  }

  // ─── Attribute CRUD ─────────────────────────────────────────

  const saveAttribute = async () => {
    if (!editingAttr) return
    setSaving(true)
    setError(null)
    try {
      const options = (editingAttr.attributeType === 'select' || editingAttr.attributeType === 'multi-select')
        ? editingOptions.filter((o) => o.value.trim() !== '')
        : null

      const dependsOn: AttributeDependsOn | null =
        dependsOnEnabled && dependsOnAttrCode
          ? {
              attributeCode: dependsOnAttrCode,
              effect: dependsOnEffect,
              rules: dependsOnRules.filter((r) => r.when.trim().length > 0),
            }
          : null

      const isEdit = !!editingAttr.id
      const payload = {
        ...editingAttr,
        options,
        dependsOn,
        specId,
      }
      const res = await fetch('/api/cpq/product-attributes', {
        method: isEdit ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        setError(await catalogResponseErrorText(t, res, t('cpq.specifications.attributes.error.save', 'Failed to save attribute')))
        return
      }
      const saved = await res.json()
      if (isEdit) {
        setAttributes((prev) => prev.map((a) => (a.id === saved.id ? saved : a)))
      } else {
        setAttributes((prev) => [...prev, saved])
      }
      setEditingAttr(null)
    } catch {
      setError(t('cpq.specifications.attributes.error.save', 'Failed to save attribute'))
    } finally {
      setSaving(false)
    }
  }

  const deleteAttribute = async (attrId: string) => {
    if (!(await confirmDelete(t('cpq.specifications.attributes.confirmDelete', 'Delete this attribute?')))) return
    setError(null)
    try {
      const res = await fetch('/api/cpq/product-attributes', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: attrId }),
      })
      if (res.ok) setAttributes((prev) => prev.filter((a) => a.id !== attrId))
      else setError(await catalogResponseErrorText(t, res, t('cpq.specifications.attributes.error.delete', 'Failed to delete attribute')))
    } catch {
      setError(t('cpq.specifications.attributes.error.delete', 'Failed to delete attribute'))
    }
  }

  const startEditAttr = (attr?: Attribute) => {
    const editing = attr ? { ...attr } : { ...EMPTY_ATTRIBUTE }
    // Normalize legacy 'enum' type to 'select' for the editor
    if (editing.attributeType === 'enum') editing.attributeType = 'select'
    setEditingAttr(editing)
    setEditingOptions(editing.options ? [...editing.options] : [])
    const dep = editing.dependsOn
    setDependsOnEnabled(!!dep)
    setDependsOnAttrCode(dep?.attributeCode ?? '')
    setDependsOnEffect((dep?.effect as DependsOnEffect) ?? 'filter_options')
    setDependsOnRules(Array.isArray(dep?.rules) ? dep.rules : [])
  }

  // ─── Offering CRUD ──────────────────────────────────────────

  const saveOffering = async () => {
    if (!editingOffering) return
    setSaving(true)
    setError(null)
    try {
      const isEdit = !!editingOffering.id
      // The offering type always follows this specification's type (V-OFF-7).
      // On create the server derives it, so the client never sends one.
      const { offeringType: _derivedType, ...offeringWithoutType } = editingOffering
      const payload = {
        ...(isEdit ? editingOffering : offeringWithoutType),
        designTimeValues: editingDtValues,
        specId,
      }
      const res = await fetch('/api/cpq/product-offerings', {
        method: isEdit ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        setError(await catalogResponseErrorText(t, res, t('cpq.specifications.offerings.error.save', 'Failed to save offering')))
        return
      }
      const saved = await res.json()
      if (isEdit) {
        setOfferings((prev) => prev.map((o) => (o.id === saved.id ? saved : o)))
      } else {
        setOfferings((prev) => [...prev, saved])
      }
      setEditingOffering(null)
    } catch {
      setError(t('cpq.specifications.offerings.error.save', 'Failed to save offering'))
    } finally {
      setSaving(false)
    }
  }

  const deleteOffering = async (offeringId: string) => {
    if (!(await confirmDelete(t('cpq.specifications.offerings.confirmDelete', 'Delete this offering?')))) return
    setError(null)
    try {
      const res = await fetch('/api/cpq/product-offerings', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: offeringId }),
      })
      if (res.ok) setOfferings((prev) => prev.filter((o) => o.id !== offeringId))
      else setError(await catalogResponseErrorText(t, res, t('cpq.specifications.offerings.error.delete', 'Failed to delete offering')))
    } catch {
      setError(t('cpq.specifications.offerings.error.delete', 'Failed to delete offering'))
    }
  }

  const startEditOffering = (offering?: Offering) => {
    const editing = offering
      ? { ...offering }
      : {
          ...EMPTY_OFFERING,
          offeringType: form.specType === 'bundle' ? 'bundle' : 'simple',
          // #133: a new offering starts from this spec's default.
          isSellable: form.defaultOfferingSellable,
        }
    setEditingOffering(editing)
    setEditingDtValues(editing.designTimeValues ? { ...editing.designTimeValues } : {})
  }

  // ─── Charge management (multi-offering) ─────────────────────

  const loadAllOfferingCharges = async () => {
    try {
      const results = await Promise.all(
        offerings.map((o) => fetch(`/api/cpq/product-offerings?id=${encodeURIComponent(o.id)}`).then((r) => r.ok ? r.json() : null))
      )
      const chargeMap: Record<string, Charge[]> = {}
      results.forEach((data, idx) => {
        if (data) chargeMap[offerings[idx].id] = data.charges ?? []
      })
      setOfferingCharges(chargeMap)
    } catch {
      console.error('Failed to load charges')
    }
  }

  const loadPricingTables = async () => {
    if (pricingTables.length > 0) return
    const res = await fetch('/api/cpq/pricing-tables?pageSize=200')
    if (res.ok) {
      const data = await res.json()
      setPricingTables(data.items ?? [])
    }
  }

  const toggleOfferingSelection = (id: string) => {
    setSelectedOfferingIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const toggleAllOfferings = () => {
    if (selectedOfferingIds.size === offerings.length) {
      setSelectedOfferingIds(new Set())
    } else {
      setSelectedOfferingIds(new Set(offerings.map((o) => o.id)))
    }
  }

  const openChargeForm = () => {
    setChargeForm({ code: '', name: '', description: '', chargeType: 'mrc', pricingMethod: 'flat' })
    setChargePrices({})
    setChargePricingTableId(null)
    setChargePriceColumnKey(null)
    setChargeCurrency('USD')
    setChargeFormOpen(true)
    loadPricingTables()
  }

  const saveChargesForSelected = async () => {
    const targets = offerings.filter((o) => selectedOfferingIds.has(o.id))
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
          pricingMethod: chargeForm.pricingMethod === 'flat' ? 'flat' : chargeForm.pricingMethod,
          isActive: true,
          sortOrder: 0,
        }
        if (chargeForm.pricingMethod === 'flat') {
          payload.fixedPrice = chargePrices[offering.id] || null
          payload.currencyCode = chargeCurrency
        } else {
          payload.pricingTableId = chargePricingTableId
          payload.priceColumnKey = chargePriceColumnKey
        }
        const res = await fetch('/api/cpq/product-charges', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        if (!res.ok) {
          setError(await catalogResponseErrorText(t, res, t('cpq.specifications.charges.error.saveFor', 'Failed to save charge for {name}', { name: offering.name })))
          break
        }
      }
      setChargeFormOpen(false)
      await loadAllOfferingCharges()
    } catch {
      setError(t('cpq.specifications.charges.error.saveAll', 'Failed to save charges'))
    } finally {
      setSaving(false)
    }
  }

  const deleteCharge = async (offeringId: string, chargeId: string) => {
    if (!(await confirmDelete(t('cpq.specifications.charges.confirmDelete', 'Delete this charge?')))) return
    setError(null)
    try {
      const res = await fetch('/api/cpq/product-charges', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: chargeId }),
      })
      if (res.ok) {
        setOfferingCharges((prev) => ({
          ...prev,
          [offeringId]: (prev[offeringId] ?? []).filter((c) => c.id !== chargeId),
        }))
      } else {
        setError(await catalogResponseErrorText(t, res, t('cpq.specifications.charges.error.delete', 'Failed to delete charge')))
      }
    } catch {
      setError(t('cpq.specifications.charges.error.delete', 'Failed to delete charge'))
    }
  }

  const selectedPricingTableRef = chargePricingTableId
    ? pricingTables.find((pt) => pt.id === chargePricingTableId)
    : null

  // ─── Relationship CRUD ──────────────────────────────────────

  const saveRelationship = async () => {
    if (!editingRel) return
    setSaving(true)
    setError(null)
    try {
      let parsedCondition = editingRel.condition
      try { parsedCondition = conditionJson === 'null' ? null : JSON.parse(conditionJson) } catch { /* keep */ }

      const isEdit = !!editingRel.id
      const payload = {
        ...editingRel,
        condition: parsedCondition,
        sourceSpecId: editingRel.sourceSpecId || specId,
      }
      const res = await fetch('/api/cpq/product-relationships', {
        method: isEdit ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!res.ok) {
        setError(await catalogResponseErrorText(t, res, t('cpq.specifications.relationships.error.save', 'Failed to save relationship')))
        return
      }
      const saved = await res.json()
      if (isEdit) {
        setRelationships((prev) => prev.map((r) => (r.id === saved.id ? saved : r)))
      } else {
        setRelationships((prev) => [...prev, saved])
      }
      setEditingRel(null)
    } catch {
      setError(t('cpq.specifications.relationships.error.save', 'Failed to save relationship'))
    } finally {
      setSaving(false)
    }
  }

  const deleteRelationship = async (relId: string) => {
    if (!(await confirmDelete(t('cpq.specifications.relationships.confirmDelete', 'Delete this relationship?')))) return
    setError(null)
    try {
      const res = await fetch('/api/cpq/product-relationships', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: relId }),
      })
      if (res.ok) setRelationships((prev) => prev.filter((r) => r.id !== relId))
      else setError(await catalogResponseErrorText(t, res, t('cpq.specifications.relationships.error.delete', 'Failed to delete relationship')))
    } catch {
      setError(t('cpq.specifications.relationships.error.delete', 'Failed to delete relationship'))
    }
  }

  const startEditRel = (rel?: Relationship) => {
    const editing = rel ? { ...rel } : { ...EMPTY_RELATIONSHIP, sourceSpecId: specId }
    setEditingRel(editing)
    setConditionJson(editing.condition ? JSON.stringify(editing.condition, null, 2) : 'null')
  }

  // ─── Helpers ────────────────────────────────────────────────

  const getSpecName = (id: string) => allSpecs.find((s) => s.id === id)?.name ?? id.slice(0, 8)

  // ─── Render ─────────────────────────────────────────────────

  if (loading) {
    return <div className="text-sm text-muted-foreground">{t('cpq.common.loading', 'Loading...')}</div>
  }

  const header = detailHeaderToShow(savedHeader, form)

  const designTimeAttrs = activeDesignTimeAttributes(attributes)
  const yesNoLabels = { yes: t('cpq.common.yes', 'Yes'), no: t('cpq.common.no', 'No') }

  return (
    <div className="space-y-6">
      {ConfirmDialogElement}
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <button
            onClick={() => router.push('/backend/cpq/specifications')}
            className="text-sm text-muted-foreground hover:text-foreground"
          >
            ← {t('cpq.common.back', 'Back')}
          </button>
          <h1 className="text-2xl font-bold">
            {isNew ? t('cpq.specifications.new', 'New Specification') : header.name}
          </h1>
          {!isNew && header.lifecycleStatus && (
            <Tag variant={specificationLifecycleStatusMap[header.lifecycleStatus as SpecificationLifecycleStatus] ?? 'neutral'} dot>
              {specificationLifecycleLabel(t, header.lifecycleStatus)}
            </Tag>
          )}
        </div>
        {!isNew && (
          <div className="flex flex-wrap items-center gap-2">
            {/* Edit lives in the page header next to Delete (OM standard
                detail-page layout). The inline Edit button inside the
                General card is removed in favour of this one. */}
            <DetailHeaderActions
              spotId={CPQ_SPECIFICATION_HEADER_ACTIONS.spotId}
              context={{ recordId: specId, record: savedHeader ?? header }}
              actions={[
                {
                  id: 'edit',
                  priority: CPQ_SPECIFICATION_HEADER_ACTIONS.priorities.edit,
                  node: generalMode === 'view' && tab === 'general' ? (
                    <Button
                      type="button"
                      onClick={() => {
                        setFormSnapshot(form)
                        setGeneralMode('edit')
                      }}
                    >
                      {t('cpq.common.edit', 'Edit')}
                    </Button>
                  ) : null,
                },
                {
                  id: 'delete',
                  priority: CPQ_SPECIFICATION_HEADER_ACTIONS.priorities.delete,
                  node: (
                    <Button type="button" variant="destructive" onClick={deleteSpec}>
                      {t('cpq.common.delete', 'Delete')}
                    </Button>
                  ),
                },
              ]}
            />
          </div>
        )}
      </div>

      {error && (
        <Alert variant="destructive">{error}</Alert>
      )}

      {/* Tabs */}
      {!isNew && (
        <div className="flex gap-1 border-b">
          {([
            'general',
            'attributes',
            'offerings',
            'relationships',
            ...(form.specType === 'bundle' ? ['slots' as const] : []),
          ] as const).map((t_) => (
            <button
              key={t_}
              onClick={() => { setTab(t_ as typeof tab); if (t_ === 'offerings' && offerings.length > 0 && Object.keys(offeringCharges).length === 0) loadAllOfferingCharges() }}
              className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                tab === t_ ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'
              }`}
            >
              {t_ === 'general' && t('cpq.specifications.detail.tabs.general', 'General')}
              {t_ === 'attributes' && t('cpq.specifications.detail.tabs.attributes', 'Attributes ({count})', { count: attributes.length })}
              {t_ === 'offerings' && t('cpq.specifications.detail.tabs.offerings', 'Offerings ({count})', { count: offerings.length })}
              {t_ === 'relationships' && t('cpq.specifications.detail.tabs.relationships', 'Relationships ({count})', { count: relationships.length })}
              {t_ === 'slots' && t('cpq.specifications.detail.tabs.slots', 'Bundle Slots ({count})', { count: bundleSlots.length })}
            </button>
          ))}
        </div>
      )}

      {/* ─── General Tab / New Form ─────────────────────────────── */}
      {(isNew || tab === 'general') && (() => {
        const isViewing = generalMode === 'view' && !isNew
        // Spec type can never be changed once anything depends on it. We
        // still surface the constraint in the read-only view so a user
        // doesn't toggle into edit mode and find a disabled field.
        const specTypeLocked = !isNew && (offerings.length > 0 || bundleSlots.length > 0)
        return (
        <div className="rounded-lg border bg-card p-6 space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium mb-1">{t('cpq.specifications.code', 'Code')}</label>
              {isViewing ? (
                <p className="text-sm font-mono py-2">{form.code || '—'}</p>
              ) : (
                <input
                  type="text"
                  value={form.code}
                  onChange={(e) => setForm({ ...form, code: e.target.value })}
                  placeholder={t('cpq.specifications.detail.codePlaceholder', 'e.g. gix-access-port')}
                  className="w-full rounded-md border px-3 py-2 text-sm"
                />
              )}
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">{t('cpq.specifications.name', 'Name')}</label>
              {isViewing ? (
                <p className="text-sm py-2">{form.name || '—'}</p>
              ) : (
                <input
                  type="text"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  className="w-full rounded-md border px-3 py-2 text-sm"
                />
              )}
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">{t('cpq.specifications.lifecycleStatus', 'Lifecycle Status')}</label>
              {isViewing ? (
                <div className="py-2">
                  <Tag variant={specificationLifecycleStatusMap[form.lifecycleStatus as SpecificationLifecycleStatus] ?? 'neutral'} dot>
                    {specificationLifecycleLabel(t, form.lifecycleStatus)}
                  </Tag>
                </div>
              ) : (
                <select
                  value={form.lifecycleStatus}
                  onChange={(e) => setForm({ ...form, lifecycleStatus: e.target.value })}
                  className="w-full rounded-md border px-3 py-2 text-sm"
                >
                  <option value="draft">{t('cpq.specifications.lifecycle.draft', 'Draft')}</option>
                  <option value="active">{t('cpq.specifications.lifecycle.active', 'Active')}</option>
                  <option value="deprecated">{t('cpq.specifications.lifecycle.deprecated', 'Deprecated')}</option>
                </select>
              )}
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">{t('cpq.specifications.isActive', 'Is Active?')}</label>
              <div className="flex items-center h-[38px]">
                {isViewing ? (
                  <Tag variant={form.isActive ? 'success' : 'neutral'} dot>
                    {form.isActive ? t('cpq.common.yes', 'Yes') : t('cpq.common.no', 'No')}
                  </Tag>
                ) : (
                  <input
                    type="checkbox"
                    checked={form.isActive}
                    onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                    className="rounded border"
                  />
                )}
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">{t('cpq.specifications.detail.specType', 'Spec Type')}</label>
              {isViewing ? (
                <p className="text-sm py-2">{form.specType === 'bundle' ? t('cpq.specifications.type.bundle', 'Bundle') : t('cpq.specifications.type.simple', 'Simple')}</p>
              ) : (
                <>
                  <select
                    value={form.specType}
                    onChange={(e) => setForm({ ...form, specType: e.target.value })}
                    disabled={specTypeLocked}
                    className="w-full rounded-md border px-3 py-2 text-sm disabled:opacity-50"
                  >
                    <option value="simple">{t('cpq.specifications.type.simple', 'Simple')}</option>
                    <option value="bundle">{t('cpq.specifications.type.bundle', 'Bundle')}</option>
                  </select>
                  {specTypeLocked && (
                    <p className="text-xs text-muted-foreground mt-1">{t('cpq.specifications.detail.specTypeLocked', 'Cannot change after offerings or slots exist')}</p>
                  )}
                </>
              )}
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">{t('cpq.specifications.detail.isAssetizable', 'Is Assetizable?')}</label>
              <div className="flex items-center h-[38px]">
                {isViewing ? (
                  <Tag variant={form.isAssetizable ? 'warning' : 'neutral'} dot>
                    {form.isAssetizable ? t('cpq.common.yes', 'Yes') : t('cpq.common.no', 'No')}
                  </Tag>
                ) : (
                  <>
                    <input
                      type="checkbox"
                      checked={form.isAssetizable}
                      onChange={(e) => setForm({ ...form, isAssetizable: e.target.checked })}
                      className="rounded border"
                    />
                    <span className="ml-2 text-xs text-muted-foreground">{t('cpq.specifications.detail.isAssetizableHelp', 'Creates asset records during fulfilment')}</span>
                  </>
                )}
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">{t('cpq.specifications.detail.defaultOfferingSellable', 'New offerings sellable on their own?')}</label>
              <div className="flex items-center h-[38px]">
                {isViewing ? (
                  <Tag variant={form.defaultOfferingSellable ? 'success' : 'neutral'} dot>
                    {form.defaultOfferingSellable ? t('cpq.common.yes', 'Yes') : t('cpq.common.no', 'No')}
                  </Tag>
                ) : (
                  <>
                    <input
                      type="checkbox"
                      checked={form.defaultOfferingSellable}
                      onChange={(e) => setForm({ ...form, defaultOfferingSellable: e.target.checked })}
                      className="rounded border"
                    />
                    <span className="ml-2 text-xs text-muted-foreground">
                      {t('cpq.specifications.detail.defaultOfferingSellableHelp', 'Pre-fills new offerings; turn off for bundle-only components')}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">{t('cpq.specifications.description', 'Description')}</label>
            {isViewing ? (
              <p className="text-sm text-muted-foreground py-2 whitespace-pre-wrap">{form.description || '—'}</p>
            ) : (
              <textarea
                value={form.description ?? ''}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                rows={3}
                className="w-full rounded-md border px-3 py-2 text-sm"
              />
            )}
          </div>
          {!isNew && (
            <span className="text-xs text-muted-foreground">{t('cpq.specifications.detail.versionLabel', 'Version {version}', { version: form.version })}</span>
          )}
          {/* In view mode the Edit button lives in the page header next to
              Delete (OM standard). Here we only render the Save/Cancel
              pair when actually editing. */}
          {!isViewing && (
            <div className="flex gap-3">
              <Button
                type="button"
                onClick={saveSpec}
                disabled={saving || !form.code || !form.name}
              >
                {saving ? t('cpq.common.saving', 'Saving...') : t('cpq.common.save', 'Save')}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  if (isNew) {
                    router.push('/backend/cpq/specifications')
                    return
                  }
                  // Revert any in-flight edits and go back to read-only.
                  if (formSnapshot) setForm(formSnapshot)
                  setFormSnapshot(null)
                  setGeneralMode('view')
                }}
              >
                {t('cpq.common.cancel', 'Cancel')}
              </Button>
            </div>
          )}
        </div>
        )
      })()}

      {/* ─── Attributes Tab ─────────────────────────────────────── */}
      {tab === 'attributes' && !isNew && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              onClick={() => startEditAttr()}
              className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              {t('cpq.specifications.addAttribute', 'Add Attribute')}
            </button>
          </div>

          {editingAttr && (
            <div className="rounded-lg border bg-card p-4 space-y-3">
              <h3 className="font-medium text-sm">
                {editingAttr.id ? t('cpq.specifications.attributes.form.editTitle', 'Edit Attribute') : t('cpq.specifications.attributes.form.newTitle', 'New Attribute')}
              </h3>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.attributes.fields.code', 'Code')}</label>
                  <input type="text" value={editingAttr.code} onChange={(e) => setEditingAttr({ ...editingAttr, code: e.target.value })} className="w-full rounded-md border px-2 py-1.5 text-sm" />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.attributes.fields.name', 'Name')}</label>
                  <input type="text" value={editingAttr.name} onChange={(e) => setEditingAttr({ ...editingAttr, name: e.target.value })} className="w-full rounded-md border px-2 py-1.5 text-sm" />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.attributes.fields.type', 'Type')}</label>
                  {/* Reset the default when the type changes — a default kept from a
                      different type (e.g. a numeric default on a now-boolean attr)
                      would be invalid and confusing. */}
                  <select value={editingAttr.attributeType} onChange={(e) => setEditingAttr({ ...editingAttr, attributeType: e.target.value, defaultValue: null })} className="w-full rounded-md border px-2 py-1.5 text-sm">
                    <option value="text">{t('cpq.specifications.attributeType.text', 'Text')}</option>
                    <option value="number">{t('cpq.specifications.attributeType.number', 'Number')}</option>
                    <option value="boolean">{t('cpq.specifications.attributeType.boolean', 'Boolean')}</option>
                    <option value="select">{t('cpq.specifications.attributeType.select', 'Select')}</option>
                    <option value="multi-select">{t('cpq.specifications.attributeType.multiSelect', 'Multi-Select')}</option>
                    <option value="reference">{t('cpq.specifications.attributeType.reference', 'Reference')}</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.attributes.fields.resolutionTime', 'Resolution Time')}</label>
                  <select
                    value={editingAttr.resolutionTime}
                    onChange={(e) => {
                      const resolutionTime = e.target.value
                      // Unique / searchable belong to installation attributes only (UC-C2, rule 9).
                      setEditingAttr(resolutionTime === 'fulfillment_time'
                        ? { ...editingAttr, resolutionTime }
                        : { ...editingAttr, resolutionTime, isUnique: false, isSearchable: false })
                    }}
                    className="w-full rounded-md border px-2 py-1.5 text-sm"
                  >
                    <option value="run_time">{t('cpq.specifications.resolutionTime.runTime', 'Run-time (quoting)')}</option>
                    <option value="design_time">{t('cpq.specifications.resolutionTime.designTime', 'Design-time (offering)')}</option>
                    {(form.isAssetizable || editingAttr.resolutionTime === 'fulfillment_time') && (
                      <option value="fulfillment_time">{t('cpq.specifications.resolutionTime.fulfillmentTime', 'Fulfillment-time (installation)')}</option>
                    )}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.attributes.fields.sortOrder', 'Sort Order')}</label>
                  <NumberInput
                    integer
                    value={editingAttr.sortOrder}
                    onChange={(n) => setEditingAttr({ ...editingAttr, sortOrder: n ?? 0 })}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.attributes.fields.helpText', 'Help Text')}</label>
                  <input type="text" value={editingAttr.helpText ?? ''} onChange={(e) => setEditingAttr({ ...editingAttr, helpText: e.target.value || null })} className="w-full rounded-md border px-2 py-1.5 text-sm" />
                </div>
                {/* Reference attributes resolve to an FK UUID at run-time, so a
                    free-text scalar default has no sensible meaning — omit the
                    field entirely for them. */}
                {editingAttr.attributeType !== 'reference' && (
                  <div>
                    <label className="block text-xs font-medium mb-1">{t('cpq.specifications.defaultValue', 'Default Value')}</label>
                    {editingAttr.attributeType === 'number' ? (
                      <NumberInput
                        value={typeof editingAttr.defaultValue === 'number' ? editingAttr.defaultValue : null}
                        onChange={(n) => setEditingAttr({ ...editingAttr, defaultValue: n })}
                        placeholder={t('cpq.specifications.noDefault', 'No default')}
                      />
                    ) : editingAttr.attributeType === 'boolean' ? (
                      <select
                        value={editingAttr.defaultValue === true ? 'true' : editingAttr.defaultValue === false ? 'false' : ''}
                        onChange={(e) => setEditingAttr({ ...editingAttr, defaultValue: e.target.value === '' ? null : e.target.value === 'true' })}
                        className="w-full rounded-md border px-2 py-1.5 text-sm"
                      >
                        <option value="">{t('cpq.specifications.noDefault', 'No default')}</option>
                        <option value="true">{t('cpq.specifications.booleanTrue', 'True')}</option>
                        <option value="false">{t('cpq.specifications.booleanFalse', 'False')}</option>
                      </select>
                    ) : (editingAttr.attributeType === 'select' || editingAttr.attributeType === 'multi-select') ? (
                      <>
                        <select
                          multiple={editingAttr.attributeType === 'multi-select'}
                          value={
                            editingAttr.attributeType === 'multi-select'
                              ? (Array.isArray(editingAttr.defaultValue) ? editingAttr.defaultValue.map(String) : [])
                              : (editingAttr.defaultValue == null ? '' : String(editingAttr.defaultValue))
                          }
                          onChange={(e) => {
                            if (editingAttr.attributeType === 'multi-select') {
                              const vals = Array.from(e.target.selectedOptions).map((o) => o.value).filter((v) => v !== '')
                              setEditingAttr({ ...editingAttr, defaultValue: vals.length ? vals : null })
                            } else {
                              setEditingAttr({ ...editingAttr, defaultValue: e.target.value === '' ? null : e.target.value })
                            }
                          }}
                          className="w-full rounded-md border px-2 py-1.5 text-sm"
                        >
                          {/* `multiple` selects can't carry a placeholder row, so only the
                              single-select variant gets an explicit "No default" option. */}
                          {editingAttr.attributeType === 'select' && <option value="">{t('cpq.specifications.noDefault', 'No default')}</option>}
                          {editingOptions
                            .filter((o) => o.value.trim() !== '')
                            .map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label || o.value}
                              </option>
                            ))}
                        </select>
                        {editingAttr.attributeType === 'multi-select' && (
                          <p className="text-xs text-muted-foreground mt-1">
                            {t('cpq.specifications.multiSelectDefaultHint', 'Ctrl/Cmd-click to select several, or deselect all to clear the default.')}
                          </p>
                        )}
                      </>
                    ) : (
                      <input
                        type="text"
                        value={editingAttr.defaultValue == null ? '' : String(editingAttr.defaultValue)}
                        onChange={(e) => setEditingAttr({ ...editingAttr, defaultValue: e.target.value === '' ? null : e.target.value })}
                        placeholder={t('cpq.specifications.noDefault', 'No default')}
                        className="w-full rounded-md border px-2 py-1.5 text-sm"
                      />
                    )}
                  </div>
                )}
                {editingAttr.attributeType === 'reference' && (
                  <>
                    <div>
                      <label className="block text-xs font-medium mb-1">{t('cpq.specifications.attributes.fields.referenceEntity', 'Reference Entity')}</label>
                      <input type="text" value={editingAttr.referenceEntity ?? ''} onChange={(e) => setEditingAttr({ ...editingAttr, referenceEntity: e.target.value || null })} placeholder={t('cpq.specifications.attributes.fields.referenceEntityPlaceholder', 'e.g. CatalogProduct')} className="w-full rounded-md border px-2 py-1.5 text-sm" />
                    </div>
                  </>
                )}
                {(editingAttr.attributeType === 'select' || editingAttr.attributeType === 'multi-select') && (
                  <div className="col-span-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="block text-xs font-medium">{t('cpq.specifications.attributes.fields.options', 'Options')}</label>
                      <button
                        type="button"
                        onClick={() => setEditingOptions([...editingOptions, { value: '', label: '' }])}
                        className="text-xs text-primary hover:underline"
                      >
                        {t('cpq.specifications.attributes.addOption', '+ Add option')}
                      </button>
                    </div>
                    {editingOptions.length === 0 ? (
                      <div className="text-xs text-muted-foreground py-2">{t('cpq.specifications.attributes.noOptions', 'No options defined. Click "Add option" to start.')}</div>
                    ) : (
                      <div className="space-y-1.5">
                        {editingOptions.map((opt, idx) => (
                          <div key={idx} className="flex items-center gap-2">
                            <input
                              type="text"
                              value={opt.value}
                              onChange={(e) => {
                                const next = [...editingOptions]
                                next[idx] = { ...next[idx], value: e.target.value }
                                setEditingOptions(next)
                              }}
                              placeholder={t('cpq.specifications.attributes.optionValuePlaceholder', 'Value (e.g. aws)')}
                              className="flex-1 rounded-md border px-2 py-1.5 text-sm"
                            />
                            <input
                              type="text"
                              value={opt.label}
                              onChange={(e) => {
                                const next = [...editingOptions]
                                next[idx] = { ...next[idx], label: e.target.value }
                                setEditingOptions(next)
                              }}
                              placeholder={t('cpq.specifications.attributes.optionLabelPlaceholder', 'Label (e.g. Amazon Web Services)')}
                              className="flex-1 rounded-md border px-2 py-1.5 text-sm"
                            />
                            <button
                              type="button"
                              onClick={() => setEditingOptions(editingOptions.filter((_, i) => i !== idx))}
                              className="text-destructive hover:text-destructive/80 text-sm px-1"
                              title={t('cpq.specifications.attributes.removeOption', 'Remove')}
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                <div className="col-span-3 space-y-2">
                  <label className="flex items-center gap-1.5 text-xs font-medium">
                    <input
                      type="checkbox"
                      checked={dependsOnEnabled}
                      onChange={(e) => setDependsOnEnabled(e.target.checked)}
                      className="rounded border"
                    />
                    {t('cpq.specifications.attributes.dependsOn.enable', 'Depends on another attribute')}
                  </label>
                  {dependsOnEnabled && (() => {
                    const parentAttr = attributes.find((a) => a.code === dependsOnAttrCode)
                    return (
                      <div className="space-y-3">
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <label className="block text-xs font-medium mb-1">{t('cpq.specifications.attributes.dependsOn.parentAttribute', 'Parent Attribute Code')}</label>
                            <select
                              value={dependsOnAttrCode}
                              onChange={(e) => {
                                setDependsOnAttrCode(e.target.value)
                                // Parent changed — `when` values that referenced the old
                                // parent's options no longer make sense, but clearing them
                                // would silently destroy user work. Leave them as text; the
                                // RuleRow will fall back to free-text input when the new
                                // parent doesn't have enumerated options.
                              }}
                              className="w-full rounded-md border px-2 py-1.5 text-sm"
                            >
                              <option value="">{t('cpq.specifications.attributes.dependsOn.selectAttribute', 'Select attribute...')}</option>
                              {attributes.filter((a) => editingAttr && a.code !== editingAttr.code).map((a) => (
                                <option key={a.code} value={a.code}>{a.name} ({a.code})</option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block text-xs font-medium mb-1">{t('cpq.specifications.attributes.dependsOn.effect', 'Effect')}</label>
                            <select
                              value={dependsOnEffect}
                              onChange={(e) => {
                                const next = e.target.value as DependsOnEffect
                                setDependsOnEffect(next)
                                // `then` shape differs per effect — drop existing rules so
                                // we never persist a mis-typed payload.
                                setDependsOnRules([])
                              }}
                              className="w-full rounded-md border px-2 py-1.5 text-sm"
                            >
                              <option value="filter_options">{t('cpq.specifications.attributes.dependsOn.effects.filterOptions', 'Filter options')}</option>
                              <option value="set_value">{t('cpq.specifications.attributes.dependsOn.effects.setValue', 'Set value')}</option>
                              <option value="toggle_required">{t('cpq.specifications.attributes.dependsOn.effects.toggleRequired', 'Toggle required')}</option>
                            </select>
                          </div>
                        </div>
                        <div>
                          <label className="block text-xs font-medium mb-2">{t('cpq.specifications.attributes.dependsOn.rules', 'Rules')}</label>
                          <DependsOnRulesEditor
                            effect={dependsOnEffect}
                            rules={dependsOnRules}
                            onChange={setDependsOnRules}
                            parentOptions={parentAttr?.options ?? null}
                            childOptions={editingOptions.length > 0 ? editingOptions : null}
                          />
                        </div>
                      </div>
                    )
                  })()}
                </div>
                <div className="flex items-end gap-4">
                  <label className="flex items-center gap-1.5 text-sm">
                    <input type="checkbox" checked={editingAttr.isRequired} onChange={(e) => setEditingAttr({ ...editingAttr, isRequired: e.target.checked })} className="rounded border" />
                    {t('cpq.specifications.attributes.fields.isRequired', 'Required')}
                  </label>
                  <label className="flex items-center gap-1.5 text-sm">
                    <input type="checkbox" checked={editingAttr.isActive} onChange={(e) => setEditingAttr({ ...editingAttr, isActive: e.target.checked })} className="rounded border" />
                    {t('cpq.common.active', 'Active')}
                  </label>
                  {editingAttr.resolutionTime === 'fulfillment_time' && (
                    <>
                      <label className="flex items-center gap-1.5 text-sm" title={t('cpq.specifications.attributes.fields.isUniqueHint', 'A value can be installed on one live device of the organization at a time, for example a serial number')}>
                        <input type="checkbox" checked={editingAttr.isUnique === true} onChange={(e) => setEditingAttr({ ...editingAttr, isUnique: e.target.checked })} className="rounded border" data-testid="cpq-attribute-is-unique" />
                        {t('cpq.specifications.attributes.fields.isUnique', 'Unique')}
                      </label>
                      <label className="flex items-center gap-1.5 text-sm" title={t('cpq.specifications.attributes.fields.isSearchableHint', 'Devices can be found by this value in the asset list search')}>
                        <input type="checkbox" checked={editingAttr.isSearchable === true} onChange={(e) => setEditingAttr({ ...editingAttr, isSearchable: e.target.checked })} className="rounded border" data-testid="cpq-attribute-is-searchable" />
                        {t('cpq.specifications.attributes.fields.isSearchable', 'Searchable')}
                      </label>
                    </>
                  )}
                </div>
              </div>
              <div className="flex gap-2">
                <button onClick={saveAttribute} disabled={saving} className="inline-flex items-center rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
                  {saving ? t('cpq.common.saving', 'Saving...') : t('cpq.common.save', 'Save')}
                </button>
                <button onClick={() => setEditingAttr(null)} className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted">{t('cpq.common.cancel', 'Cancel')}</button>
              </div>
            </div>
          )}

          {attributes.length === 0 ? (
            <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
              {t('cpq.specifications.attributes.empty', 'No attributes defined. Add design-time and run-time attributes for this specification.')}
            </div>
          ) : (
            <div className="rounded-lg border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.attributes.columns.code', 'Code')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.attributes.columns.name', 'Name')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.attributes.columns.type', 'Type')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.attributes.columns.resolution', 'Resolution')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.attributes.columns.options', 'Options')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.attributes.columns.required', 'Required')}</th>
                    <th className="px-4 py-3 text-right font-medium">{t('cpq.specifications.attributes.columns.actions', 'Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {attributes.map((attr) => (
                    <tr key={attr.id} className="border-b">
                      <td className="px-4 py-3 font-mono text-xs">{attr.code}</td>
                      <td className="px-4 py-3">{attr.name}</td>
                      <td className="px-4 py-3">{attr.attributeType}</td>
                      <td className="px-4 py-3">
                        <Tag variant={attr.resolutionTime === 'design_time' ? 'info' : attr.resolutionTime === 'fulfillment_time' ? 'warning' : 'neutral'} className="px-2 text-xs">
                          {attr.resolutionTime === 'design_time'
                            ? t('cpq.specifications.attributes.resolutionShort.design', 'design')
                            : attr.resolutionTime === 'fulfillment_time'
                              ? t('cpq.specifications.attributes.resolutionShort.fulfillment', 'installation')
                              : t('cpq.specifications.attributes.resolutionShort.run', 'run')}
                        </Tag>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{attr.options ? t('cpq.specifications.attributes.optionsCount', '{count} options', { count: attr.options.length }) : '—'}</td>
                      <td className="px-4 py-3">{attr.isRequired ? t('cpq.common.yes', 'Yes') : t('cpq.common.no', 'No')}</td>
                      <td className="px-4 py-3 text-right">
                        <button onClick={() => startEditAttr(attr)} className="text-xs text-primary hover:underline mr-2">{t('cpq.common.edit', 'Edit')}</button>
                        <button onClick={() => deleteAttribute(attr.id)} className="text-xs text-destructive hover:underline">{t('cpq.common.delete', 'Delete')}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ─── Offerings Tab ──────────────────────────────────────── */}
      {tab === 'offerings' && !isNew && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              onClick={() => startEditOffering()}
              className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              {t('cpq.specifications.addOffering', 'Add Offering')}
            </button>
          </div>

          {editingOffering && (
            <div className="rounded-lg border bg-card p-4 space-y-3">
              <h3 className="font-medium text-sm">
                {editingOffering.id ? t('cpq.specifications.offerings.form.editTitle', 'Edit Offering') : t('cpq.specifications.offerings.form.newTitle', 'New Offering')}
              </h3>
              <div className="grid grid-cols-5 gap-3">
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.offerings.fields.code', 'Code')}</label>
                  <input type="text" value={editingOffering.code} onChange={(e) => setEditingOffering({ ...editingOffering, code: e.target.value })} placeholder={t('cpq.specifications.offerings.fields.codePlaceholder', 'e.g. gix-cloud-connect-aws')} className="w-full rounded-md border px-2 py-1.5 text-sm" />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.offerings.fields.name', 'Name')}</label>
                  <input type="text" value={editingOffering.name} onChange={(e) => setEditingOffering({ ...editingOffering, name: e.target.value })} className="w-full rounded-md border px-2 py-1.5 text-sm" />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.offerings.fields.lifecycleStatus', 'Lifecycle Status')}</label>
                  <select value={editingOffering.lifecycleStatus} onChange={(e) => setEditingOffering({ ...editingOffering, lifecycleStatus: e.target.value })} className="w-full rounded-md border px-2 py-1.5 text-sm">
                    <option value="draft">{t('cpq.offerings.lifecycle.draft', 'Draft')}</option>
                    <option value="active">{t('cpq.offerings.lifecycle.active', 'Active')}</option>
                    <option value="deprecated">{t('cpq.offerings.lifecycle.deprecated', 'Deprecated')}</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.offerings.fields.isActive', 'Is Active?')}</label>
                  <div className="flex items-center h-[30px]">
                    <input type="checkbox" checked={editingOffering.isActive} onChange={(e) => setEditingOffering({ ...editingOffering, isActive: e.target.checked })} className="rounded border" />
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.offerings.fields.isSellable', 'Sellable on its own?')}</label>
                  <div className="flex items-center h-[30px]">
                    <input type="checkbox" checked={editingOffering.isSellable ?? true} onChange={(e) => setEditingOffering({ ...editingOffering, isSellable: e.target.checked })} className="rounded border" />
                  </div>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">{t('cpq.specifications.offerings.fields.description', 'Description')}</label>
                <input type="text" value={editingOffering.description ?? ''} onChange={(e) => setEditingOffering({ ...editingOffering, description: e.target.value || null })} className="w-full rounded-md border px-2 py-1.5 text-sm" />
              </div>
              {designTimeAttrs.length > 0 ? (
                <div className="space-y-3">
                  <label className="block text-xs font-medium">{t('cpq.specifications.offerings.fields.designTimeValues', 'Design-Time Values')}</label>
                  <DesignTimeValuesEditor
                    attributes={designTimeAttrs}
                    values={editingDtValues}
                    onChange={setEditingDtValues}
                    specId={isNew ? null : specId}
                  />
                </div>
              ) : (
                <div className="text-xs text-muted-foreground py-1">
                  {t('cpq.specifications.offerings.noDesignTimeAttributes', 'No design-time attributes defined on this specification. All attributes are run-time.')}
                </div>
              )}
              <div className="flex gap-2">
                <button onClick={saveOffering} disabled={saving} className="inline-flex items-center rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
                  {saving ? t('cpq.common.saving', 'Saving...') : t('cpq.common.save', 'Save')}
                </button>
                <button onClick={() => setEditingOffering(null)} className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted">{t('cpq.common.cancel', 'Cancel')}</button>
              </div>
            </div>
          )}

          {offerings.length === 0 ? (
            <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
              {t('cpq.specifications.offerings.empty', 'No offerings created. An offering is a sellable instance of this specification with fixed design-time values and attached charges.')}
            </div>
          ) : (
            <div className="rounded-lg border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="px-3 py-3 text-left font-medium">{t('cpq.specifications.offerings.columns.code', 'Code')}</th>
                    <th className="px-3 py-3 text-left font-medium">{t('cpq.specifications.offerings.columns.name', 'Name')}</th>
                    <th className="px-3 py-3 text-left font-medium">{t('cpq.specifications.offerings.columns.status', 'Status')}</th>
                    <th className="px-3 py-3 text-left font-medium">{t('cpq.specifications.offerings.columns.designTimeValues', 'Design-Time Values')}</th>
                    <th className="px-3 py-3 text-right font-medium">{t('cpq.specifications.offerings.columns.actions', 'Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {offerings.map((o) => (
                    <tr
                      key={o.id}
                      onClick={() => router.push(`/backend/cpq/offerings/${o.id}`)}
                      className="border-b cursor-pointer hover:bg-muted/30 transition-colors"
                    >
                      <td className="px-3 py-3 font-mono text-xs">{o.code}</td>
                      <td className="px-3 py-3 font-medium">{o.name}</td>
                      <td className="px-3 py-3">
                        <Tag variant={lifecycleStatusMap[o.lifecycleStatus as LifecycleStatus] ?? 'neutral'} dot>
                          {offeringLifecycleLabel(t, o.lifecycleStatus)}
                        </Tag>
                      </td>
                      <td className="px-3 py-3 text-muted-foreground text-xs">
                        {Object.keys(o.designTimeValues).length > 0
                          ? Object.entries(o.designTimeValues)
                              .map(([code, v]) => {
                                // Display rule: attribute names and option labels, not codes.
                                const attr = attributes.find((a) => a.code === code)
                                if (!attr) return `${code}: ${toValueList(v).join(', ') || String(v)}`
                                return `${attr.name}: ${formatDesignTimeValue(attr, v, attr.options ?? [], yesNoLabels)}`
                              })
                              .join('; ')
                          : '—'}
                      </td>
                      <td className="px-3 py-3 text-right">
                        <button onClick={(e) => { e.stopPropagation(); startEditOffering(o) }} className="text-xs text-primary hover:underline mr-2">{t('cpq.common.edit', 'Edit')}</button>
                        <button onClick={(e) => { e.stopPropagation(); deleteOffering(o.id) }} className="text-xs text-destructive hover:underline">{t('cpq.common.delete', 'Delete')}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ─── Relationships Tab ──────────────────────────────────── */}
      {tab === 'relationships' && !isNew && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              onClick={() => startEditRel()}
              className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              {t('cpq.specifications.addRelationship', 'Add Relationship')}
            </button>
          </div>

          {editingRel && (
            <div className="rounded-lg border bg-card p-4 space-y-3">
              <h3 className="font-medium text-sm">
                {editingRel.id ? t('cpq.specifications.relationships.form.editTitle', 'Edit Relationship') : t('cpq.specifications.relationships.form.newTitle', 'New Relationship')}
              </h3>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.relationships.fields.type', 'Type')}</label>
                  <select value={editingRel.relationshipType} onChange={(e) => setEditingRel({ ...editingRel, relationshipType: e.target.value })} className="w-full rounded-md border px-2 py-1.5 text-sm">
                    <option value="parent_child">{t('cpq.specifications.relationships.type.parentChild', 'Parent / Child')}</option>
                    <option value="requires">{t('cpq.specifications.relationships.type.requires', 'Requires')}</option>
                    <option value="excludes">{t('cpq.specifications.relationships.type.excludes', 'Excludes')}</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">{t('cpq.specifications.relationships.fields.targetSpecification', 'Target Specification')}</label>
                  <select value={editingRel.targetSpecId} onChange={(e) => setEditingRel({ ...editingRel, targetSpecId: e.target.value })} className="w-full rounded-md border px-2 py-1.5 text-sm">
                    <option value="">{t('cpq.specifications.relationships.fields.selectTarget', 'Select...')}</option>
                    {allSpecs.filter((s) => s.id !== specId).map((s) => (
                      <option key={s.id} value={s.id}>{s.name} ({s.code})</option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-medium mb-1">{t('cpq.specifications.relationships.fields.min', 'Min')}</label>
                    <NumberInput
                      integer
                      min={0}
                      value={editingRel.cardinalityMin}
                      onChange={(n) => setEditingRel({ ...editingRel, cardinalityMin: n ?? 0 })}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">{t('cpq.specifications.relationships.fields.max', 'Max')}</label>
                    <NumberInput
                      integer
                      min={0}
                      value={editingRel.cardinalityMax}
                      onChange={(n) => setEditingRel({ ...editingRel, cardinalityMax: n })}
                      placeholder="∞"
                    />
                  </div>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">{t('cpq.specifications.relationships.fields.condition', 'Condition (JSON)')}</label>
                <textarea value={conditionJson} onChange={(e) => setConditionJson(e.target.value)} rows={3} className="w-full rounded-md border px-2 py-1.5 text-sm font-mono" placeholder={t('cpq.specifications.relationships.fields.conditionPlaceholder', 'null or {"attribute":"direction","operator":"in","value":["inbound"]}')} />
              </div>
              <div className="flex gap-2">
                <button onClick={saveRelationship} disabled={saving} className="inline-flex items-center rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50">
                  {saving ? t('cpq.common.saving', 'Saving...') : t('cpq.common.save', 'Save')}
                </button>
                <button onClick={() => setEditingRel(null)} className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted">{t('cpq.common.cancel', 'Cancel')}</button>
              </div>
            </div>
          )}

          {relationships.length === 0 ? (
            <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
              {t('cpq.specifications.relationships.empty', 'No relationships defined. Declare parent/child, requires, or excludes relationships with other specifications.')}
            </div>
          ) : (
            <div className="rounded-lg border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.relationships.columns.type', 'Type')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.relationships.columns.source', 'Source')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.relationships.columns.target', 'Target')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.relationships.columns.cardinality', 'Cardinality')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.relationships.columns.condition', 'Condition')}</th>
                    <th className="px-4 py-3 text-right font-medium">{t('cpq.specifications.relationships.columns.actions', 'Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {relationships.map((rel) => (
                    <tr key={rel.id} className="border-b">
                      <td className="px-4 py-3">
                        <Tag
                          variant={
                            rel.relationshipType === 'parent_child' ? 'brand' :
                            rel.relationshipType === 'requires' ? 'info' :
                            'error'
                          }
                        >
                          {rel.relationshipType}
                        </Tag>
                      </td>
                      <td className="px-4 py-3 text-sm">{getSpecName(rel.sourceSpecId)}</td>
                      <td className="px-4 py-3 text-sm">{getSpecName(rel.targetSpecId)}</td>
                      <td className="px-4 py-3 text-muted-foreground">{rel.cardinalityMin}..{rel.cardinalityMax ?? '∞'}</td>
                      <td className="px-4 py-3 text-muted-foreground text-xs">{rel.condition ? JSON.stringify(rel.condition) : '—'}</td>
                      <td className="px-4 py-3 text-right">
                        <button onClick={() => startEditRel(rel)} className="text-xs text-primary hover:underline mr-2">{t('cpq.common.edit', 'Edit')}</button>
                        <button onClick={() => deleteRelationship(rel.id)} className="text-xs text-destructive hover:underline">{t('cpq.common.delete', 'Delete')}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ─── Bundle Slots Tab ──────────────────────────────────── */}
      {tab === 'slots' && !isNew && form.specType === 'bundle' && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              onClick={() => setEditingSlot({ ...EMPTY_SLOT })}
              className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              {t('cpq.specifications.slots.add', '+ Add Slot')}
            </button>
          </div>

          {editingSlot && (
            <div className="rounded-lg border bg-card p-6 space-y-4">
              <h3 className="text-sm font-semibold">{editingSlot.id ? t('cpq.specifications.slots.form.editTitle', 'Edit Bundle Slot') : t('cpq.specifications.slots.form.newTitle', 'New Bundle Slot')}</h3>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1">{t('cpq.specifications.slots.fields.name', 'Name')}</label>
                  <input
                    type="text"
                    value={editingSlot.name}
                    onChange={(e) => setEditingSlot({ ...editingSlot, name: e.target.value })}
                    placeholder={t('cpq.specifications.slots.fields.namePlaceholder', 'e.g. Internet Component')}
                    className="w-full rounded-md border px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">{t('cpq.specifications.slots.fields.componentGroup', 'Component Group')}</label>
                  <input
                    type="text"
                    value={editingSlot.componentGroup}
                    onChange={(e) => setEditingSlot({ ...editingSlot, componentGroup: e.target.value })}
                    placeholder={t('cpq.specifications.slots.fields.componentGroupPlaceholder', 'e.g. internet, tv, phone')}
                    className="w-full rounded-md border px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">{t('cpq.specifications.slots.fields.targetSpecification', 'Target Specification')}</label>
                  <select
                    value={editingSlot.targetSpecId}
                    onChange={(e) => setEditingSlot({ ...editingSlot, targetSpecId: e.target.value })}
                    className="w-full rounded-md border px-3 py-2 text-sm"
                  >
                    <option value="">{t('cpq.specifications.slots.fields.selectSpecification', '— Select specification —')}</option>
                    {allSpecs.filter((s) => s.id !== specId).map((s) => (
                      <option key={s.id} value={s.id}>{s.name} ({s.code})</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">{t('cpq.specifications.slots.fields.sortOrder', 'Sort Order')}</label>
                  <NumberInput
                    integer
                    value={editingSlot.sortOrder}
                    onChange={(n) => setEditingSlot({ ...editingSlot, sortOrder: n ?? 0 })}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">{t('cpq.specifications.slots.fields.cardinalityMin', 'Cardinality Min')}</label>
                  <NumberInput
                    integer
                    min={0}
                    value={editingSlot.cardinalityMin}
                    onChange={(n) => setEditingSlot({ ...editingSlot, cardinalityMin: n ?? 0 })}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">{t('cpq.specifications.slots.fields.cardinalityMax', 'Cardinality Max')}</label>
                  <NumberInput
                    integer
                    min={0}
                    placeholder={t('cpq.specifications.slots.fields.cardinalityMaxPlaceholder', '∞ (unlimited)')}
                    value={editingSlot.cardinalityMax}
                    onChange={(n) => setEditingSlot({ ...editingSlot, cardinalityMax: n })}
                  />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">{t('cpq.specifications.slots.fields.description', 'Description')}</label>
                <textarea
                  value={editingSlot.description ?? ''}
                  onChange={(e) => setEditingSlot({ ...editingSlot, description: e.target.value })}
                  rows={2}
                  className="w-full rounded-md border px-3 py-2 text-sm"
                />
              </div>
              {editingSlot.id && (
                <div>
                  <label className="flex items-center gap-1.5 text-sm">
                    <input
                      type="checkbox"
                      checked={editingSlot.isActive}
                      onChange={(e) => setEditingSlot({ ...editingSlot, isActive: e.target.checked })}
                      className="rounded border"
                    />
                    {t('cpq.specifications.slots.fields.isActive', 'Active')}
                  </label>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('cpq.specifications.slots.fields.isActiveHelp', 'A switched-off slot takes no components and does not count for bundle completeness')}
                  </p>
                </div>
              )}
              <div className="flex gap-3">
                <button
                  onClick={async () => {
                    setSaving(true)
                    setError(null)
                    try {
                      const isEdit = !!editingSlot.id
                      const { isActive: slotActive, ...slotFields } = editingSlot
                      const payload = isEdit
                        ? { id: editingSlot.id, ...slotFields, isActive: slotActive, description: editingSlot.description || null }
                        : { specId, ...slotFields, description: editingSlot.description || null }
                      const res = await fetch('/api/cpq/bundle-slots', {
                        method: isEdit ? 'PUT' : 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                      })
                      if (!res.ok) {
                        setError(await catalogResponseErrorText(t, res, t('cpq.specifications.slots.error.save', 'Failed to save slot')))
                        return
                      }
                      setEditingSlot(null)
                      const slotsRes = await fetch(`/api/cpq/bundle-slots?specId=${specId}`)
                      if (slotsRes.ok) {
                        const d = await slotsRes.json()
                        setBundleSlots(d.items ?? [])
                      }
                    } catch {
                      setError(t('cpq.specifications.slots.error.save', 'Failed to save slot'))
                    } finally {
                      setSaving(false)
                    }
                  }}
                  disabled={saving || !editingSlot.name || !editingSlot.componentGroup || !editingSlot.targetSpecId}
                  className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {saving ? t('cpq.common.saving', 'Saving...') : (editingSlot.id ? t('cpq.specifications.slots.form.update', 'Update') : t('cpq.specifications.slots.form.create', 'Create'))}
                </button>
                <button
                  onClick={() => setEditingSlot(null)}
                  className="inline-flex items-center justify-center rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
                >
                  {t('cpq.common.cancel', 'Cancel')}
                </button>
              </div>
            </div>
          )}

          {bundleSlots.length === 0 && !editingSlot ? (
            <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
              {t('cpq.specifications.slots.empty', 'No bundle slots defined yet. Add slots to define what component specifications can fill this bundle.')}
            </div>
          ) : bundleSlots.length > 0 && (
            <div className="rounded-lg border overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.slots.columns.name', 'Name')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.slots.columns.group', 'Group')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.slots.columns.targetSpec', 'Target Spec')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.slots.columns.cardinality', 'Cardinality')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('cpq.specifications.slots.columns.order', 'Order')}</th>
                    <th className="px-4 py-3 text-right font-medium">{t('cpq.specifications.slots.columns.actions', 'Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {bundleSlots.map((slot) => (
                    <tr key={slot.id} className="border-b">
                      <td className="px-4 py-3 font-medium">
                        {slot.name}
                        {!slot.isActive && (
                          <Tag variant="neutral" className="ml-2">{t('cpq.common.inactive', 'Inactive')}</Tag>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <Tag variant="info">{slot.componentGroup}</Tag>
                      </td>
                      <td className="px-4 py-3 text-sm">
                        {slot.targetSpec ? (
                          <span>
                            {slot.targetSpec.name}
                            {slot.targetSpec.specType === 'bundle' && (
                              <Tag variant="brand" className="ml-1 px-1.5 text-[10px]">{t('cpq.specifications.slots.tag.bundle', 'bundle')}</Tag>
                            )}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">{t('cpq.specifications.slots.unknown', 'Unknown')}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{slot.cardinalityMin}..{slot.cardinalityMax ?? '∞'}</td>
                      <td className="px-4 py-3 text-muted-foreground">{slot.sortOrder}</td>
                      <td className="px-4 py-3 text-right">
                        <button
                          onClick={() => setEditingSlot({
                            id: slot.id,
                            targetSpecId: slot.targetSpecId,
                            componentGroup: slot.componentGroup,
                            name: slot.name,
                            description: slot.description ?? '',
                            cardinalityMin: slot.cardinalityMin,
                            cardinalityMax: slot.cardinalityMax,
                            sortOrder: slot.sortOrder,
                            isActive: slot.isActive,
                          })}
                          className="text-xs text-primary hover:underline mr-2"
                        >
                          {t('cpq.common.edit', 'Edit')}
                        </button>
                        <button
                          onClick={async () => {
                            if (!(await confirmDelete(t('cpq.specifications.slots.confirmDelete', 'Delete this bundle slot?')))) return
                            setError(null)
                            try {
                              const res = await fetch('/api/cpq/bundle-slots', {
                                method: 'DELETE',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ id: slot.id }),
                              })
                              if (res.ok) {
                                setBundleSlots((prev) => prev.filter((s) => s.id !== slot.id))
                              } else {
                                setError(await catalogResponseErrorText(t, res, t('cpq.specifications.slots.error.delete', 'Failed to delete slot')))
                              }
                            } catch {
                              setError(t('cpq.specifications.slots.error.delete', 'Failed to delete slot'))
                            }
                          }}
                          className="text-xs text-destructive hover:underline"
                        >
                          {t('cpq.common.delete', 'Delete')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
