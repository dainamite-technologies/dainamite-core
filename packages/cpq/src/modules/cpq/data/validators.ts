import { z } from 'zod'
import { normalizeChargePricing } from './charge-pricing'
import { CHARGE_BILLING_PERIOD_MAX_INTERVAL, CHARGE_BILLING_PERIOD_UNITS, isSupportedBillingPeriod } from '../lib/chargeBillingPeriod'
import { MAX_PHASE_MONTH } from '../lib/priceSchedule'
import { STATUS_REASON_CODE_PATTERN } from '../lib/statusSchedule'
import { invalidWizardStepTypeMessage, isValidWizardStepType } from '../lib/wizardStepType'
import { CPQ_STATUSES, INVENTORY_SUBSCRIPTION_STATUSES, STATUS_CHARGE_BEHAVIORS, SUBSCRIPTION_STATUS_ACTIONS } from '../services/types'

/**
 * Update schemas must not inject defaults. `.partial()` keeps `.default()`
 * wrappers, so a PUT that sends `{ id, isActive }` got every defaulted field
 * (sortOrder, offeringType, lifecycleStatus, ...) filled in and the route
 * silently overwrote the stored values. This strips the top-level defaults
 * before making every field optional. `.extend` keeps the object's
 * unknown-key policy.
 */
export function partialWithoutDefaults<Shape extends z.ZodRawShape>(
  schema: z.ZodObject<Shape>,
): ReturnType<z.ZodObject<Shape>['partial']> {
  const overrides: Record<string, z.ZodType> = {}
  for (const [key, field] of Object.entries(schema.shape)) {
    if (field instanceof z.ZodDefault) overrides[key] = field.unwrap() as z.ZodType
  }
  return schema.extend(overrides).partial() as unknown as ReturnType<z.ZodObject<Shape>['partial']>
}

// ─── Product Specification ───────────────────────────────────────

export const cpqProductSpecificationCreateSchema = z.object({
  productId: z.string().uuid().optional(),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  specType: z.enum(['simple', 'bundle']).optional().default('simple'),
  isAssetizable: z.boolean().optional().default(false),
  // #133: pre-fills `isSellable` on new offerings of this spec; never enforced.
  defaultOfferingSellable: z.boolean().optional().default(true),
  // `retired` was merged into `deprecated` — see migration
  // `<timestamp>-merge-spec-retired-into-deprecated.ts`. Offerings still have
  // four states because the user-facing semantics there are different
  // (a retired offering can't be re-sold; a deprecated one can but is
  // discouraged).
  lifecycleStatus: z.enum(['draft', 'active', 'deprecated']).optional().default('draft'),
  version: z.number().int().optional().default(1),
  effectiveFrom: z.string().datetime().nullish(),
  effectiveTo: z.string().datetime().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  isActive: z.boolean().optional().default(true),
})

export const cpqProductSpecificationUpdateSchema = partialWithoutDefaults(cpqProductSpecificationCreateSchema).extend({
  id: z.string().uuid(),
})

// ─── Product Offering ────────────────────────────────────────────

export const cpqProductOfferingCreateSchema = z.object({
  specId: z.string().uuid(),
  catalogOfferId: z.string().uuid().nullish(),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  // No default: when omitted, the create route derives it from the
  // specification's `specType` (V-OFF-7 — the two must match).
  offeringType: z.enum(['simple', 'bundle']).optional(),
  designTimeValues: z.record(z.string(), z.unknown()).optional().default({}),
  // `retired` was merged into `deprecated` — see migration
  // `<timestamp>-merge-offering-retired-into-deprecated.ts`. Aligned with
  // specifications: a single 3-state lifecycle keeps the UX uniform.
  lifecycleStatus: z.enum(['draft', 'active', 'deprecated']).optional().default('draft'),
  // #133 (TMF620 `isSellable`). No default: when omitted, the create route takes
  // the specification's `defaultOfferingSellable`.
  isSellable: z.boolean().optional(),
  effectiveFrom: z.string().datetime().nullish(),
  effectiveTo: z.string().datetime().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  isActive: z.boolean().optional().default(true),
})

export const cpqProductOfferingUpdateSchema = partialWithoutDefaults(cpqProductOfferingCreateSchema).extend({
  id: z.string().uuid(),
})

// ─── Bundle Slot ─────────────────────────────────────────────────

export const cpqBundleSlotCreateSchema = z.object({
  specId: z.string().uuid(),
  targetSpecId: z.string().uuid(),
  componentGroup: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  cardinalityMin: z.number().int().min(0).optional().default(0),
  cardinalityMax: z.number().int().min(0).nullish(),
  sortOrder: z.number().int().optional().default(0),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})

export const cpqBundleSlotUpdateSchema = z.object({
  id: z.string().uuid(),
  componentGroup: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  description: z.string().nullish(),
  cardinalityMin: z.number().int().min(0).optional(),
  cardinalityMax: z.number().int().min(0).nullish(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})

// ─── Offering Component ─────────────────────────────────────────

export const cpqOfferingComponentCreateSchema = z.object({
  offeringId: z.string().uuid(),
  slotId: z.string().uuid(),
  childOfferingId: z.string().uuid(),
  isDefault: z.boolean().optional().default(false),
  sortOrder: z.number().int().optional().default(0),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})

export const cpqOfferingComponentUpdateSchema = z.object({
  id: z.string().uuid(),
  isDefault: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})

// ─── Product Relationship ────────────────────────────────────────

export const cpqProductRelationshipCreateSchema = z.object({
  sourceSpecId: z.string().uuid(),
  targetSpecId: z.string().uuid(),
  relationshipType: z.enum(['parent_child', 'requires', 'excludes']),
  cardinalityMin: z.number().int().optional().default(0),
  cardinalityMax: z.number().int().nullish(),
  condition: z.record(z.string(), z.unknown()).nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  isActive: z.boolean().optional().default(true),
})

export const cpqProductRelationshipUpdateSchema = partialWithoutDefaults(cpqProductRelationshipCreateSchema).extend({
  id: z.string().uuid(),
})

// ─── Product Attribute ───────────────────────────────────────────

export const cpqProductAttributeCreateSchema = z.object({
  productId: z.string().uuid().optional(),
  specId: z.string().uuid().nullish(),
  code: z.string().min(1),
  name: z.string().min(1),
  attributeType: z.enum(['enum', 'number', 'text', 'boolean', 'select', 'multi-select', 'reference']),
  // `fulfillment_time` (spec 2026-12-10 UC-C2, rule 6): captured on the asset
  // at installation, never asked at sale; assetizable specifications only.
  resolutionTime: z.enum(['design_time', 'run_time', 'fulfillment_time']).optional().default('run_time'),
  options: z.array(z.object({ value: z.string(), label: z.string() })).nullish(),
  constraints: z.record(z.string(), z.unknown()).nullish(),
  referenceEntity: z.string().nullish(),
  referenceFilter: z.record(z.string(), z.unknown()).nullish(),
  dependsOn: z.record(z.string(), z.unknown()).nullish(),
  defaultValue: z.unknown().nullish(),
  helpText: z.string().nullish(),
  sortOrder: z.number().int().optional().default(0),
  isRequired: z.boolean().optional().default(true),
  // UC-C2, rule 9: fulfillment-time attributes of type text, number, select,
  // enum or reference only. No default: the column defaults to false.
  isUnique: z.boolean().optional()
    .describe('Fulfillment-time attributes only: a value may be held by one live asset of the organization at a time (for example a device serial).'),
  isSearchable: z.boolean().optional()
    .describe('Fulfillment-time attributes only: assets can be found by this value (asset list `search`, or `attributeKey` + `attributeValue`).'),
  isActive: z.boolean().optional().default(true),
})

export const cpqProductAttributeUpdateSchema = partialWithoutDefaults(cpqProductAttributeCreateSchema).extend({
  id: z.string().uuid(),
})

// `fixed` is a legacy alias for `flat` — older seeds (`demo_puffin`,
// `demo_gix`) emit it directly and ~30+ rows in prod use it. The pricing
// service treats them identically (fixedPrice + currencyCode, no table
// lookup). XD-297 splits the charge "shape" into two axes — chargeModel
// (flat | per_unit | volume | tiered) and pricingMethod (fixed | table).
// Input accepts either the new split OR a legacy combined pricingMethod
// (flat | per_unit | tiered); normalizeChargePricing() collapses both to a
// canonical {model, source} that the route persists.
const cpqChargeModelEnum = z.enum(['flat', 'per_unit', 'volume', 'tiered'])
// New sources (fixed | table) plus the legacy combined values for back-compat.
const cpqChargePricingMethodEnum = z.enum(['fixed', 'table', 'flat', 'tiered', 'per_unit'])

const requireField = (
  ctx: z.RefinementCtx,
  value: unknown,
  path: string,
  msg: string,
) => {
  if (value === undefined || value === null || value === '') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message: msg })
  }
}

const forbidField = (
  ctx: z.RefinementCtx,
  value: unknown,
  path: string,
  msg: string,
) => {
  if (value !== undefined && value !== null && value !== '') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message: msg })
  }
}

// Shared shape between create/update so the refinement logic stays in one
// place. Update is `.partial()` so its refinement runs only when fields
// are present.
const cpqProductChargeBase = z.object({
  productId: z.string().uuid().optional(),
  offeringId: z.string().uuid().nullish(),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  chargeType: z.enum(['nrc', 'mrc', 'usage']),
  chargeModel: cpqChargeModelEnum.optional(),
  pricingMethod: cpqChargePricingMethodEnum,
  pricingTableId: z.string().uuid().nullish(),
  priceColumnKey: z.string().nullish(),
  fixedPrice: z.union([z.string(), z.number().transform(String)]).nullish(),
  currencyCode: z.string().nullish(),
  quantityAttributeCode: z.string().nullish(),
  applicabilityCondition: z.record(z.string(), z.unknown()).nullish(),
  // D5 (spec 2026-11-26 line period): the price is per interval × unit.
  // No `.default()`: the column defaults to every 1 month.
  billingPeriodUnit: z.enum(CHARGE_BILLING_PERIOD_UNITS).optional()
    .describe('Unit of the billing period the price is for: month or year (default month).'),
  billingPeriodInterval: z.number().int().min(1).max(CHARGE_BILLING_PERIOD_MAX_INTERVAL).optional()
    .describe('Number of units per billing period, e.g. 1 with unit year = every 1 year (default 1). Billing supports up to every 24 months (or 36, 48, 60) or every 5 years.'),
  sortOrder: z.number().int().optional().default(0),
  isActive: z.boolean().optional().default(true),
})

// V-CHG-2: only a recurring (MRC) charge can have a period other than every
// 1 month; a one-time or usage price has no period.
// V-CHG-3 (review #1): the period must be one billing can bill (up to every 24
// months, whole years of months up to 60, or every 5 years). Checked here when
// the unit and the interval are both known (create, or an update sending both);
// the PUT route checks the stored charge merged with a partial update.
export const CHARGE_BILLING_PERIOD_LIMIT_MESSAGE =
  'V-CHG-3: billing supports a billing period of up to every 24 months (36, 48 or 60 months as whole years) or every 5 years'

const refineChargeBillingPeriod = (
  ctx: z.RefinementCtx,
  charge: { chargeType?: string; billingPeriodUnit?: string; billingPeriodInterval?: number },
  partial = false,
) => {
  const bothKnown = !partial || (charge.billingPeriodUnit !== undefined && charge.billingPeriodInterval !== undefined)
  if (bothKnown && !isSupportedBillingPeriod({ unit: charge.billingPeriodUnit ?? 'month', interval: charge.billingPeriodInterval ?? 1 })) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['billingPeriodInterval'],
      message: CHARGE_BILLING_PERIOD_LIMIT_MESSAGE,
    })
  }
  if (charge.chargeType === undefined || charge.chargeType === 'mrc') return
  const unit = charge.billingPeriodUnit ?? 'month'
  const interval = charge.billingPeriodInterval ?? 1
  if (unit !== 'month' || interval !== 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['billingPeriodUnit'],
      message: 'V-CHG-2: only a recurring (MRC) charge can have a billing period other than every 1 month',
    })
  }
}

// V-CHG-1: the (chargeModel × pricingMethod) combination must match the fields.
//  fixed  → fixedPrice + currencyCode required; table fields forbidden.
//           flat: no quantity attr; per_unit: quantity attr required.
//           volume / tiered + fixed is not a valid combination.
//  table  → pricingTableId + priceColumnKey required; fixedPrice forbidden.
//           flat: no quantity attr; per_unit / volume / tiered: quantity attr required.
const refineChargePricingShape = (
  ctx: z.RefinementCtx,
  charge: {
    chargeModel?: 'flat' | 'per_unit' | 'volume' | 'tiered'
    pricingMethod?: 'fixed' | 'table' | 'flat' | 'tiered' | 'per_unit'
    pricingTableId?: string | null
    priceColumnKey?: string | null
    fixedPrice?: string | null
    currencyCode?: string | null
    quantityAttributeCode?: string | null
  },
) => {
  if (charge.pricingMethod === undefined && charge.chargeModel === undefined) return
  const { model, source } = normalizeChargePricing(charge)

  if (source === 'fixed') {
    if (model === 'volume' || model === 'tiered') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pricingMethod'],
        message: `V-CHG-1: ${model} pricing requires Table Lookup, not a fixed price`,
      })
      return
    }
    requireField(ctx, charge.fixedPrice, 'fixedPrice', 'V-CHG-1: fixedPrice is required for a fixed price')
    requireField(ctx, charge.currencyCode, 'currencyCode', 'V-CHG-1: currencyCode is required for a fixed price')
    forbidField(ctx, charge.pricingTableId, 'pricingTableId', 'V-CHG-1: pricingTableId must be empty for a fixed price')
    forbidField(ctx, charge.priceColumnKey, 'priceColumnKey', 'V-CHG-1: priceColumnKey must be empty for a fixed price')
    if (model === 'per_unit') {
      requireField(ctx, charge.quantityAttributeCode, 'quantityAttributeCode', 'V-CHG-1: quantityAttributeCode is required for per-unit pricing')
    } else {
      forbidField(ctx, charge.quantityAttributeCode, 'quantityAttributeCode', 'V-CHG-1: quantityAttributeCode must be empty for a flat fixed price')
    }
    return
  }

  // source === 'table'
  requireField(ctx, charge.pricingTableId, 'pricingTableId', 'V-CHG-1: pricingTableId is required for table lookup')
  requireField(ctx, charge.priceColumnKey, 'priceColumnKey', 'V-CHG-1: priceColumnKey is required for table lookup')
  forbidField(ctx, charge.fixedPrice, 'fixedPrice', 'V-CHG-1: fixedPrice must be empty for table lookup — price comes from the table')
  if (model === 'flat') {
    forbidField(ctx, charge.quantityAttributeCode, 'quantityAttributeCode', 'V-CHG-1: quantityAttributeCode must be empty for a flat table price')
  } else {
    requireField(ctx, charge.quantityAttributeCode, 'quantityAttributeCode', `V-CHG-1: quantityAttributeCode is required for ${model} pricing`)
  }
}

export const cpqProductChargeCreateSchema = cpqProductChargeBase.superRefine((data, ctx) => {
  refineChargePricingShape(ctx, data)
  refineChargeBillingPeriod(ctx, data)
})

export const cpqProductChargeUpdateSchema = partialWithoutDefaults(cpqProductChargeBase).extend({
  id: z.string().uuid(),
}).superRefine((data, ctx) => {
  // Enforce shape whenever either pricing axis is being changed — a
  // chargeModel-only PATCH (e.g. flat → per_unit) still alters the required
  // fields, so it must validate rather than silently persist a broken charge.
  if (data.pricingMethod !== undefined || data.chargeModel !== undefined) {
    refineChargePricingShape(ctx, data)
  }
  refineChargeBillingPeriod(ctx, data, true)
})

// ─── Price Rule ──────────────────────────────────────────────────

const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')

export const cpqPriceRuleBaseSchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  productOfferingId: z.string().uuid().nullish(),
  ruleType: z.enum(['discount_percent', 'discount_absolute', 'surcharge_percent', 'surcharge_absolute', 'price_override']),
  value: z.number().min(0),
  chargeCodeFilter: z.string().nullish(),
  chargeTypeFilter: z.enum(['nrc', 'mrc', 'usage']).nullish(),
  applicabilityCondition: z.record(z.string(), z.unknown()).nullish(),
  sortOrder: z.number().int().optional().default(0),
  isActive: z.boolean().optional().default(true),
  // Price phases spec (D9): months of the subscription the rule prices (1-based,
  // inclusive). Omitted / 1 → null = every month (today). Recurring charges only.
  fromMonth: z.number().int().min(1).max(MAX_PHASE_MONTH).optional()
    .describe('First month of the subscription the rule prices (1 = from the start). With toMonth, the rule is a phase, e.g. 1-1 = "first month free". Recurring (MRC) charges only.'),
  toMonth: z.number().int().min(1).max(MAX_PHASE_MONTH).nullish()
    .describe('Last month the rule prices (inclusive); null = to the end of the subscription.'),
  // D10 campaign dates: the quotes priced inside them get the rule; a priced quote keeps it.
  validFrom: isoDateSchema.nullish().describe('Campaign start (YYYY-MM-DD, inclusive): quotes priced from this date get the rule.'),
  validUntil: isoDateSchema.nullish().describe('Campaign end (YYYY-MM-DD, inclusive). A quote priced before keeps the promotion after it.'),
})

type PriceRulePhaseFields = { fromMonth?: number; toMonth?: number | null; validFrom?: string | null; validUntil?: string | null; chargeTypeFilter?: string | null }
/** V-PR-PHASE: a month range is ordered and prices recurring charges; campaign dates are ordered. */
export function refinePriceRulePhase(ctx: z.RefinementCtx, data: PriceRulePhaseFields) {
  const from = data.fromMonth ?? 1
  if (data.toMonth != null && data.toMonth < from) {
    ctx.addIssue({ code: 'custom', path: ['toMonth'], message: 'PHASE_RANGE_INVALID' })
  }
  if ((from > 1 || data.toMonth != null) && data.chargeTypeFilter && data.chargeTypeFilter !== 'mrc') {
    ctx.addIssue({ code: 'custom', path: ['chargeTypeFilter'], message: 'PHASE_RECURRING_ONLY' })
  }
  if (data.validFrom && data.validUntil && data.validUntil < data.validFrom) {
    ctx.addIssue({ code: 'custom', path: ['validUntil'], message: 'CAMPAIGN_RANGE_INVALID' })
  }
}

export const cpqPriceRuleCreateSchema = cpqPriceRuleBaseSchema.superRefine((data, ctx) => refinePriceRulePhase(ctx, data))

export const cpqPriceRuleUpdateSchema = partialWithoutDefaults(cpqPriceRuleBaseSchema).extend({
  id: z.string().uuid(),
}).superRefine((data, ctx) => refinePriceRulePhase(ctx, data))

// ─── Pricing Table ───────────────────────────────────────────────

// V-PT-1: every dimension / price column needs a non-empty key + label,
// and keys must be unique within their list (charges reference them by
// key — duplicates would make lookup ambiguous).
const keyLabelItem = z.object({
  key: z.string().min(1, 'Key is required'),
  label: z.string().min(1, 'Label is required'),
})

const uniqueKeys = (label: string) =>
  (items: Array<{ key: string }>, ctx: z.RefinementCtx) => {
    const seen = new Set<string>()
    items.forEach((item, idx) => {
      if (seen.has(item.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [idx, 'key'],
          message: `V-PT-1: duplicate ${label} key "${item.key}"`,
        })
      }
      seen.add(item.key)
    })
  }

export const cpqPricingTableCreateSchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  dimensions: z.array(keyLabelItem).superRefine(uniqueKeys('dimension')),
  priceColumns: z.array(keyLabelItem).superRefine(uniqueKeys('price column')),
  currencyCodeList: z.array(z.string().min(1)).min(1),
  isActive: z.boolean().optional().default(true),
})

export const cpqPricingTableUpdateSchema = partialWithoutDefaults(cpqPricingTableCreateSchema).extend({
  id: z.string().uuid(),
})

export const cpqPricingTableEntryCreateSchema = z.object({
  pricingTableId: z.string().uuid(),
  dimensionValues: z.record(z.string(), z.string()),
  tierNumber: z.number().int().nullish(),
  rangeFrom: z.number().nullish(),
  rangeTo: z.number().nullish(),
  currencyCode: z.string().min(1).optional().default('USD'),
  prices: z.record(z.string(), z.number()),
  isActive: z.boolean().optional().default(true),
})

export const cpqPricingTableEntryUpdateSchema = partialWithoutDefaults(cpqPricingTableEntryCreateSchema).extend({
  id: z.string().uuid(),
})

// ─── Quoting v2 ─────────────────────────────────────────────────

export const cpqQuoteTypeEnum = z.enum(['new', 'amend', 'renew', 'cancel'])
export const cpqArcQuoteTypeEnum = z.enum(['amend', 'renew', 'cancel'])
export const cpqMergeActionEnum = z.enum(['standalone', 'absorb'])
export const cpqArcReasonCodeEnum = z.enum([
  'upgrade',
  'downgrade',
  'config-change',
  'price-adjustment',
  'term-extension',
  'term-reduction',
  'consolidation',
  'customer-request',
  'non-payment',
  'contract-breach',
  'other',
])

export const cpqCreateQuoteSchema = z.object({
  customerId: z.string().uuid(),
  quoteId: z.string().uuid().optional(),      // Link to existing SalesQuote
  dealId: z.string().uuid().optional(),
  currencyCode: z.string().min(1).optional(),
  quoteType: cpqQuoteTypeEnum.optional().default('new'),
  // Internal quote (spec 2026-12-15, C1): set by an order-entry flow that
  // prices through a quote the operator never sees. Create only: the update
  // schema does not accept it.
  internal: z.boolean().optional(),
})

// Server enforces the one-way rule (new → amend|renew|cancel only) in the
// service layer; the schema just shapes the body.
export const cpqUpdateQuoteSchema = z.object({
  quoteType: cpqQuoteTypeEnum.optional(),
})

const cpqPricePreviewItemSchema = z.object({
  offeringId: z.string().uuid().nullish(),
  productId: z.string().uuid().nullish(),
  configuration: z.record(z.string(), z.unknown()),
}).refine(
  (item) => item.offeringId || item.productId,
  { message: 'One of offeringId or productId is required' },
)

export const cpqPricePreviewSchema = z.object({
  includeWaterfall: z.boolean().optional().default(false),
  primaryItem: cpqPricePreviewItemSchema.nullish(),
  childItems: z.array(cpqPricePreviewItemSchema),
  currencyCode: z.string().min(1).optional(),
})

export const cpqAddQuoteItemSchema = z.object({
  offeringId: z.string().uuid().optional(),
  productId: z.string().uuid().optional(),
  configuration: z.record(z.string(), z.unknown()).default({}),
  quantity: z.number().int().min(1).optional().default(1),
  usageEstimates: z
    .array(
      z.object({
        chargeCode: z.string().min(1),
        estimatedQuantity: z.number().min(0),
      }),
    )
    .optional(),
  action: z.enum(['add', 'modify', 'cancel']).optional().default('add'),
  parentLineId: z.string().uuid().optional(),
  startDate: z.string().optional(),
  termMonths: z.number().int().min(1).optional(),
  endDate: z.string().optional(),
  // ARC (XD-250): per-line target sub for amend / renew (standalone) / cancel.
  targetSubscriptionId: z.string().uuid().nullish(),
  // ARC (XD-250): existing item being changed by cancel/modify lines.
  sourceSubscriptionItemId: z.string().uuid().nullish(),
  // #123: when the offering is a bundle, also add its default components
  // (recursively, capped at each slot group's cardinalityMax). Opt-in so
  // callers that post the children themselves get exactly what they send.
  expandBundleDefaults: z.boolean().optional(),
})

export const cpqUpdateQuoteItemSchema = z.object({
  configuration: z.record(z.string(), z.unknown()),
  quantity: z.number().int().min(1).optional(),
  usageEstimates: z
    .array(
      z.object({
        chargeCode: z.string().min(1),
        estimatedQuantity: z.number().min(0),
      }),
    )
    .optional(),
  startDate: z.string().optional(),
  termMonths: z.number().int().min(1).optional(),
  endDate: z.string().optional(),
  targetSubscriptionId: z.string().uuid().nullish(),
  sourceSubscriptionItemId: z.string().uuid().nullish(),
})

// ─── ARC (Amend / Renew / Cancel) — XD-250 ──────────────────────

/** A real calendar day as `YYYY-MM-DD` (no 2026-02-30). */
const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value), 'Expected a real calendar date')

const AMEND_EFFECTIVE_DATE_DESCRIPTION =
  'Amend only (spec 2026-12-10 dated fulfillment operations, UC-C5): the day the amendment takes effect, YYYY-MM-DD. ' +
  'Not before today (UTC, no backdating); a day after today needs allowFutureProcessingDates in the CPQ settings. ' +
  'Becomes the change log\'s effectiveAt and the cpq.subscription.amended event\'s effectiveDate. Omitted or null: the activation day, as before.'

export const cpqCreateQuoteFromSubscriptionSchema = z.object({
  subscriptionId: z.string().uuid(),
  type: cpqArcQuoteTypeEnum,
  renewTerm: z
    .object({
      newTermStart: z.string().min(1),
      newTermEnd: z.string().min(1),
      newTermMonths: z.number().int().min(1).optional(),
    })
    .optional(),
  effectiveDate: calendarDateSchema.nullish().describe(AMEND_EFFECTIVE_DATE_DESCRIPTION),
}).refine((body) => body.effectiveDate == null || body.type === 'amend', {
  message: 'effectiveDate is only allowed for type amend',
  path: ['effectiveDate'],
})

/** `POST /api/cpq/quotes/{quoteId}/amend-meta` (UC-C5): set or clear the amend effective date. */
export const cpqAmendMetaSchema = z.object({
  effectiveDate: calendarDateSchema.nullable().describe(AMEND_EFFECTIVE_DATE_DESCRIPTION),
})
export type CpqAmendMetaInput = z.infer<typeof cpqAmendMetaSchema>

export const cpqAttachTargetSubscriptionSchema = z.object({
  subscriptionId: z.string().uuid(),
  quoteType: cpqArcQuoteTypeEnum,
  mergeAction: cpqMergeActionEnum.optional(),
  newTermStart: z.string().min(1).optional(),
  newTermEnd: z.string().min(1).optional(),
  newTermMonths: z.number().int().min(1).optional(),
})

export const cpqUpdateTargetSubscriptionSchema = z.object({
  mergeAction: cpqMergeActionEnum.optional(),
  newTermStart: z.string().min(1).nullish(),
  newTermEnd: z.string().min(1).nullish(),
  newTermMonths: z.number().int().min(1).nullish(),
})

export const cpqCancelMetaSchema = z.object({
  reasonCode: cpqArcReasonCodeEnum,
  reasonText: z.string().nullish(),
  etfAmount: z
    .union([z.string(), z.number().transform(String)])
    .nullish(),
  etfCurrency: z.string().min(1).max(3).nullish(),
})

export const cpqMergeMetaSchema = z.object({
  newTermStart: z.string().min(1),
  newTermEnd: z.string().min(1),
  newTermMonths: z.number().int().min(1).optional(),
  newSubCode: z.string().min(1).nullish(),
  newSubName: z.string().min(1).nullish(),
})

export const cpqExpiringSubscriptionsQuerySchema = z.object({
  withinDays: z.coerce.number().int().min(1).max(365).optional().default(30),
  customerId: z.string().uuid().optional(),
  billingCycle: z.enum(['monthly', 'quarterly', 'annually']).optional(),
  // No default here: without it the service lists active and grace subscriptions.
  status: z.string().optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(50),
})

export const cpqChangeLogQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(50),
})

export const cpqRecalculateSchema = z.object({
  save: z.boolean(),
})

/**
 * `targetStatus` must be a known CPQ quote status (`CPQ_STATUSES`), so an
 * unknown value answers 400 Validation error before any transition logic
 * (it used to reach the service and answer 409).
 */
export const cpqTransitionStatusSchema = z.object({
  targetStatus: z.enum(CPQ_STATUSES),
})

export const cpqValidateRelationshipsSchema = z.object({
  offeringIds: z.array(z.string().uuid()),
  parentChildPairs: z
    .array(
      z.object({
        parentOfferingId: z.string().uuid(),
        childOfferingId: z.string().uuid(),
      }),
    )
    .optional()
})

// ─── Wizard ─────────────────────────────────────────────────────

const wizardTransitionConditionSchema = z.object({
  field: z.string().min(1),
  operator: z.enum(['eq', 'neq', 'gt', 'lt', 'gte', 'lte', 'exists', 'not_exists', 'in']),
  value: z.unknown().optional(),
})

const wizardTransitionSchema = z.object({
  targetStepId: z.string().min(1),
  condition: wizardTransitionConditionSchema.optional(),
  isDefault: z.boolean().optional(),
  label: z.string().optional(),
})

const wizardStepValidationSchema = z.object({
  field: z.string().min(1),
  operator: z.enum(['eq', 'neq', 'exists', 'not_exists']),
  value: z.unknown().optional(),
  message: z.string().min(1),
})

/**
 * A step as stored: any non-empty `type`. Used on update, where the service
 * lets a definition keep the legacy types it already stores (L17) and refuses
 * only new invalid ones (`newInvalidStepTypeIndexes`).
 */
const wizardStepDefinitionStoredSchema = z.object({
  stepId: z.string().min(1),
  type: z.string().min(1),
  title: z.string().min(1),
  description: z.string().nullish(),
  config: z.record(z.string(), z.unknown()).default({}),
  transitions: z.array(wizardTransitionSchema).default([]),
  isOptional: z.boolean().optional().default(false),
  validationRules: z.array(wizardStepValidationSchema).optional(),
})

/**
 * A step `type` must be one `defineWizardStepType` can register: letters,
 * digits, `_` and `-` (`lib/wizardStepType.ts`).
 */
export const wizardStepTypeSchema = z
  .string()
  .min(1)
  .refine((type) => isValidWizardStepType(type), { error: (issue) => invalidWizardStepTypeMessage(String(issue.input)) })

const wizardStepDefinitionSchema = wizardStepDefinitionStoredSchema.extend({ type: wizardStepTypeSchema })

const wizardApplicabilitySchema = z.object({
  specCodes: z.array(z.string()).optional(),
  offeringCodes: z.array(z.string()).optional(),
  customerSegments: z.array(z.string()).optional(),
  surface: z.enum(['backend', 'portal']).optional(),
  priority: z.number().int().optional().default(0),
})

export const cpqWizardDefinitionCreateSchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  steps: z.array(wizardStepDefinitionSchema).min(1),
  applicability: wizardApplicabilitySchema.nullish(),
  paramsSchema: z.record(z.string(), z.unknown()).nullish(),
  surface: z.enum(['backend', 'portal', 'any']).optional().default('backend'),
  isActive: z.boolean().optional().default(true),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})

export const cpqWizardDefinitionUpdateSchema = partialWithoutDefaults(cpqWizardDefinitionCreateSchema).extend({
  id: z.string().uuid(),
  // Step types are checked by the service against the stored definition: a
  // type it already stores may stay, a new one must be valid (L17).
  steps: z.array(wizardStepDefinitionStoredSchema).min(1).optional(),
})
// ─── Inventory Subscription ──────────────────────────────────────

const cpqInventorySubscriptionItemInputSchema = z.object({
  parentItemId: z.string().uuid().nullish(),
  productId: z.string().uuid().nullish(),
  offeringId: z.string().uuid().nullish(),
  specId: z.string().uuid().nullish(),
  name: z.string().min(1),
  configuration: z.record(z.string(), z.unknown()).optional().default({}),
  charges: z.array(z.record(z.string(), z.unknown())).nullish(),
  mrcAmount: z.number().optional().default(0),
  nrcAmount: z.number().optional().default(0),
  currencyCode: z.string().min(1).optional(),
  quantity: z.number().int().min(1).optional().default(1),
  capacityTotal: z.number().nullish(),
  capacityUnit: z.string().nullish(),
  sourceQuoteLineId: z.string().uuid().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  sortOrder: z.number().int().optional().default(0),
})

export const cpqInventorySubscriptionCreateSchema = z.object({
  customerId: z.string().uuid(),
  code: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().nullish(),
  billingCycle: z.enum(['monthly', 'quarterly', 'annually']).optional().default('monthly'),
  currencyCode: z.string().min(1).optional(),
  startDate: z.string().nullish(),
  termMonths: z.number().int().min(1).nullish(),
  autoRenew: z.boolean().optional().default(true),
  sourceQuoteId: z.string().uuid().nullish(),
  sourceOrderId: z.string().uuid().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  items: z.array(cpqInventorySubscriptionItemInputSchema).min(1),
})

export const cpqInventorySubscriptionUpdateSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).optional(),
  description: z.string().nullish(),
  billingCycle: z.enum(['monthly', 'quarterly', 'annually']).optional(),
  autoRenew: z.boolean().optional(),
  termMonths: z.number().int().min(1).nullish(),
  currentTermEnd: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})

const isoDateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')

/** D6 options shared by the status action route and the legacy status route. */
const statusActionOptions = {
  fromDate: isoDateField.nullish()
    .describe('Effective date, YYYY-MM-DD (default today). Resume: the first day the service runs again. Terminate: the end date billing uses.'),
  toDate: isoDateField.nullish()
    .describe('Pause / suspend / grace only: inclusive last day, YYYY-MM-DD. Omit or null for an open-ended stop (end it later with resume).'),
  chargeBehavior: z.enum(STATUS_CHARGE_BEHAVIORS).nullish()
    .describe('Pause / suspend / grace only: whether billing keeps charging. Default: paused → no_charge, suspended / grace → charge.'),
  reason: z.string().trim().max(500).nullish().describe('Why (shown on the change log and the billing credit line).'),
  reasonCode: z.string().trim()
    .regex(STATUS_REASON_CODE_PATTERN, 'reasonCode: 1-64 letters, digits or _ . : - (starting with a letter or digit)')
    .nullish()
    .describe('Structured reason beside `reason`, for integrations, e.g. "prepaid.insufficient_funds" (namespace it with your module). Kept on the rows (`statusReasonCode`) and sent in the event (`reasonCode`).'),
}

export const cpqInventoryStatusTransitionSchema = z.object({
  id: z.string().uuid(),
  targetStatus: z.enum(INVENTORY_SUBSCRIPTION_STATUSES),
  ...statusActionOptions,
})

/** D6: pause / suspend / grace / resume / terminate a subscription or one item. */
export const cpqSubscriptionStatusActionSchema = z.object({
  subscriptionId: z.string().uuid().describe('Subscription id (UUID).'),
  subscriptionItemId: z.string().uuid().nullish()
    .describe('One subscription item; omit for the whole subscription (every item the action applies to).'),
  action: z.enum(SUBSCRIPTION_STATUS_ACTIONS).describe('pause | suspend | grace | resume | terminate'),
  ...statusActionOptions,
  keepLaterStops: z.boolean().optional()
    .describe('Resume only, opt-in: end only the stop in force on fromDate and keep the stops scheduled after it. Default false: the resume cancels every scheduled stop dated on or after fromDate.'),
}).strict().superRefine((data, ctx) => {
  const isStop = data.action === 'pause' || data.action === 'suspend' || data.action === 'grace'
  if (data.keepLaterStops && data.action !== 'resume') ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['keepLaterStops'], message: 'keepLaterStops is only allowed for resume' })
  if (!isStop && data.toDate) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['toDate'], message: 'toDate is only allowed for pause, suspend and grace' })
  if (!isStop && data.chargeBehavior) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['chargeBehavior'], message: 'chargeBehavior is only allowed for pause, suspend and grace' })
  if (data.fromDate && data.toDate && data.toDate < data.fromDate) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['toDate'], message: 'toDate must not be before fromDate' })
})

// ─── Inventory Subscription Item ─────────────────────────────────

export const cpqInventorySubscriptionItemCreateSchema = z.object({
  subscriptionId: z.string().uuid(),
  parentItemId: z.string().uuid().nullish(),
  productId: z.string().uuid().nullish(),
  offeringId: z.string().uuid().nullish(),
  specId: z.string().uuid().nullish(),
  name: z.string().min(1),
  configuration: z.record(z.string(), z.unknown()).optional().default({}),
  charges: z.array(z.record(z.string(), z.unknown())).nullish(),
  mrcAmount: z.number().optional().default(0),
  nrcAmount: z.number().optional().default(0),
  currencyCode: z.string().min(1).optional(),
  quantity: z.number().int().min(1).optional().default(1),
  capacityTotal: z.number().nullish(),
  capacityUnit: z.string().nullish(),
  sourceQuoteLineId: z.string().uuid().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  sortOrder: z.number().int().optional().default(0),
})

export const cpqInventorySubscriptionItemUpdateSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  capacityTotal: z.number().nullish(),
  capacityUsed: z.number().nullish(),
  capacityUnit: z.string().nullish(),
  sortOrder: z.number().int().optional(),
})

// ─── Inventory Asset ─────────────────────────────────────────────

export const cpqInventoryAssetCreateSchema = z.object({
  customerId: z.string().uuid(),
  subscriptionId: z.string().uuid().nullish(),
  subscriptionItemId: z.string().uuid().nullish(),
  productId: z.string().uuid().nullish(),
  offeringId: z.string().uuid().nullish(),
  specId: z.string().uuid().nullish(),
  code: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().nullish(),
  assetType: z.enum(['one_time', 'license', 'physical', 'logical']).optional().default('one_time'),
  currencyCode: z.string().min(1).optional(),
  purchasePrice: z.number().optional().default(0),
  quantity: z.number().int().min(1).optional().default(1),
  purchaseDate: z.string().nullish(),
  deliveryDate: z.string().nullish(),
  configuration: z.record(z.string(), z.unknown()).optional().default({}),
  charges: z.array(z.record(z.string(), z.unknown())).nullish(),
  sourceQuoteId: z.string().uuid().nullish(),
  sourceOrderId: z.string().uuid().nullish(),
  sourceQuoteLineId: z.string().uuid().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
})

export const cpqInventoryAssetUpdateSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).optional(),
  description: z.string().nullish(),
  assetType: z.enum(['one_time', 'license', 'physical', 'logical']).optional(),
  deliveryDate: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  // Spec 2026-12-10 UC-C2, rule 7b: device details captured after installation.
  configuration: z.record(z.string(), z.unknown()).optional()
    .describe('Patch of fulfillment-time values (attribute code to value) of the asset\'s specification; null or an empty string clears a value. Other keys are refused: design-time and run-time values stay as copied at sale. Unique values are checked against the organization\'s live assets.'),
})

// ─── CPQ Orders ──────────────────────────────────────────────────

export const cpqConvertQuoteToOrderSchema = z.object({
  quoteId: z.string().uuid(),
})

export const cpqOrderStatusTransitionSchema = z.object({
  targetStatus: z.string().min(1),
})

/**
 * `POST /api/cpq/orders/{orderId}/activate` (spec 2026-12-10 dated fulfillment
 * operations, UC-C1, rules 2-4). Every field is optional and an empty body
 * activates as before (today, subscription left pending). Unknown keys are
 * ignored, as the route ignored the whole body before.
 */
export const cpqOrderActivateSchema = z.object({
  activationDate: calendarDateSchema.optional()
    .describe('Installation (activation) date, YYYY-MM-DD. Default today (UTC). Not before the order date; a day after today needs allowFutureProcessingDates in the CPQ settings. Stamps the order\'s activatedAt, the subscription-activated event\'s activationDate (billing start) and the new assets\' purchaseDate.'),
  activateSubscription: z.boolean().optional()
    .describe('New-sale orders only: also move the new subscription and its items from pending to active in the same step, with activatedAt on the activation date. Ignored for amend / renew / cancel orders. Default false.'),
  fulfillmentValues: z.record(z.string(), z.record(z.string(), z.unknown())).optional()
    .describe('New-sale orders only (UC-C2): device details captured at installation, keyed by order line id (`lines[].lineId` of the order) and then by fulfillment-time attribute code, for example `{ "<lineId>": { "serial": "ZTEG1234" } }`. Only lines that become assets. A required fulfillment-time attribute without a value, an invalid value or a unique value already held by another live asset refuses the whole activation.'),
  effectiveDate: calendarDateSchema.nullish()
    .describe('Amend orders only (UC-C5): replaces the effective date chosen on the quote for this activation and is stored on the order, YYYY-MM-DD; null clears it (the amendment takes effect on the activation day). Omitted: the order\'s own date. Checked like the quote\'s date: not before today or a later activation date, not before a target subscription\'s start, after today only with allowFutureProcessingDates. A date on another order type is a 400.'),
})
export type CpqOrderActivateInput = z.infer<typeof cpqOrderActivateSchema>

export { cpqPriceAdjustmentInputSchema, cpqPriceAdjustmentPatchSchema } from './price-adjustments'

// ─── CPQ settings (spec 2026-12-10 dated fulfillment operations, Phase 1) ──

/** `HH:MM`, 24-hour clock (UTC for the status schedule). */
export const STATUS_SCHEDULE_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/

/** `PUT /api/cpq/settings`: partial update, no defaults (an omitted field keeps its value). */
export const cpqSettingsPatchSchema = z.object({
  allowFutureProcessingDates: z.boolean().optional()
    .describe('Allow operator-chosen processing dates after today (UTC), for example the status schedule run as of a future date. Default false; meant for demo instances.'),
  statusScheduleTime: z.string().trim().regex(STATUS_SCHEDULE_TIME_PATTERN, 'cpq.settings.errors.timeInvalid').optional()
    .describe('Time of the daily subscription status schedule, HH:MM on a 24-hour clock in UTC (default 00:15). Saving it moves the organization\'s schedule.'),
  allowActivationBeforeOrderDate: z.boolean().optional()
    .describe('Allow an activation (installation) date before the day the order was entered, for orders entered after the installation. Default false.'),
  subscriptionNaming: z.enum(['lines', 'code']).optional()
    .describe('How a new subscription is named: `lines` (its offering names, the default) or `code` (its code, for example SUB-2026-00002). Existing subscriptions keep their names.'),
}).strict()
export type CpqSettingsPatch = z.infer<typeof cpqSettingsPatchSchema>

/** `POST /api/cpq/inventory/status-schedule/run`. */
export const cpqStatusScheduleRunSchema = z.object({
  asOfDate: calendarDateSchema
    .optional()
    .describe('Apply the status changes due on or before this day (YYYY-MM-DD). Default today (UTC). A day after today needs allowFutureProcessingDates in the CPQ settings.'),
}).strict()
export type CpqStatusScheduleRun = z.infer<typeof cpqStatusScheduleRunSchema>
