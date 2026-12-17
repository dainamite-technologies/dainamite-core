import { formatBillingDay } from './displayDate'
import { formatBillingMoney } from './displayMoney'
import type { ItemStatus, StatusChargeBehavior } from './itemStatusPeriods'
import type { PhaseDurationUnit, PhasePriceType } from './pricePhases'
import { ownBillingPeriod, type OwnPeriodUnit } from './itemStatusLabel'
import { countText } from './plurals'

/**
 * Translated labels of a billing line: type, status, charging, own billing
 * period, price phase name / price / duration. Pure: the caller passes its
 * translate function, so the admin UI (`useT()`), the AI tools
 * (`resolveTranslations()`) and invoice lines (the document language) print
 * the same words. Never returns a raw enum code or an id.
 */

export type LabelTranslate = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export function itemTypeLabel(t: LabelTranslate, type: string | null | undefined): string {
  switch (type) {
    case 'one_time':
      return t('billing.items.form.type.one_time', 'One-time charge')
    case 'recurring':
      return t('billing.items.form.type.recurring', 'Recurring (per cycle)')
    case 'usage':
      return t('billing.items.form.type.usage', 'Usage (metered)')
    default:
      return t('billing.items.type.unknown', 'Unknown type')
  }
}

/**
 * Short line type for a tag (invoice and statement lines, the items list):
 * "Recurring", "One-time", "Usage", and on invoice lines "Top-up" (receipt)
 * and "Manual". An unknown type reads "Unknown type".
 */
export function itemTypeTagLabel(t: LabelTranslate, type: string | null | undefined): string {
  switch (type) {
    case 'one_time':
      return t('billing.items.type.one_time', 'One-time')
    case 'recurring':
      return t('billing.items.type.recurring', 'Recurring')
    case 'usage':
      return t('billing.items.type.usage', 'Usage')
    // Invoice lines only: a top-up receipt line and an operator-added line.
    case 'receipt':
      return t('billing.items.type.receipt', 'Top-up')
    case 'manual':
      return t('billing.items.type.manual', 'Manual')
    default:
      return t('billing.items.type.unknown', 'Unknown type')
  }
}

export function statusLabel(t: LabelTranslate, status: ItemStatus | string | null | undefined): string {
  switch (status) {
    case 'paused':
      return t('billing.items.status.paused', 'Paused')
    case 'suspended':
      return t('billing.items.status.suspended', 'Suspended')
    case 'grace':
      return t('billing.items.status.grace', 'Grace period')
    default:
      return t('billing.items.status.unknown', 'Unknown status')
  }
}

/** What a status period does to the recurring charge. Grace is a flag only. */
export function chargeBehaviorLabel(
  t: LabelTranslate,
  status: ItemStatus | string | null | undefined,
  behavior: StatusChargeBehavior | string | null | undefined,
): string {
  if (status === 'grace') return t('billing.items.status.charge.flag_only', 'Billed normally')
  const effective = behavior ?? (status === 'paused' ? 'no_charge' : 'charge')
  return effective === 'no_charge'
    ? t('billing.items.status.charge.no_charge', 'No charge')
    : t('billing.items.status.charge.charge', 'Keep charging')
}

/** Why a line was skipped by the account bulk status action. */
export function bulkSkipReasonLabel(t: LabelTranslate, reason: string): string {
  switch (reason) {
    case 'read_only':
      return t('billing.accounts.items.bulk_status.reason.read_only', 'CPQ line: its status comes from the CPQ subscription')
    case 'overlap':
      return t('billing.accounts.items.bulk_status.reason.overlap', 'Already has a status in that period')
    case 'ended':
      return t('billing.accounts.items.bulk_status.reason.ended', 'Ended before the start date')
    case 'not_recurring':
      return t('billing.accounts.items.bulk_status.reason.not_recurring', 'Usage line: billed from usage, never paused')
    default:
      return t('billing.accounts.items.bulk_status.reason.other', 'Cannot take this status')
  }
}

const UNIT_WORDS: Record<OwnPeriodUnit, { one: string; other: string }> = {
  day: { one: 'day', other: 'days' },
  week: { one: 'week', other: 'weeks' },
  month: { one: 'month', other: 'months' },
  year: { one: 'year', other: 'years' },
}

function isUnit(unit: string): unit is OwnPeriodUnit {
  return Object.prototype.hasOwnProperty.call(UNIT_WORDS, unit)
}

/** "every year", "every 3 months", Polish "co 3 miesiące" / "co 5 lat": plural form from `locale`. */
export function periodEveryLabel(t: LabelTranslate, unit: OwnPeriodUnit, count: number, locale?: string | null): string {
  const words = UNIT_WORDS[unit]
  return countText(t, `billing.items.period.every.${unit}`, { one: `every ${words.one}`, other: `every {count} ${words.other}` }, count, locale)
}

/** Own billing period of a line, or "Same as account". */
export function ownPeriodLabel(
  t: LabelTranslate,
  unit: string | null | undefined,
  interval: number | string | null | undefined,
  locale?: string | null,
): string {
  const own = ownBillingPeriod(unit, interval)
  return own ? periodEveryLabel(t, own.unit, own.count, locale) : t('billing.items.period.same_as_account', 'Same as account')
}

/**
 * The bare unit word for a number typed next to it ("1 month", "3 months",
 * Polish "1 miesiąc" / "2 miesiące" / "5 miesięcy"): unit pickers of the item form.
 */
export function unitWordLabel(t: LabelTranslate, unit: OwnPeriodUnit | PhaseDurationUnit | string, count: number, locale?: string | null): string {
  if (!isUnit(unit)) return unit
  return countText(t, `billing.items.unit.${unit}`, UNIT_WORDS[unit], count, locale)
}

/** True when the phase charges nothing: `free`, a fixed price of 0 or 100% off. */
export function isFreePhase(priceType: PhasePriceType | string, value?: number | string | null): boolean {
  if (priceType === 'free') return true
  if (value === null || value === undefined || value === '') return false
  const n = Number(value)
  if (!Number.isFinite(n)) return false
  if (priceType === 'fixed') return n === 0
  if (priceType === 'percent_off') return n >= 100
  return false
}

/**
 * Name of a phase: its own name, else "Free period" for a phase that charges
 * nothing (see `isFreePhase`), else "Phase N" (N = 1-based position). The one
 * fallback used by the item screens, the invoice lines and the AI tools.
 */
export function phaseName(
  t: LabelTranslate,
  name: string | null | undefined,
  index: number,
  priceType: PhasePriceType | string,
  value?: number | string | null,
): string {
  const own = typeof name === 'string' ? name.trim() : ''
  if (own) return own
  if (isFreePhase(priceType, value)) return t('billing.items.phases.default_name_free', 'Free period')
  return t('billing.items.phases.default_name', 'Phase {n}', { n: index + 1 })
}

export function phasePriceTypeLabel(t: LabelTranslate, type: PhasePriceType | string): string {
  switch (type) {
    case 'free':
      return t('billing.items.phases.price.free', 'Free')
    case 'fixed':
      return t('billing.items.phases.price.fixed', 'Fixed price')
    case 'percent_off':
      return t('billing.items.phases.price.percent_off', '% off')
    case 'amount_off':
      return t('billing.items.phases.price.amount_off', 'Amount off')
    default:
      return t('billing.items.phases.price.unknown', 'Unknown price type')
  }
}

/** "Free", "79,900.00 COP", "20% off", "5.00 EUR off". */
export function phasePriceText(
  t: LabelTranslate,
  priceType: PhasePriceType | string,
  value: number | null | undefined,
  currencyCode?: string | null,
  locale?: string | null,
): string {
  const amount = formatBillingMoney(value ?? 0, currencyCode ?? null, locale)
  switch (priceType) {
    case 'free':
      return t('billing.items.phases.price.free', 'Free')
    case 'fixed':
      return amount
    case 'percent_off':
      return t('billing.items.phases.price.percent_off_value', '{value}% off', { value: value ?? 0 })
    case 'amount_off':
      return t('billing.items.phases.price.amount_off_value', '{amount} off', { amount })
    default:
      return t('billing.items.phases.price.unknown', 'Unknown price type')
  }
}

/** "1 month", "3 months", Polish "2 lata" / "5 lat": plural form from `locale`. */
export function phaseDurationLabel(t: LabelTranslate, unit: PhaseDurationUnit | string, count: number, locale?: string | null): string {
  if (!isUnit(unit)) return String(count)
  const words = UNIT_WORDS[unit]
  return countText(t, `billing.items.phases.duration.${unit}`, { one: `{count} ${words.one}`, other: `{count} ${words.other}` }, count, locale)
}

/** "1 Dec 2026 - 31 Dec 2026", or "from 1 Dec 2026" for an open end. */
export function dayRangeLabel(
  t: LabelTranslate,
  from: string | Date | null | undefined,
  to: string | Date | null | undefined,
  locale?: string | null,
): string {
  const start = formatBillingDay(from, locale)
  if (!to) return t('billing.items.range.open', 'from {from}, open-ended', { from: start })
  return t('billing.items.range.closed', '{from} to {to}', { from: start, to: formatBillingDay(to, locale) })
}

/**
 * Tooltip of a status pill: the period in words, what it does to the charge
 * and the operator's reason ("1 Dec 2026 to 31 Dec 2026, No charge. Reason: Travel").
 */
export function statusPeriodTooltip(
  t: LabelTranslate,
  period: { status: string; fromDate: string; toDate: string | null; chargeBehavior?: string | null; reason?: string | null },
  locale?: string | null,
): string {
  const text = t('billing.items.status.tooltip', '{dates}, {charging}', {
    dates: dayRangeLabel(t, period.fromDate, period.toDate, locale),
    charging: chargeBehaviorLabel(t, period.status, period.chargeBehavior ?? null),
  })
  const reason = period.reason?.trim()
  return reason ? `${text}. ${t('billing.items.status.tooltip_reason', 'Reason: {reason}', { reason })}` : text
}
