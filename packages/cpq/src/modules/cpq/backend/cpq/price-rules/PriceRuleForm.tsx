"use client"
import * as React from 'react'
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
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { NumberInput } from '../../../components/NumberInput'
import { QUOTE_TYPE_CONTEXT_KEY, QUOTE_TYPE_CONTEXT_VALUES } from '../../../lib/pricingContext'

// ─── Shared types ────────────────────────────────────────────────

/**
 * Display labels for price-rule types, keyed by the persisted `ruleType`
 * value. Single translatable source shared by the list, the create form and
 * the detail page — call inside render with the component's `t`.
 */
export function buildRuleTypeLabels(t: TranslateFn): Record<string, string> {
  return {
    discount_percent: t('cpq.priceRules.ruleTypes.discountPercent', 'Discount %'),
    discount_absolute: t('cpq.priceRules.ruleTypes.discountAbsolute', 'Discount $'),
    surcharge_percent: t('cpq.priceRules.ruleTypes.surchargePercent', 'Surcharge %'),
    surcharge_absolute: t('cpq.priceRules.ruleTypes.surchargeAbsolute', 'Surcharge $'),
    price_override: t('cpq.priceRules.ruleTypes.priceOverride', 'Override'),
  }
}

export type PriceRuleApplicabilityCondition = {
  attribute?: string
  operator?: string
  value?: string
}

export type PriceRule = {
  id: string
  code: string
  name: string
  description: string | null
  productOfferingId: string | null
  productOfferingName: string | null
  ruleType: string
  value: number
  chargeCodeFilter: string | null
  chargeTypeFilter: string | null
  applicabilityCondition: Record<string, unknown> | null
  sortOrder: number
  isActive: boolean
  /** Price phases (D9): months of the subscription the rule prices; 1 → null = every month. */
  fromMonth?: number
  toMonth?: number | null
  /** Campaign dates (D10), `YYYY-MM-DD`. */
  validFrom?: string | null
  validUntil?: string | null
}

export type ProductOffering = { id: string; code: string; name: string }

export type PriceRuleFormData = {
  code: string
  name: string
  description: string
  productOfferingId: string
  ruleType: string
  value: string
  chargeCodeFilter: string
  chargeTypeFilter: string
  conditionAttribute: string
  conditionOperator: string
  conditionValue: string
  sortOrder: string
  isActive: boolean
  fromMonth: string
  toMonth: string
  validFrom: string
  validUntil: string
}

export const emptyPriceRuleForm: PriceRuleFormData = {
  code: '',
  name: '',
  description: '',
  productOfferingId: '',
  ruleType: 'discount_percent',
  value: '',
  chargeCodeFilter: '',
  chargeTypeFilter: '',
  conditionAttribute: '',
  conditionOperator: 'eq',
  conditionValue: '',
  sortOrder: '0',
  isActive: true,
  fromMonth: '',
  toMonth: '',
  validFrom: '',
  validUntil: '',
}

export function priceRuleToFormData(rule: PriceRule): PriceRuleFormData {
  const cond = rule.applicabilityCondition as PriceRuleApplicabilityCondition | null
  return {
    code: rule.code,
    name: rule.name,
    description: rule.description ?? '',
    productOfferingId: rule.productOfferingId ?? '',
    ruleType: rule.ruleType,
    value: String(rule.value),
    chargeCodeFilter: rule.chargeCodeFilter ?? '',
    chargeTypeFilter: rule.chargeTypeFilter ?? '',
    conditionAttribute: cond?.attribute ?? '',
    conditionOperator: cond?.operator ?? 'eq',
    conditionValue: cond?.value ?? '',
    sortOrder: String(rule.sortOrder),
    isActive: rule.isActive,
    fromMonth: rule.fromMonth && rule.fromMonth > 1 ? String(rule.fromMonth) : '',
    toMonth: rule.toMonth != null ? String(rule.toMonth) : '',
    validFrom: rule.validFrom ?? '',
    validUntil: rule.validUntil ?? '',
  }
}

export function priceRuleFormToPayload(form: PriceRuleFormData): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    code: form.code,
    name: form.name,
    ruleType: form.ruleType,
    value: Number(form.value),
    sortOrder: Number(form.sortOrder),
    isActive: form.isActive,
    productOfferingId: form.productOfferingId || null,
    // Always sent, so clearing a range or a campaign date on edit takes effect.
    fromMonth: form.fromMonth.trim() ? Number(form.fromMonth) : 1,
    toMonth: form.toMonth.trim() ? Number(form.toMonth) : null,
    validFrom: form.validFrom || null,
    validUntil: form.validUntil || null,
  }
  if (form.description) payload.description = form.description
  if (form.chargeCodeFilter) payload.chargeCodeFilter = form.chargeCodeFilter
  if (form.chargeTypeFilter) payload.chargeTypeFilter = form.chargeTypeFilter
  if (form.conditionAttribute) {
    payload.applicabilityCondition = {
      attribute: form.conditionAttribute,
      operator: form.conditionOperator || 'eq',
      value: form.conditionValue,
    }
  } else {
    payload.applicabilityCondition = null
  }
  return payload
}

// ─── Form component ──────────────────────────────────────────────

type PriceRuleFormProps = {
  editingId: string | null
  form: PriceRuleFormData
  onFormChange: (next: PriceRuleFormData) => void
  offerings: ProductOffering[]
  saving: boolean
  error: string | null
  onSave: () => void
  onCancel: () => void
}

export function PriceRuleForm({
  editingId,
  form,
  onFormChange,
  offerings,
  saving,
  error,
  onSave,
  onCancel,
}: PriceRuleFormProps) {
  const t = useT()
  const ruleTypeLabels = buildRuleTypeLabels(t)
  return (
    <div className="rounded-lg border bg-card p-6 space-y-4">
      <h2 className="text-lg font-semibold">{editingId ? t('cpq.priceRules.form.editTitle', 'Edit Rule') : t('cpq.priceRules.form.newTitle', 'New Rule')}</h2>
      {error && (
        <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</div>
      )}
      <div className="grid grid-cols-2 gap-4">
        <label className="space-y-1">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.code', 'Code')}</span>
          <Input
            value={form.code}
            onChange={(e) => onFormChange({ ...form, code: e.target.value })}
            disabled={!!editingId}
          />
        </label>
        <label className="space-y-1">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.name', 'Name')}</span>
          <Input
            value={form.name}
            onChange={(e) => onFormChange({ ...form, name: e.target.value })}
          />
        </label>
        <label className="space-y-1">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.ruleType', 'Rule Type')}</span>
          <Select
            value={form.ruleType}
            onValueChange={(value) => onFormChange({ ...form, ruleType: value })}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(ruleTypeLabels).map(([k, v]) => (
                <SelectItem key={k} value={k}>
                  {v}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label className="space-y-1">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.value', 'Value')}</span>
          <NumberInput
            value={form.value === '' ? null : Number(form.value)}
            onChange={(n) => onFormChange({ ...form, value: n == null ? '' : String(n) })}
          />
        </label>
        <label className="space-y-1">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.chargeTypeFilter', 'Charge Type Filter')}</span>
          <Select
            value={form.chargeTypeFilter || '__all__'}
            onValueChange={(value) =>
              onFormChange({ ...form, chargeTypeFilter: value === '__all__' ? '' : value })
            }
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">{t('cpq.priceRules.form.allChargeTypes', 'All charge types')}</SelectItem>
              <SelectItem value="nrc">{t('cpq.priceRules.form.nrcOnly', 'NRC only')}</SelectItem>
              <SelectItem value="mrc">{t('cpq.priceRules.form.mrcOnly', 'MRC only')}</SelectItem>
              <SelectItem value="usage">{t('cpq.priceRules.form.usageOnly', 'Usage only')}</SelectItem>
            </SelectContent>
          </Select>
        </label>
        <label className="space-y-1">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.chargeCodeFilter', 'Charge Code Filter')}</span>
          <Input
            placeholder={t('cpq.priceRules.form.chargeCodeFilterPlaceholder', 'e.g. setup_fee (leave empty for all)')}
            value={form.chargeCodeFilter}
            onChange={(e) => onFormChange({ ...form, chargeCodeFilter: e.target.value })}
          />
        </label>
        <label className="space-y-1">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.sortOrder', 'Sort Order')}</span>
          <NumberInput
            integer
            value={form.sortOrder === '' ? null : Number(form.sortOrder)}
            onChange={(n) => onFormChange({ ...form, sortOrder: n == null ? '' : String(n) })}
          />
        </label>
        <label className="space-y-1">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.description', 'Description')}</span>
          <Input
            placeholder={t('cpq.priceRules.form.descriptionPlaceholder', 'Optional')}
            value={form.description}
            onChange={(e) => onFormChange({ ...form, description: e.target.value })}
          />
        </label>
        <label className="space-y-1 col-span-2">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.productOffering', 'Product Offering')}</span>
          <Select
            value={form.productOfferingId || '__global__'}
            onValueChange={(value) =>
              onFormChange({ ...form, productOfferingId: value === '__global__' ? '' : value })
            }
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__global__">{t('cpq.priceRules.form.globalAllProducts', 'Global (all products)')}</SelectItem>
              {offerings.map((o) => (
                <SelectItem key={o.id} value={o.id}>
                  {o.name} ({o.code})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="text-xs text-muted-foreground">
            {t('cpq.priceRules.form.productOfferingHint', 'Leave as "Global" to apply to all products, or select a specific offering')}
          </span>
        </label>
        <div className="col-span-2 space-y-1" data-testid="cpq-price-rule-phase">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.phase', 'Price phase (months)')}</span>
          <span className="ml-2 text-xs text-muted-foreground">
            {t('cpq.priceRules.form.phaseHint', '(optional: e.g. 1 to 1 = first month free; empty = every month; recurring charges only)')}
          </span>
          <div className="grid grid-cols-2 gap-2">
            <NumberInput integer placeholder={t('cpq.priceRules.form.fromMonth', 'From month (1)')}
              value={form.fromMonth === '' ? null : Number(form.fromMonth)}
              onChange={(n) => onFormChange({ ...form, fromMonth: n == null ? '' : String(n) })} />
            <NumberInput integer placeholder={t('cpq.priceRules.form.toMonth', 'To month (to the end)')}
              value={form.toMonth === '' ? null : Number(form.toMonth)}
              onChange={(n) => onFormChange({ ...form, toMonth: n == null ? '' : String(n) })} />
          </div>
        </div>
        <div className="col-span-2 space-y-1" data-testid="cpq-price-rule-campaign">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.campaign', 'Campaign dates')}</span>
          <span className="ml-2 text-xs text-muted-foreground">
            {t('cpq.priceRules.form.campaignHint', '(optional: quotes priced in these dates get the rule; a priced quote keeps it after the end)')}
          </span>
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-xs">{t('cpq.priceRules.form.validFrom', 'Valid from')}</span>
              <Input type="date" value={form.validFrom} onChange={(e) => onFormChange({ ...form, validFrom: e.target.value })} />
            </label>
            <label className="space-y-1">
              <span className="text-xs">{t('cpq.priceRules.form.validUntil', 'Valid until')}</span>
              <Input type="date" value={form.validUntil} onChange={(e) => onFormChange({ ...form, validUntil: e.target.value })} />
            </label>
          </div>
        </div>
        <div className="col-span-2 space-y-1">
          <span className="text-sm font-medium">{t('cpq.priceRules.form.applicabilityCondition', 'Applicability Condition')}</span>
          <span className="ml-2 text-xs text-muted-foreground">
            {t('cpq.priceRules.form.applicabilityConditionHint', '(optional — only apply when a product attribute matches)')}
          </span>
          <div className="grid grid-cols-3 gap-2">
            <Input
              placeholder={t('cpq.priceRules.form.conditionAttributePlaceholder', 'Attribute (e.g. port_size)')}
              value={form.conditionAttribute}
              onChange={(e) => onFormChange({ ...form, conditionAttribute: e.target.value })}
            />
            <Select
              value={form.conditionOperator}
              onValueChange={(value) => onFormChange({ ...form, conditionOperator: value })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="eq">{t('cpq.priceRules.form.operatorEq', 'equals (=)')}</SelectItem>
                <SelectItem value="neq">{t('cpq.priceRules.form.operatorNeq', 'not equals (≠)')}</SelectItem>
              </SelectContent>
            </Select>
            <Input
              placeholder={t('cpq.priceRules.form.conditionValuePlaceholder', 'Value (e.g. 100G)')}
              value={form.conditionValue}
              onChange={(e) => onFormChange({ ...form, conditionValue: e.target.value })}
            />
          </div>
          <p className="text-xs text-muted-foreground" data-testid="cpq-price-rule-quote-type-hint">
            {t(
              'cpq.priceRules.form.quoteTypeConditionHint',
              'The attribute {key} holds the quote type: {values}. Example: {key} not equals new applies the rule to amend, renew and cancel quotes only.',
              { key: QUOTE_TYPE_CONTEXT_KEY, values: QUOTE_TYPE_CONTEXT_VALUES.join(', ') },
            )}
          </p>
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={form.isActive}
          onCheckedChange={(checked) => onFormChange({ ...form, isActive: checked === true })}
        />
        {t('cpq.common.active', 'Active')}
      </label>
      <div className="flex gap-2">
        <Button type="button" onClick={onSave} disabled={saving}>
          {saving
            ? t('cpq.common.saving', 'Saving...')
            : editingId
              ? t('cpq.priceRules.form.update', 'Update')
              : t('cpq.priceRules.form.create', 'Create')}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          {t('cpq.common.cancel', 'Cancel')}
        </Button>
      </div>
    </div>
  )
}
