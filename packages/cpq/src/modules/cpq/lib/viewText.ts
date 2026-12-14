/**
 * Shared text helpers for CPQ pricing views (quote Price dialog, adjustment
 * panels, charge breakdown) and the AI tools that relay the same data.
 * Client-safe and pure: no ORM, no DI. Every label goes through an injected
 * `translate`, so the server (AI tools, default phase names) can use the
 * English fallbacks through `englishText` and the UI its own dictionary.
 *
 * Rule (product owner, PR #153 review): what a user sees shows names and
 * translated labels, never ids or raw codes. Every helper here falls back to
 * a translated label, never to the code it was given.
 */
import { formatMoney } from './formatMoney'
import { ARC_REASON_CODES } from '../services/types'
import { referenceLabelOf } from './referenceLabels'

export type TranslateParams = Record<string, string | number>
/** A translate function; `locale` (when set) picks plural forms (`countText`). */
export type Translate = ((key: string, fallback: string, params?: TranslateParams) => string) & { locale?: string }

/** English fallbacks only: for server-side text (AI tools, default phase names). */
export const englishText: Translate = (_key, fallback, params) =>
  fallback.replace(/\{(\w+)\}/g, (match, name: string) => (params && params[name] !== undefined ? String(params[name]) : match))

// ─── Plurals ─────────────────────────────────────────────────────────

export type PluralCategory = 'one' | 'few' | 'many' | 'other'

/** CLDR plural category of `count` (Polish: 1 / 2-4 / 5+). zero / two fold into `other`. */
export function pluralCategory(locale: string | undefined, count: number): PluralCategory {
  let rules: Intl.PluralRules
  try { rules = new Intl.PluralRules(locale || 'en') } catch { rules = new Intl.PluralRules('en') }
  const category = rules.select(count)
  return category === 'one' || category === 'few' || category === 'many' ? category : 'other'
}

/**
 * The keys of one counted text. Literal `*Key` properties so the CPQ i18n
 * guard sees every form; every dictionary carries all four (en repeats
 * `other` for few / many).
 */
export type PluralForms = { oneKey: string; fewKey: string; manyKey: string; otherKey: string; one: string; other: string }

/** "1 phase" / "2 phases" / Polish "2 fazy" / "5 faz", in the translator's locale. */
export function countText(t: Translate, forms: PluralForms, count: number, params: TranslateParams = {}): string {
  const category = pluralCategory(t.locale, count)
  const key = category === 'one' ? forms.oneKey : category === 'few' ? forms.fewKey : category === 'many' ? forms.manyKey : forms.otherKey
  return t(key, category === 'one' ? forms.one : forms.other, { ...params, count })
}

/** A translate function that knows its locale (plural forms). */
export function withLocale(t: (key: string, fallback: string, params?: TranslateParams) => string, locale: string): Translate {
  const bound = ((key: string, fallback: string, params?: TranslateParams) => t(key, fallback, params)) as Translate
  bound.locale = locale
  return bound
}

export const PHASE_COUNT: PluralForms = {
  oneKey: 'cpq.phases.count.one', fewKey: 'cpq.phases.count.few', manyKey: 'cpq.phases.count.many', otherKey: 'cpq.phases.count.other',
  one: '{count} phase', other: '{count} phases',
}
export const MONTH_UNIT: PluralForms = {
  oneKey: 'cpq.phases.units.month.one', fewKey: 'cpq.phases.units.month.few', manyKey: 'cpq.phases.units.month.many', otherKey: 'cpq.phases.units.month.other',
  one: 'month', other: 'months',
}
export const YEAR_UNIT: PluralForms = {
  oneKey: 'cpq.phases.units.year.one', fewKey: 'cpq.phases.units.year.few', manyKey: 'cpq.phases.units.year.many', otherKey: 'cpq.phases.units.year.other',
  one: 'year', other: 'years',
}
export const TERM_MONTHS: PluralForms = {
  oneKey: 'cpq.phases.term.one', fewKey: 'cpq.phases.term.few', manyKey: 'cpq.phases.term.many', otherKey: 'cpq.phases.term.other',
  one: 'term {count} month', other: 'term {count} months',
}

// ─── Phases ──────────────────────────────────────────────────────────

/**
 * Priced phases of a schedule or of a target's rows: bounded entries that
 * set a price. Regular-price gaps (a list or permanent-rule segment between
 * phases) and the open-ended tail (the regular price, or Then) do not count.
 * Rows carry no `source`: every bounded row is a priced phase.
 */
export function pricedPhaseCount(entries: ReadonlyArray<{ toMonth?: number | null; source?: string | null; name?: string | null }>): number {
  return entries.filter((entry) => entry.toMonth != null && (entry.source == null || entry.source === 'manual' || (entry.source === 'rule' && !!entry.name))).length
}

export function formatAmount(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2)
}

/** Money as the table cells show it ($80.00); a plain 80.00 when no currency is known. */
export function moneyText(value: number, currencyCode?: string | null): string {
  if (currencyCode && /^[A-Za-z]{3}$/.test(currencyCode)) {
    try { return formatMoney(value, currencyCode.toUpperCase()) } catch { /* unknown ISO code: plain number */ }
  }
  return formatAmount(value)
}

export type PricedAdjustment = { adjustmentType: string; value: number; currencyCode?: string | null }

/** "Set price $80.00", "10% off", "$5.00 off". */
export function priceText(t: Translate, price: PricedAdjustment): string {
  if (price.adjustmentType === 'discount_percent') return t('cpq.priceDialog.state.percentOff', '{value}% off', { value: price.value })
  if (price.adjustmentType === 'discount_absolute') return t('cpq.priceDialog.state.amountOff', '{value} off', { value: moneyText(price.value, price.currencyCode) })
  return t('cpq.priceDialog.state.setPrice', 'Set price {value}', { value: moneyText(price.value, price.currencyCode) })
}

/**
 * The one name of a phase, everywhere (breakdown, panels, dialog
 * suggestions, the name sent to billing): its own name, else a descriptive
 * label: "Free trial" (free from month 1), "Free", "50% off", "$20.00 off",
 * "Set price $110.00". Null when nothing is known about it (a regular gap).
 */
export function phaseLabel(t: Translate, phase: { name?: string | null; adjustmentType?: string | null; value?: number | null; currencyCode?: string | null; fromMonth?: number | null }): string | null {
  const own = phase.name?.trim()
  if (own) return own
  if (!phase.adjustmentType || phase.value == null || !Number.isFinite(phase.value)) return null
  if (phase.adjustmentType === 'price_override' && phase.value === 0) {
    return (phase.fromMonth ?? 1) === 1 ? t('cpq.priceDialog.names.freeTrial', 'Free trial') : t('cpq.priceDialog.names.free', 'Free')
  }
  if (phase.adjustmentType === 'discount_percent') return t('cpq.priceDialog.names.percentOff', '{value}% off', { value: phase.value })
  if (phase.adjustmentType === 'discount_absolute') return t('cpq.priceDialog.names.amountOff', '{value} off', { value: moneyText(phase.value, phase.currencyCode) })
  if (phase.adjustmentType === 'price_override') return t('cpq.priceDialog.names.setPrice', 'Set price {value}', { value: moneyText(phase.value, phase.currencyCode) })
  return null
}

/** Name of a schedule segment: its phase name, else what priced it, else "Regular price" / "Price rule". */
export function segmentLabel(t: Translate, segment: { fromMonth: number; toMonth: number | null; source: string; name?: string | null; adjustmentType?: string | null; adjustmentValue?: number | null }, currencyCode?: string | null): string {
  const named = phaseLabel(t, { name: segment.name, adjustmentType: segment.source === 'manual' ? segment.adjustmentType : null,
    value: segment.adjustmentValue, currencyCode, fromMonth: segment.fromMonth })
  if (named) return named
  if (segment.source === 'manual') return t('cpq.phases.negotiatedPrice', 'Negotiated price')
  if (segment.source === 'rule' && segment.toMonth !== null) return t('cpq.phases.rulePrice', 'Price rule')
  return t('cpq.phases.regularPrice', 'Regular price')
}

// ─── Labels of codes ─────────────────────────────────────────────────

/** Quote status as a translated label (locked-adjustment tooltip, AI card). */
export function quoteStatusLabel(t: Translate, status: string | null | undefined): string {
  switch (status) {
    case 'new': return t('cpq.quotes.status.new', 'New')
    case 'incomplete': return t('cpq.quotes.status.incomplete', 'Incomplete')
    case 'ready': return t('cpq.quotes.status.ready', 'Ready')
    case 'in_approval': return t('cpq.quotes.status.in_approval', 'In Approval')
    case 'pre_approved': return t('cpq.quotes.status.pre_approved', 'Pre-approved')
    case 'approved': return t('cpq.quotes.status.approved', 'Approved')
    case 'with_customer': return t('cpq.quotes.status.with_customer', 'With Customer')
    case 'accepted': return t('cpq.quotes.status.accepted', 'Accepted')
    case 'rejected': return t('cpq.quotes.status.rejected', 'Rejected')
    case 'cancelled': return t('cpq.quotes.status.cancelled', 'Cancelled')
    default: return t('cpq.quotes.status.unknown', 'Unknown status')
  }
}

/**
 * Lifecycle status of a product specification as a translated label (list
 * column, detail header and view mode), the same keys as the edit select.
 */
export function specificationLifecycleLabel(t: Translate, status: string | null | undefined): string {
  switch (status) {
    case 'draft': return t('cpq.specifications.lifecycle.draft', 'Draft')
    case 'active': return t('cpq.specifications.lifecycle.active', 'Active')
    case 'deprecated': return t('cpq.specifications.lifecycle.deprecated', 'Deprecated')
    default: return t('cpq.common.unknownStatus', 'Unknown status')
  }
}

/**
 * Lifecycle status of a product offering as a translated label (list column,
 * detail header and view mode, the offerings of a specification), the same
 * keys as the edit select.
 */
export function offeringLifecycleLabel(t: Translate, status: string | null | undefined): string {
  switch (status) {
    case 'draft': return t('cpq.offerings.lifecycle.draft', 'Draft')
    case 'active': return t('cpq.offerings.lifecycle.active', 'Active')
    case 'deprecated': return t('cpq.offerings.lifecycle.deprecated', 'Deprecated')
    default: return t('cpq.common.unknownStatus', 'Unknown status')
  }
}

/** The order status path: happy path in order, then the off-path terminal. */
export const ORDER_PATH_STATUSES = ['draft', 'pending_activation', 'active', 'fulfilled'] as const
export const ORDER_TERMINAL_STATUSES = ['cancelled'] as const

/** CPQ order status as a translated label (status path, header tag). */
export function orderStatusLabel(t: Translate, status: string | null | undefined): string {
  switch (status) {
    case 'draft': return t('cpq.orders.status.draft', 'Draft')
    case 'pending_activation': return t('cpq.orders.status.pending_activation', 'Pending Activation')
    case 'active': return t('cpq.orders.status.active', 'Active')
    case 'fulfilled': return t('cpq.orders.status.fulfilled', 'Fulfilled')
    case 'cancelled': return t('cpq.orders.status.cancelled', 'Cancelled')
    default: return t('cpq.orders.status.unknown', 'Unknown status')
  }
}

/** The customer's display name, else "Unknown customer" (never the customer id). */
export function customerText(t: Translate, name: string | null | undefined): string {
  return name?.trim() || t('cpq.common.unknownCustomer', 'Unknown customer')
}

/** A scheduled stop a status action cancelled (`lineChanges[].cancelledScheduled`). */
export type CancelledScheduledView = { status?: string | null; fromDate?: string | null }

/**
 * "Cancelled scheduled pause from 20 Dec 2026" for each stop a resume
 * cancelled, joined with "; ". Null when there is nothing to show.
 * `formatDay` renders a `YYYY-MM-DD` day in the UI locale.
 */
export function cancelledScheduledText(
  t: Translate,
  entries: ReadonlyArray<CancelledScheduledView> | null | undefined,
  formatDay: (day: string) => string,
): string | null {
  const parts = (entries ?? [])
    .filter((entry) => typeof entry?.fromDate === 'string' && entry.fromDate.length > 0)
    .map((entry) => {
      const date = formatDay(entry.fromDate as string)
      switch (entry.status) {
        case 'paused': return t('cpq.inventory.changeLog.cancelledScheduled.paused', 'Cancelled scheduled pause from {date}', { date })
        case 'suspended': return t('cpq.inventory.changeLog.cancelledScheduled.suspended', 'Cancelled scheduled suspension from {date}', { date })
        case 'grace': return t('cpq.inventory.changeLog.cancelledScheduled.grace', 'Cancelled scheduled grace period from {date}', { date })
        case 'terminated': return t('cpq.inventory.changeLog.cancelledScheduled.terminated', 'Cancelled scheduled termination from {date}', { date })
        default: return t('cpq.inventory.changeLog.cancelledScheduled.other', 'Cancelled scheduled status change from {date}', { date })
      }
    })
  return parts.length > 0 ? parts.join('; ') : null
}

/** A `status` entry of the subscription change log. */
export type StatusChangeView = {
  fromStatus?: string | null
  toStatus?: string | null
  effectiveDate?: string | null
  scheduled?: boolean
  applied?: boolean
  cancelledScheduled?: ReadonlyArray<CancelledScheduledView> | null
}

/**
 * The text of a status change-log entry. A real move reads "Active → Paused
 * from 20 Dec 2026 (scheduled)". A resume that only cancelled a scheduled
 * stop (the status stays the same) reads "Cancelled scheduled pause from
 * 20 Dec 2026" instead of "Active → Active".
 */
export function statusChangeText(
  t: Translate,
  change: StatusChangeView,
  formatDay: (day: string) => string,
  statusLabel: (status: string) => string,
): string {
  const unchanged = !change.fromStatus || change.fromStatus === change.toStatus
  const cancelled = unchanged ? cancelledScheduledText(t, change.cancelledScheduled, formatDay) : null
  if (cancelled) return cancelled
  let text = change.fromStatus ? `${statusLabel(change.fromStatus)} → ` : ''
  text += change.toStatus ? statusLabel(change.toStatus) : ''
  if (change.effectiveDate) text += ` ${t('cpq.inventory.statusActions.period.from', 'from {from}', { from: formatDay(change.effectiveDate) })}`
  if (change.scheduled) text += ` (${t('cpq.inventory.statusActions.scheduledShort', 'scheduled')})`
  if (change.applied) text += ` (${t('cpq.inventory.statusActions.appliedShort', 'applied on its date')})`
  return text
}

/** A device entry of an ARC change log (Walix item 4). */
export type AssetChangeView = { action: string; status?: string | null }

export const ASSET_CHANGE_ACTIONS = ['add_asset', 'retire_asset', 'move_asset'] as const

export function isAssetChangeAction(action: unknown): action is (typeof ASSET_CHANGE_ACTIONS)[number] {
  return typeof action === 'string' && (ASSET_CHANGE_ACTIONS as readonly string[]).includes(action)
}

/**
 * The text of a device entry: "device added (Pending)", "device taken back
 * (Returned)", or "device kept for the new item" when a plan change moved the
 * customer's loaned device to the new plan's bundle. Null for other entries.
 */
export function assetChangeText(t: Translate, change: AssetChangeView, statusLabel: (status: string) => string): string | null {
  const status = change.status ? statusLabel(change.status) : null
  switch (change.action) {
    case 'add_asset':
      return status
        ? t('cpq.inventory.changeLog.asset.addedWithStatus', 'device added ({status})', { status })
        : t('cpq.inventory.changeLog.asset.added', 'device added')
    case 'retire_asset':
      return status
        ? t('cpq.inventory.changeLog.asset.retiredWithStatus', 'device taken back ({status})', { status })
        : t('cpq.inventory.changeLog.asset.retired', 'device taken back')
    case 'move_asset':
      return t('cpq.inventory.changeLog.asset.moved', 'device kept for the new item')
    default:
      return null
  }
}

/** Line action badge: add / modify / cancel. */
export function lineActionLabel(t: Translate, action: string | null | undefined): string {
  switch (action) {
    case 'add': return t('cpq.lines.action.add', 'new')
    case 'modify': return t('cpq.lines.action.modify', 'change')
    case 'cancel': return t('cpq.lines.action.cancel', 'cancel')
    default: return t('cpq.lines.action.other', 'other')
  }
}

/** A charge's pricing method (charge model or price source) as a label; absent = flat fee. */
export function pricingMethodLabel(t: Translate, method: string | null | undefined): string {
  switch (method ?? 'flat') {
    case 'flat': return t('cpq.offerings.chargeModel.flat', 'Flat Fee')
    case 'per_unit': return t('cpq.offerings.chargeModel.perUnit', 'Per Unit')
    case 'volume': return t('cpq.offerings.chargeModel.volume', 'Volume-based')
    case 'tiered': return t('cpq.offerings.chargeModel.tiered', 'Tiered')
    case 'fixed': return t('cpq.offerings.pricingMethod.fixed', 'Fixed Price')
    case 'table': return t('cpq.offerings.pricingMethod.table', 'Table Lookup')
    default: return t('cpq.charges.pricingMethodOther', 'Other pricing')
  }
}

/** English labels of the seeded reasons (`DEFAULT_ADJUSTMENT_REASONS`). */
const SEEDED_REASON_LABELS: Record<string, string> = {
  competitive_match: 'Competitive match', volume_commitment: 'Volume commitment', loyalty: 'Loyalty', promotion: 'Promotion',
  strategic_deal: 'Strategic deal', price_correction: 'Price correction', other: 'Other',
}

function seededReasonText(t: Translate, code: string): string | null {
  switch (code) {
    case 'competitive_match': return t('cpq.priceAdjustments.reasons.competitive_match', 'Competitive match')
    case 'volume_commitment': return t('cpq.priceAdjustments.reasons.volume_commitment', 'Volume commitment')
    case 'loyalty': return t('cpq.priceAdjustments.reasons.loyalty', 'Loyalty')
    case 'promotion': return t('cpq.priceAdjustments.reasons.promotion', 'Promotion')
    case 'strategic_deal': return t('cpq.priceAdjustments.reasons.strategic_deal', 'Strategic deal')
    case 'price_correction': return t('cpq.priceAdjustments.reasons.price_correction', 'Price correction')
    case 'other': return t('cpq.priceAdjustments.reasons.other', 'Other')
    default: return null
  }
}

/**
 * A reason's label. A seeded reason whose dictionary label is still the
 * seeded English one shows in the UI language; a label the tenant renamed
 * is shown as typed. Never the raw code: an unknown code without a label
 * reads "Unknown reason".
 */
export function reasonText(t: Translate, code: string | null | undefined, dictionaryLabel?: string | null): string {
  const label = dictionaryLabel?.trim()
  const seeded = code ? seededReasonText(t, code) : null
  if (seeded && (!label || label === SEEDED_REASON_LABELS[code ?? ''])) return seeded
  return label || t('cpq.priceAdjustments.reasons.unknown', 'Unknown reason')
}

/** Author of an adjustment: name, else email, else "Unknown user" (never the user id). */
export function authorText(t: Translate, row: { createdByName?: string | null; createdByEmail?: string | null }): string {
  return row.createdByName?.trim() || row.createdByEmail?.trim() || t('cpq.priceAdjustments.panel.unknownAuthor', 'Unknown user')
}

// ─── Inventory and ARC labels ────────────────────────────────────────

/** Asset types (`CpqInventoryAsset.assetType`, the validators' enum). */
export const ASSET_TYPES = ['one_time', 'license', 'physical', 'logical'] as const

/** Asset type as a translated label (asset list, detail tag, customer tab). */
export function assetTypeLabel(t: Translate, type: string | null | undefined): string {
  switch (type) {
    case 'one_time': return t('cpq.inventory.assetType.one_time', 'One-time')
    case 'license': return t('cpq.inventory.assetType.license', 'License')
    case 'physical': return t('cpq.inventory.assetType.physical', 'Physical')
    case 'logical': return t('cpq.inventory.assetType.logical', 'Logical')
    default: return t('cpq.inventory.assetType.other', 'Other type')
  }
}

/** Charge type of a stored charge (mrc / nrc / usage) as a translated label. */
export function chargeTypeLabel(t: Translate, type: string | null | undefined): string {
  switch (type) {
    case 'mrc': return t('cpq.charges.chargeType.mrc', 'MRC')
    case 'nrc': return t('cpq.charges.chargeType.nrc', 'NRC')
    case 'usage': return t('cpq.charges.chargeType.usage', 'Usage')
    default: return t('cpq.charges.chargeType.other', 'Other charge')
  }
}

/** ARC quote type (amend / renew / cancel) as a translated label. */
export function quoteTypeLabel(t: Translate, type: string | null | undefined): string {
  switch (type) {
    case 'amend': return t('cpq.quotes.type.amend', 'amend')
    case 'renew': return t('cpq.quotes.type.renew', 'renew')
    case 'cancel': return t('cpq.quotes.type.cancel', 'cancel')
    default: return t('cpq.quotes.type.other', 'other change')
  }
}

/** ARC cancellation reason (`ARC_REASON_CODES`) as a translated label. */
export function arcReasonLabel(t: Translate, code: string | null | undefined): string {
  switch (code) {
    case 'upgrade': return t('cpq.quotes.arc.drawer.reasons.upgrade', 'Upgrade')
    case 'downgrade': return t('cpq.quotes.arc.drawer.reasons.downgrade', 'Downgrade')
    case 'config-change': return t('cpq.quotes.arc.drawer.reasons.configChange', 'Configuration change')
    case 'price-adjustment': return t('cpq.quotes.arc.drawer.reasons.priceAdjustment', 'Price adjustment')
    case 'term-extension': return t('cpq.quotes.arc.drawer.reasons.termExtension', 'Term extension')
    case 'term-reduction': return t('cpq.quotes.arc.drawer.reasons.termReduction', 'Term reduction')
    case 'consolidation': return t('cpq.quotes.arc.drawer.reasons.consolidation', 'Consolidation')
    case 'customer-request': return t('cpq.quotes.arc.drawer.reasons.customerRequest', 'Customer request')
    case 'non-payment': return t('cpq.quotes.arc.drawer.reasons.nonPayment', 'Non-payment')
    case 'contract-breach': return t('cpq.quotes.arc.drawer.reasons.contractBreach', 'Contract breach')
    case 'other': return t('cpq.quotes.arc.drawer.reasons.other', 'Other')
    default: return t('cpq.quotes.arc.drawer.reasons.unknown', 'Unknown reason')
  }
}

/** Select options of the ARC cancellation reasons, in the server's order. */
export function arcReasonOptions(t: Translate): Array<{ value: string; label: string }> {
  return ARC_REASON_CODES.map((value) => ({ value, label: arcReasonLabel(t, value) }))
}

/** A step of the ARC drawer (`ArcQuoteConfigurator`) as a translated name. */
export function arcStepLabel(t: Translate, step: string | null | undefined): string {
  switch (step) {
    case 'pick-action': return t('cpq.quotes.arc.drawer.steps.pickAction', 'Choose the change')
    case 'pick-targets': return t('cpq.quotes.arc.drawer.steps.pickTargets', 'Choose subscriptions')
    case 'config-renew': return t('cpq.quotes.arc.drawer.steps.configRenew', 'New term')
    case 'config-cancel': return t('cpq.quotes.arc.drawer.steps.configCancel', 'Cancellation details')
    case 'config-amend': return t('cpq.quotes.arc.drawer.steps.configAmend', 'Effective date')
    case 'review': return t('cpq.quotes.arc.drawer.steps.review', 'Review')
    case 'submitting': return t('cpq.quotes.arc.drawer.steps.submitting', 'Submitting')
    case 'done': return t('cpq.quotes.arc.drawer.steps.done', 'Done')
    default: return t('cpq.quotes.arc.drawer.steps.other', 'Next step')
  }
}

// ─── Configuration of a line, subscription item or asset ─────────────

/**
 * Keys CPQ writes into a line's `configuration` for itself (the order line
 * stamps `offeringName`): never shown as configuration. Any key that starts
 * with `_` (the ARC markers `_arcMirroredName`, `_arcPriceFrozen`, ...) is
 * internal too.
 */
export const INTERNAL_CONFIGURATION_KEYS: readonly string[] = ['offeringCode', 'offeringId', 'offeringName']

/** The attribute of a specification that names a configuration key. */
export type ConfigurationAttribute = {
  code: string
  name: string
  attributeType?: string | null
  options?: ReadonlyArray<{ value: string; label: string }> | null
}

export type ConfigurationEntry = { key: string; label: string; value: string }

/** `bandwidthMbps` / `access_type` read as "Bandwidth mbps" / "Access type" when no attribute names them. */
function humanizeKey(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key
}

function configurationValueText(t: Translate, value: unknown, attribute: ConfigurationAttribute | undefined): string {
  const optionText = (raw: unknown) => {
    const text = String(raw)
    return attribute?.options?.find((option) => option.value === text)?.label ?? text
  }
  if (typeof value === 'boolean') return value ? t('cpq.common.yes', 'Yes') : t('cpq.common.no', 'No')
  if (Array.isArray(value)) return value.map(optionText).join(', ')
  if (typeof value === 'object' && value !== null) return JSON.stringify(value)
  return optionText(value)
}

/**
 * The configuration a person reads: internal keys left out, each key named
 * by its specification attribute (else the key in words), option values as
 * their labels, reference ids as their stored label (`lib/referenceLabels.ts`),
 * booleans as Yes / No. Empty values are left out.
 */
export function configurationEntries(
  t: Translate,
  configuration: Record<string, unknown> | null | undefined,
  attributes: ReadonlyArray<ConfigurationAttribute> = [],
): ConfigurationEntry[] {
  const byCode = new Map(attributes.map((attribute) => [attribute.code, attribute]))
  return Object.entries(configuration ?? {})
    .filter(([key, value]) => !key.startsWith('_') && !INTERNAL_CONFIGURATION_KEYS.includes(key) && value !== null && value !== undefined && value !== '')
    .map(([key, value]) => {
      const attribute = byCode.get(key)
      // A reference value reads as the label its writer stored with it (`_referenceLabels`), not as the id.
      const referenceLabel = typeof value === 'string' ? referenceLabelOf(configuration, key) : null
      return { key, label: attribute?.name?.trim() || humanizeKey(key), value: referenceLabel ?? configurationValueText(t, value, attribute) }
    })
}
