import type { EntityManager } from '@mikro-orm/postgresql'
// Charge model / pricing source live in the data layer (no ORM/DI coupling).
import type { ChargeModel } from '../data/charge-pricing'

// ─── Shared types for CPQ Quoting v2 ─────────────────────────────

export interface TenantScope {
  organizationId: string
  tenantId: string
}

const DEFAULT_CURRENCY = 'USD'

/**
 * Returns the base currency code for a given tenant scope.
 * Falls back to 'USD' if no base currency is found.
 */
export async function getBaseCurrencyCode(
  em: EntityManager,
  scope: TenantScope,
): Promise<string> {
  try {
    const { Currency } = await import(
      '@open-mercato/core/modules/currencies/data/entities'
    )
    const base = await em.findOne(Currency, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      isBase: true,
      deletedAt: null,
    })
    return base?.code ?? DEFAULT_CURRENCY
  } catch {
    return DEFAULT_CURRENCY
  }
}

// ─── Quote lifecycle ─────────────────────────────────────────────

export const CPQ_STATUSES = [
  'new',
  'incomplete',
  'ready',
  'in_approval',
  'pre_approved',
  'approved',
  'with_customer',
  'accepted',
  'rejected',
  'cancelled',
] as const

export type CpqStatus = (typeof CPQ_STATUSES)[number]

export const TERMINAL_STATUSES: CpqStatus[] = ['accepted', 'rejected', 'cancelled']

/** Statuses from which an AI-initiated "submit for approval" is offered. */
export const SUBMIT_FOR_APPROVAL_FROM_STATUSES: readonly CpqStatus[] = ['new', 'incomplete', 'ready']

// Per product decision: the CPQ status path is operator-driven and can
// jump between any pair of statuses. Self-transitions are excluded
// because they're no-ops. ARC-specific guards (`validateArcQuote`,
// concurrent-ARC checks) still run inside `transitionStatus` and are
// the real safety net — this table only enforces the "no self loop"
// invariant.
export const ALLOWED_TRANSITIONS: Record<CpqStatus, CpqStatus[]> = Object.fromEntries(
  CPQ_STATUSES.map((from) => [from, CPQ_STATUSES.filter((to) => to !== from)]),
) as Record<CpqStatus, CpqStatus[]>

// ─── Service input/output types ──────────────────────────────────

export interface CreateQuoteInput {
  customerId: string
  quoteId?: string                      // Link to existing SalesQuote instead of creating a new one
  dealId?: string
  currencyCode?: string
  quoteContext?: Record<string, string | number | boolean>
  /**
   * Internal quote (spec 2026-12-15, C1): created in the background by an
   * order-entry flow. Hidden from `GET /api/cpq/quotes` (unless
   * `includeInternal=true`) and from the source-quote links. Set on create
   * only; default false.
   */
  internal?: boolean
}

export interface QuoteItemInput {
  offeringId?: string
  productId?: string
  configuration: Record<string, unknown>
  quantity?: number
  usageEstimates?: Array<{ chargeCode: string; estimatedQuantity: number }>
  action?: 'add' | 'modify' | 'cancel'
  parentLineId?: string
  startDate?: string
  termMonths?: number
  endDate?: string
  /** XD-250 ARC: target subscription this line acts on. Auto-inherited from
   * the quote's single attached target when omitted. Required when the ARC
   * quote has multiple non-merge targets (operator must pick). */
  targetSubscriptionId?: string | null
  /** #123: also add the bundle's default components as child lines. */
  expandBundleDefaults?: boolean
}

export interface ValidationError {
  lineId?: string
  adjustmentId?: string
  /**
   * `charge`: V-LINE-1 (offering has charges but none applies) or V-LINE-2
   * (a charge's pricing table is missing, inactive or deleted; `attribute` is the charge code).
   * `bundle_slot` — V-QBUN-* (bundle slot cardinality / membership).
   */
  type?: 'attribute' | 'relationship' | 'charge' | 'bundle_slot'
  attribute?: string
  /** Bundle slot errors: the slot group and slot name the error is about. */
  slotGroup?: string
  slotName?: string
  relationshipType?: string
  sourceSpec?: string
  targetSpec?: string
  /**
   * Stable code of a coded error, for clients that translate it
   * (`V-LINE-1`, `V-LINE-2`, `V-QBUN-3`, `OFFERING_DELETED`). Absent on other errors and on errors stored
   * before the code was added: show `message` then.
   */
  code?: ValidationErrorCode
  /**
   * Values a translated text needs. V-LINE-2: the charge that could not be
   * priced. V-QBUN-3: the bundle, and when the line's offering was deleted,
   * its name and `offeringDeleted: true`.
   */
  params?: ValidationErrorParams
  /** English text. Unchanged for API and AI consumers. */
  message: string
}

/** Codes a `ValidationError` can carry in `code`. */
export type ValidationErrorCode = 'V-LINE-1' | 'V-LINE-2' | 'V-QBUN-3' | 'OFFERING_DELETED'

/** `ValidationError.params` per code: V-LINE-2 names the charge, V-QBUN-3 the bundle (and a deleted offering). */
export type ValidationErrorParams =
  | { chargeName: string; chargeCode: string }
  | { bundleName: string; offeringName?: string; offeringDeleted?: boolean }
  | { offeringName: string }

/** XD-250 ARC: snapshot of the source subscription item's *current* state.
 * Surfaced on quote / order lines so the operator can compare "before" (this
 * snapshot) vs "after" (the line's current configuration). Null for lines
 * that aren't ARC-mirrored (e.g. a fresh `add` line on an amend quote). */
export interface ArcLineSource {
  subscriptionItemId: string
  name: string
  mrcAmount: number
  nrcAmount: number
  quantity: number
}

export interface QuoteLineResult {
  lineId: string
  offeringId: string | null
  offeringName: string
  offeringType: string | null
  productId: string | null
  action: string
  parentLineId: string | null
  quantity: number
  configuration: Record<string, unknown>
  startDate: string | null
  termMonths: number | null
  endDate: string | null
  nrcTotal: number
  mrcTotal: number
  usageEstimates: Array<{ chargeCode: string; estimatedQuantity: number; estimatedTotal: number }> | null
  usageTotalEstimated: number | null
  charges: ResolvedCharge[]
  isConfigured: boolean
  validationErrors: ValidationError[] | null
  arcSource: ArcLineSource | null
  /** XD-250 multi-target ARC: which target subscription this line acts on. */
  targetSubscriptionId: string | null
}

export interface PricingWaterfallSummary {
  listNrcTotal: number
  listMrcTotal: number
  standardNrcTotal: number
  standardMrcTotal: number
  ruleDiscountTotal: number
  manualDiscountTotal: number
  dealValue: { list: number; standard: number; offer: number }
  discountDepth: { rule: number | null; manual: number | null; total: number | null; maxLineManual: number | null }
  hasTimeBasedAdjustments: boolean
  snapshotHash: string
}

export interface PricingSummary extends Partial<PricingWaterfallSummary> {
  nrcTotal: number
  mrcTotal: number
  usageCharges: Array<{
    chargeCode: string
    chargeName: string
    unitPrice: number
    note: string | null
  }>
  usageTotalEstimated: number | null
  discountTotal: number
  surchargeTotal: number
  currencyCode: string
}

export interface QuoteResult {
  adjustmentErrors?: import('../data/price-adjustments').AdjustmentError[]
  pricingRevision?: number
  id: string
  quoteId: string
  quoteNumber: string
  customerId: string
  /** Resolved customer display name (CustomerEntity.displayName). */
  customerName: string | null
  /** The customer's kind, for links to its page; null when unknown. */
  customerKind?: 'person' | 'company' | null
  cpqStatus: string
  version: number
  parentQuoteId: string | null
  currencyCode: string
  /**
   * Set when this quote has been converted to a CPQ order. UI uses this
   * to lock editing and surface a "Go to order" entry point instead of
   * the Convert button. Backed by `CpqOrderConfiguration.sourceQuoteId`.
   */
  convertedOrderId: string | null
  /**
   * Amend quotes (spec 2026-12-10 dated fulfillment operations, UC-C5): the
   * operator-chosen effective date, `YYYY-MM-DD`; null = the activation day.
   */
  arcEffectiveDate?: string | null
  /**
   * Internal quote (spec 2026-12-15, C1): created by an order-entry flow and
   * hidden from the operator's quote list. Set on create, never changed.
   */
  internal?: boolean
  validationResult: {
    valid: boolean
    errors: ValidationError[]
  }
  pricingSummary: PricingSummary
  lines: QuoteLineResult[]
}

// ─── Resolved charge (extended for v2) ───────────────────────────

export interface RuleAdjustment {
  adjustmentId?: string
  class?: 'rep' | 'carried_over'
  level?: 'charge' | 'line' | 'quote'
  windowKind?: 'relative' | 'absolute'
  fromMonth?: number
  toMonth?: number | null
  reasonCode?: string
  createdByUserId?: string
  /** Missing on legacy snapshots. */
  origin?: 'rule' | 'manual'
  ruleCode: string
  ruleName: string
  ruleType: string
  value: number
  unitPriceBefore: number
  unitPriceAfter: number
  delta: number
}

export interface TierBreakdown {
  tiers: Array<{
    tier: number
    from: number
    to: number
    pricePerUnit: number
    quantity: number
    subtotal: number
  }>
}

export interface ResolvedCharge {
  chargeCode: string
  chargeName: string
  chargeType: 'nrc' | 'mrc' | 'usage'
  // Display axis — the charge model (flat | per_unit | volume | tiered).
  pricingMethod: ChargeModel
  unitPrice: number
  quantity: number | null
  totalPrice: number | null
  currencyCode: string
  /** Additive waterfall fields; absent on snapshots saved before negotiated pricing. */
  adjustmentErrors?: import('../data/price-adjustments').AdjustmentError[]
  listUnitPrice?: number
  listTotalPrice?: number | null
  standardUnitPrice?: number
  standardTotalPrice?: number | null
  breakdown?: TierBreakdown | null
  note?: string | null
  adjustments?: RuleAdjustment[] | null
  /**
   * D5 (spec 2026-11-26 line period): MRC prices are per this period. Absent
   * = every 1 month. MRC totals use the monthly equivalent
   * (`lib/chargeBillingPeriod.ts`); `unitPrice` / `totalPrice` stay per period.
   */
  billingPeriod?: { unit: 'month' | 'year'; interval: number }
  /**
   * Price phases spec (Phase 2): the price per month range when a phased price
   * rule (D9) or a manual phase applies. Contiguous from month 1, the last
   * segment open; the charge's own prices are the regular price (last segment).
   * Absent = one price for every month (`lib/priceSchedule.ts`).
   */
  schedule?: import('../lib/priceSchedule').ChargeScheduleSegment[]
  /**
   * Set when the engine could not price the charge (xd-186 G-PT-7): its pricing
   * table is missing, inactive or soft-deleted. The charge carries 0, but that
   * is not a price: totals skip it, price rules do not apply to it, and the
   * quote line is incomplete with V-LINE-2.
   */
  pricingUnavailable?: PricingUnavailableReason
}

export type PricingUnavailableReason = 'pricing_table_unavailable'

/** A charge the engine priced (not flagged `pricingUnavailable`). */
export function isPricedCharge(charge: Pick<ResolvedCharge, 'pricingUnavailable'>): boolean {
  return !charge.pricingUnavailable
}

// ─── Inventory status constants ──────────────────────────────────

export const INVENTORY_SUBSCRIPTION_STATUSES = [
  'pending',
  'active',
  'suspended',
  'terminated',
  'expired',
  'superseded',
  // Spec 2026-11-26 line status (D6): the customer asked to stop for a while,
  // and payment overdue with the service still on (a flag before suspension).
  'paused',
  'grace',
] as const
export type InventorySubscriptionStatus = (typeof INVENTORY_SUBSCRIPTION_STATUSES)[number]

export const INVENTORY_BILLING_CYCLES = ['monthly', 'quarterly', 'annually'] as const

/**
 * XD-215 state machine, shared by subscriptions and their items (an item can
 * now be paused / suspended / put in grace on its own, D6). `pending → active`
 * is order activation; paused / suspended / grace go back to `active` (resume).
 * Grace can escalate to a suspension. Terminal: terminated, expired, superseded.
 */
export const INVENTORY_SUBSCRIPTION_TRANSITIONS: Record<InventorySubscriptionStatus, InventorySubscriptionStatus[]> = {
  pending: ['active', 'terminated'],
  active: ['suspended', 'paused', 'grace', 'terminated', 'expired', 'superseded'],
  suspended: ['active', 'terminated', 'superseded'],
  paused: ['active', 'terminated', 'superseded'],
  grace: ['active', 'suspended', 'terminated', 'superseded'],
  terminated: [],
  expired: [],
  superseded: [],
}

export const INVENTORY_SUBSCRIPTION_ITEM_STATUSES = INVENTORY_SUBSCRIPTION_STATUSES
export type InventorySubscriptionItemStatus = InventorySubscriptionStatus
export const INVENTORY_SUBSCRIPTION_ITEM_TRANSITIONS = INVENTORY_SUBSCRIPTION_TRANSITIONS

/** Statuses after which an item / subscription never runs again. */
export const INVENTORY_TERMINAL_STATUSES: readonly InventorySubscriptionStatus[] = ['terminated', 'expired', 'superseded']

// ─── Subscription status actions (spec 2026-11-26 line status, D6) ──
// Pure constants live in `lib/subscriptionStatusActions.ts` (client-safe).
export {
  SUBSCRIPTION_STATUS_ACTIONS,
  SUBSCRIPTION_STATUS_ACTION_TARGET,
  SUBSCRIPTION_STATUS_ACTION_FROM,
  STATUS_CHARGE_BEHAVIORS,
  ARC_SUBSCRIPTION_STATUSES,
  isArcSubscriptionStatus,
  defaultChargeBehavior,
  type SubscriptionStatusAction,
  type StatusChargeBehavior,
} from '../lib/subscriptionStatusActions'

export const INVENTORY_ASSET_STATUSES = ['pending', 'delivered', 'active', 'returned', 'cancelled'] as const
export type InventoryAssetStatus = (typeof INVENTORY_ASSET_STATUSES)[number]

/** #126: statuses of a device still on its subscription (mirrored on ARC quotes, restorable). */
export const LIVE_ASSET_STATUSES: InventoryAssetStatus[] = ['pending', 'delivered', 'active']

export const INVENTORY_ASSET_TRANSITIONS: Record<InventoryAssetStatus, InventoryAssetStatus[]> = {
  pending: ['delivered', 'active', 'cancelled'],
  delivered: ['active', 'returned'],
  active: ['returned'],
  returned: [],
  cancelled: [],
}

/**
 * #126: status an asset gets when it leaves a subscription (its line removed
 * on an ARC quote, its parent item cancelled, or the subscription
 * terminated). A device the customer already has comes back (`returned`); one
 * not yet delivered is `cancelled`. Already-retired assets keep their status.
 */
export function retiredAssetStatus(status: string): InventoryAssetStatus {
  if (status === 'delivered' || status === 'active') return 'returned'
  if (status === 'returned') return 'returned'
  return 'cancelled'
}

// ─── Order status constants ─────────────────────────────────────

export const CPQ_ORDER_STATUSES = ['draft', 'pending_activation', 'active', 'cancelled', 'fulfilled'] as const
export type CpqOrderStatus = (typeof CPQ_ORDER_STATUSES)[number]

export const CPQ_ORDER_TRANSITIONS: Record<CpqOrderStatus, CpqOrderStatus[]> = {
  draft: ['pending_activation', 'active', 'cancelled'],
  pending_activation: ['active', 'cancelled'],
  active: ['fulfilled', 'cancelled'],
  cancelled: [],
  fulfilled: [],
}

// ─── ARC (Amend / Renew / Cancel) constants ─────────────────────

export const CPQ_QUOTE_TYPES = ['new', 'amend', 'renew', 'cancel'] as const
export type CpqQuoteType = (typeof CPQ_QUOTE_TYPES)[number]

export const ARC_QUOTE_TYPES: ReadonlyArray<Exclude<CpqQuoteType, 'new'>> = ['amend', 'renew', 'cancel']

export const CHANGE_LOG_TYPES = [
  'created',
  'amend',
  'renew',
  'cancel',
  'merge-result',
  'merge-source',
  // D6: pause / suspend / grace / resume / terminate from the inventory.
  'status',
  // Spec 2026-12-10 UC-C2: device details captured on an asset (at activation or later).
  'fulfillment',
] as const
export type ChangeLogType = (typeof CHANGE_LOG_TYPES)[number]

export const MERGE_ACTIONS = ['standalone', 'absorb'] as const
export type MergeAction = (typeof MERGE_ACTIONS)[number]

export const ARC_REASON_CODES = [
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
] as const
export type ArcReasonCode = (typeof ARC_REASON_CODES)[number]
