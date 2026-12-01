/**
 * Pure view helpers for negotiated quote prices. Client-safe: no service or
 * ORM imports. Rules mirror the server resolver
 * (`services/priceAdjustments/resolveManualAdjustments.ts`) so the UI only
 * offers what the API would accept; the API stays the authority.
 */

import type { ChargeScheduleSegment } from './priceSchedule'

export const ADJUST_PRICE_FEATURE = 'cpq.quotes.adjust_price'
/** Matches `assertMutable` in the adjustment service. */
export const ADJUSTMENT_EDITABLE_STATUSES = ['new', 'incomplete', 'ready'] as const
/** Statuses where even an invalid adjustment can no longer be deleted. */
const INVALID_DELETE_BLOCKED = ['accepted', 'rejected', 'cancelled']

export type AdjustmentType = 'discount_percent' | 'discount_absolute' | 'price_override'
export type AdjustmentLevel = 'charge' | 'line'

export type WaterfallChargeInput = {
  chargeType: 'nrc' | 'mrc' | 'usage'
  pricingMethod?: string | null
  unitPrice: number
  totalPrice: number | null
  listUnitPrice?: number
  listTotalPrice?: number | null
  standardUnitPrice?: number
  standardTotalPrice?: number | null
  adjustments?: Array<{
    origin?: 'rule' | 'manual'
    adjustmentId?: string
    ruleCode: string
    ruleName: string
    ruleType: string
    value: number
    unitPriceBefore: number
    unitPriceAfter: number
    delta: number
    reasonCode?: string
    createdByUserId?: string
  }> | null
  /** Price phases: the price per month range (`lib/priceSchedule.ts`); absent = one price. */
  schedule?: ChargeScheduleSegment[]
}

export type WaterfallRow =
  | { kind: 'list'; unitPrice: number }
  | { kind: 'rule' | 'manual'; label: string; ruleType: string; value: number; delta: number; unitPriceAfter: number; reasonCode?: string; adjustmentId?: string }
  | { kind: 'standard'; unitPrice: number }
  | { kind: 'offer'; unitPrice: number }

/**
 * List → rule rows → standard → manual rows → offer. Legacy snapshots without
 * waterfall fields fall back to the stored unit price for list and standard.
 */
export function waterfallRows(charge: WaterfallChargeInput): WaterfallRow[] {
  const entries = charge.adjustments ?? []
  const rules = entries.filter((entry) => entry.origin !== 'manual')
  const manual = entries.filter((entry) => entry.origin === 'manual')
  const standard = charge.standardUnitPrice ?? (manual.length ? manual[0].unitPriceBefore : charge.unitPrice)
  const list = charge.listUnitPrice ?? (rules.length ? rules[0].unitPriceBefore : standard)
  const step = (kind: 'rule' | 'manual') => (entry: (typeof entries)[number]): WaterfallRow => ({
    kind, label: entry.ruleName || entry.ruleCode, ruleType: entry.ruleType, value: entry.value,
    delta: entry.delta, unitPriceAfter: entry.unitPriceAfter, reasonCode: entry.reasonCode, adjustmentId: entry.adjustmentId,
  })
  const rows: WaterfallRow[] = [{ kind: 'list', unitPrice: list }, ...rules.map(step('rule'))]
  if (rules.length || manual.length) rows.push({ kind: 'standard', unitPrice: standard })
  rows.push(...manual.map(step('manual')), { kind: 'offer', unitPrice: charge.unitPrice })
  return rows
}

/** Signed fraction: positive = discount, negative = surcharge, null when undefined. */
export function discountDepth(before: number | null | undefined, after: number | null | undefined): number | null {
  if (before == null || after == null || before === 0) return null
  return 1 - after / before
}

export function formatDepth(depth: number | null): string | null {
  if (depth === null || Math.abs(depth) < 0.00005) return null
  const percent = Math.round(depth * 1000) / 10
  return depth > 0 ? `−${percent}%` : `+${Math.abs(percent)}%`
}

/** Line-level list / standard / offer totals (per line quantity), ignoring usage. */
export function lineWaterfallTotals(line: { quantity: number; charges: WaterfallChargeInput[] }) {
  let list = 0, standard = 0, offer = 0
  for (const charge of line.charges) {
    if (charge.chargeType === 'usage' || charge.totalPrice == null) continue
    const offerTotal = charge.totalPrice
    const standardTotal = charge.standardTotalPrice ?? offerTotal
    list += (charge.listTotalPrice ?? standardTotal) * line.quantity
    standard += standardTotal * line.quantity
    offer += offerTotal * line.quantity
  }
  return { list, standard, offer }
}

/** Adjustment types the server accepts for a target. Any price is allowed, also above standard (spec F-D1). */
export function allowedAdjustmentTypes(level: AdjustmentLevel, charge?: Pick<WaterfallChargeInput, 'chargeType' | 'pricingMethod'>): AdjustmentType[] {
  if (level === 'line') return ['price_override', 'discount_percent', 'discount_absolute']
  if (!charge || charge.chargeType === 'usage') return []
  return ['price_override', 'discount_percent', 'discount_absolute']
}

/** Volume / tiered charges have no single unit price: a Set price there sets the charge total. */
export function overrideSetsChargeTotal(charge?: Pick<WaterfallChargeInput, 'pricingMethod'> | null): boolean {
  return charge?.pricingMethod === 'volume' || charge?.pricingMethod === 'tiered'
}

/** True when a manual price lifted the offer above the standard price (shown as an "Above standard" badge). */
export function isAboveStandard(standard: number | null | undefined, offer: number | null | undefined): boolean {
  if (standard == null || offer == null) return false
  return offer - standard > 0.000001
}

/** Standard and offer totals of one line (all line quantities) for one charge type, or both when no type is given. */
export function lineTypeTotals(line: { quantity?: number; charges: WaterfallChargeInput[] }, chargeType?: 'nrc' | 'mrc' | null) {
  const quantity = line.quantity ?? 1
  let standard = 0, offer = 0
  for (const charge of line.charges) {
    if (charge.chargeType === 'usage' || charge.totalPrice == null) continue
    if (chargeType && charge.chargeType !== chargeType) continue
    standard += (charge.standardTotalPrice ?? charge.totalPrice) * quantity
    offer += charge.totalPrice * quantity
  }
  return { standard, offer }
}

export type LineEligibilityInput = {
  offeringId: string | null
  /** Product-only lines are eligible too (server: `offeringId || productId`). */
  productId?: string | null
  configuration?: Record<string, unknown> | null
}

/** ARC mirror lines and free-form lines take no manual adjustments yet. */
export function lineAdjustmentBlock(line: LineEligibilityInput, quoteType: string): 'mirror' | 'free_form' | null {
  const mirrored =
    quoteType !== 'new' &&
    (typeof line.configuration?._arcMirroredFromItemId === 'string' ||
      typeof line.configuration?._arcMirroredFromAssetId === 'string')
  if (mirrored) return 'mirror'
  if (!line.offeringId && !line.productId) return 'free_form'
  return null
}

export type AdjustmentAccess =
  | { editable: true; reason: null }
  | { editable: false; reason: 'loading' | 'load_failed' | 'disabled' | 'no_permission' | 'converted' | 'locked' }

export function adjustmentAccess(input: {
  enabled: boolean | null
  canAdjust: boolean
  cpqStatus: string
  convertedOrderId: string | null
  /** The adjustment list could not be loaded: nothing is editable until a retry succeeds. */
  loadFailed?: boolean
}): AdjustmentAccess {
  if (input.loadFailed) return { editable: false, reason: 'load_failed' }
  if (input.enabled === null) return { editable: false, reason: 'loading' }
  if (!input.enabled) return { editable: false, reason: 'disabled' }
  if (!input.canAdjust) return { editable: false, reason: 'no_permission' }
  if (input.convertedOrderId) return { editable: false, reason: 'converted' }
  if (!(ADJUSTMENT_EDITABLE_STATUSES as readonly string[]).includes(input.cpqStatus)) return { editable: false, reason: 'locked' }
  return { editable: true, reason: null }
}

/** An invalid adjustment can still be deleted after submission, unless the quote is final or converted. */
export function canDeleteInvalidAdjustment(input: { enabled: boolean | null; canAdjust: boolean; cpqStatus: string; convertedOrderId: string | null }): boolean {
  return input.enabled === true && input.canAdjust && !input.convertedOrderId && !INVALID_DELETE_BLOCKED.includes(input.cpqStatus)
}

/** English fallbacks for server error codes; keys live under `cpq.priceAdjustments.errors.*`. */
export const ADJUSTMENT_ERROR_FALLBACKS: Record<string, string> = {
  ADJUSTMENT_TARGET_MISSING: 'The adjusted charge no longer exists on this line',
  TARGET_AMBIGUOUS: 'The adjusted charge appears more than once on this line',
  ABOVE_STANDARD: 'The price is above the standard price',
  CHARGE_TYPE_REQUIRED: 'Choose Recurring or One-time for a line price or amount off',
  CURRENCY_MISMATCH: 'The currency does not match the quote',
  TYPE_NOT_ALLOWED: 'This kind of adjustment is not allowed for this charge',
  LINE_NOT_ELIGIBLE: 'This line cannot be adjusted',
  ADJUSTMENT_OVERLAP: 'Another adjustment already targets this charge at the same level',
  ADJUSTMENT_LOCKED: 'Adjustments are locked for this quote',
  STALE_REVISION: 'Prices changed since you opened this — reload and try again',
  REASON_NOT_FOUND: 'Pick a reason from the list',
  REASON_NOTE_REQUIRED: 'Add a note when the reason is “Other”',
  INVALID_PERCENT: 'Enter a percentage above 0 and up to 100',
  INVALID_AMOUNT: 'Enter an amount above 0',
  PHASE_RANGE_INVALID: 'The last month must not be before the first month',
  PHASE_RECURRING_ONLY: 'Phases apply to recurring charges only',
  PHASE_PAST_TERM: 'The phase runs past the line’s term',
  PHASE_TOO_MANY: 'At most 12 phases',
  PHASE_VALUE_REQUIRED: 'Enter a value for every phase that is not the regular price',
  PHASE_LENGTH_INVALID: 'Enter a whole number of months or years (1 or more)',
  CURRENCY_REQUIRED: 'The currency is missing',
  ADJUSTMENTS_DISABLED: 'Manual price adjustments are turned off for this tenant',
  FORBIDDEN: 'You do not have permission to change prices on this quote',
  NOT_FOUND: 'The quote or line was not found. Reload the quote and try again',
  LINE_NOT_FOUND: 'The line is no longer on the quote. Reload the quote and try again',
  CHARGE_NOT_FOUND: 'The charge is no longer on this line. Reload the quote and try again',
  INVALID_INPUT: 'Some values are not valid. Check the form and try again',
  INVALID_ADJUSTMENT: 'This price is not valid for this target',
  UNKNOWN: 'The price could not be saved. Try again; if it keeps failing, reload the quote',
}

/** English messages of the server's 404 bodies, as codes (never shown as text). */
const NOT_FOUND_MESSAGES: Record<string, string> = {
  'Charge not found': 'CHARGE_NOT_FOUND',
  'Quote line not found': 'LINE_NOT_FOUND',
}

/**
 * Server error body → a stable code for messages (`STALE_REVISION`,
 * `INVALID_PERCENT`, …). Every status maps to a code that has a translated
 * message (`adjustmentErrorText`); English server text never passes through.
 */
export function adjustmentErrorCode(status: number, body: unknown): string {
  const record = (body ?? {}) as { error?: unknown; details?: Array<{ message?: unknown }> }
  const detail = Array.isArray(record.details) ? record.details.find((issue) => typeof issue?.message === 'string' && /^[A-Z_]+$/.test(issue.message as string)) : undefined
  if (detail) return detail.message as string
  if (typeof record.error === 'string' && /^[A-Z_]+$/.test(record.error)) return record.error
  const message = typeof record.error === 'string' ? record.error : ''
  if (status === 403) return /disabled/i.test(message) ? 'ADJUSTMENTS_DISABLED' : 'FORBIDDEN'
  if (status === 404) return NOT_FOUND_MESSAGES[message] ?? 'NOT_FOUND'
  if (status === 409) return 'ADJUSTMENT_LOCKED'
  if (status === 400) return 'INVALID_INPUT'
  return 'UNKNOWN'
}

type ErrorTranslate = (key: string, fallback: string, params?: Record<string, string | number>) => string

/**
 * The translated message of an adjustment error code. An unknown code reads
 * as the generic UNKNOWN message: a raw code is never shown.
 * `extra` adds fallbacks for codes only a caller knows (the dialog's own checks).
 */
export function adjustmentErrorText(t: ErrorTranslate, code: string, extra: Record<string, string> = {}): string {
  const fallback = extra[code] ?? ADJUSTMENT_ERROR_FALLBACKS[code]
  if (fallback) return t(`cpq.priceAdjustments.errors.${code}`, fallback)
  return t('cpq.priceAdjustments.errors.UNKNOWN', ADJUSTMENT_ERROR_FALLBACKS.UNKNOWN)
}

/** Narrow a stored charge jsonb (subscription / order item) to the waterfall shape; null when unusable. */
export function parseStoredCharge(raw: unknown): (WaterfallChargeInput & { chargeName: string; quantity: number | null; billingPeriod?: unknown }) | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  const chargeType = record.chargeType === 'nrc' || record.chargeType === 'mrc' || record.chargeType === 'usage' ? record.chargeType : null
  const unitPrice = num(record.unitPrice)
  if (!chargeType || unitPrice === undefined) return null
  const adjustments = Array.isArray(record.adjustments)
    ? (record.adjustments as Array<Record<string, unknown>>).filter((entry) =>
      entry && typeof entry === 'object' && typeof entry.ruleType === 'string' && num(entry.unitPriceAfter) !== undefined && num(entry.delta) !== undefined) as unknown as WaterfallChargeInput['adjustments']
    : null
  return {
    chargeName: typeof record.chargeName === 'string' ? record.chargeName : typeof record.chargeCode === 'string' ? record.chargeCode : '—',
    chargeType,
    pricingMethod: typeof record.pricingMethod === 'string' ? record.pricingMethod : null,
    unitPrice,
    quantity: num(record.quantity) ?? null,
    totalPrice: num(record.totalPrice) ?? null,
    listUnitPrice: num(record.listUnitPrice),
    listTotalPrice: num(record.listTotalPrice) ?? null,
    standardUnitPrice: num(record.standardUnitPrice),
    standardTotalPrice: num(record.standardTotalPrice) ?? null,
    adjustments,
    ...(Array.isArray(record.schedule) && record.schedule.length ? { schedule: record.schedule as ChargeScheduleSegment[] } : {}),
    // D5: MRC price per period (absent = every 1 month).
    ...(record.billingPeriod && typeof record.billingPeriod === 'object' ? { billingPeriod: record.billingPeriod } : {}),
  }
}

type ErrorSource = { adjustmentId?: string; code?: string; message?: string }
export type AdjustmentErrorSourceQuote = {
  adjustmentErrors?: ErrorSource[]
  validationResult?: { errors?: ErrorSource[] } | null
  lines?: Array<{ validationErrors?: ErrorSource[] | null; charges?: Array<{ adjustmentErrors?: ErrorSource[] }> }>
}

/**
 * adjustmentId → first error code. Recalculation responses carry
 * `adjustmentErrors`; a plain GET carries only the persisted validation
 * errors (code in `message`), which is where target-missing errors live.
 */
export function collectAdjustmentErrors(quote: AdjustmentErrorSourceQuote | null | undefined): Map<string, string> {
  const map = new Map<string, string>()
  const add = (entries: ErrorSource[] | null | undefined) => {
    for (const entry of entries ?? []) {
      const code = entry.code ?? entry.message
      if (entry.adjustmentId && code && !map.has(entry.adjustmentId)) map.set(entry.adjustmentId, code)
    }
  }
  add(quote?.adjustmentErrors)
  for (const line of quote?.lines ?? []) {
    for (const charge of line.charges ?? []) add(charge.adjustmentErrors)
    add(line.validationErrors)
  }
  add(quote?.validationResult?.errors)
  return map
}
