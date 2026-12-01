/**
 * Readable views of a billing line's schedule for the AI tools: what the
 * approval card shows and what the tools return. Every value an operator may
 * see is a name or a translated label (status, charging, billing period,
 * phase price, money with currency, localized dates); ids stay in the tool
 * result next to those names, because agents need them for follow-up calls.
 * Pure: the caller passes the translator and locale (`resolveTranslations()`).
 */
import { formatBillingDay } from '../lib/displayDate'
import { formatBillingMoney } from '../lib/displayMoney'
import {
  chargeBehaviorLabel,
  dayRangeLabel,
  ownPeriodLabel,
  phaseDurationLabel,
  phaseName,
  phasePriceText,
  phasePriceTypeLabel,
  statusLabel,
  type LabelTranslate,
} from '../lib/itemLabels'
import { resolvePhases, type PhaseDefinition } from '../lib/pricePhases'
import { shiftIsoDay } from '../lib/itemStatusLabel'
import { asRecordArray } from './_shared'

export type ViewContext = { t: LabelTranslate; locale: string | null }

type Row = Record<string, unknown>

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return null
}

function day(value: unknown): string | null {
  const s = str(value)
  return s ? s.slice(0, 10) : null
}

/** The line name, never its id. */
export function lineName(view: ViewContext, row: Row | null | undefined): string {
  return str(row?.description) ?? view.t('billing.ai.unknown_line', 'Unknown line')
}

export function accountName(view: ViewContext, row: Row | null | undefined): string {
  return str(row?.bill_account_name) ?? view.t('billing.ai.unknown_account', 'Unknown account')
}

function regularPrice(row: Row): number | null {
  const rate = (row.rate_json ?? null) as Row | null
  return rate ? num(rate.unit_price) : null
}

function currency(row: Row): string | null {
  return str(row.bill_account_currency)
}

export type PhaseReadout = {
  position: number
  name: string | null
  displayName: string
  durationUnit: string | null
  durationCount: number | null
  untilDate: string | null
  lengthLabel: string
  startDate: string | null
  endDate: string | null
  datesLabel: string | null
  priceType: string
  priceTypeLabel: string
  value: number | null
  priceLabel: string
  summary: string
}

/** One phase, structured and as a sentence: "Free trial: Free, 1 month (12/1/2026 to 12/31/2026)". */
export function phaseReadout(
  view: ViewContext,
  phase: {
    name: string | null
    durationUnit?: string | null
    durationCount?: number | null
    untilDate?: string | null
    startDate: string | null
    endDate: string | null
    priceType: string
    value: number | null
  },
  index: number,
  currencyCode: string | null,
): PhaseReadout {
  const { t, locale } = view
  const displayName = phaseName(t, phase.name, index, phase.priceType, phase.value)
  const lengthLabel =
    phase.durationUnit && phase.durationCount
      ? phaseDurationLabel(t, phase.durationUnit, phase.durationCount, locale)
      : t('billing.ai.phase.until', 'until {date}', { date: formatBillingDay(phase.untilDate ?? phase.endDate, locale) })
  const priceLabel = phasePriceText(t, phase.priceType, phase.value, currencyCode, locale)
  const datesLabel = phase.startDate && phase.endDate ? dayRangeLabel(t, phase.startDate, phase.endDate, locale) : null
  return {
    position: index + 1,
    name: phase.name,
    displayName,
    durationUnit: phase.durationUnit ?? null,
    durationCount: phase.durationCount ?? null,
    untilDate: phase.untilDate ?? null,
    lengthLabel,
    startDate: phase.startDate,
    endDate: phase.endDate,
    datesLabel,
    priceType: phase.priceType,
    priceTypeLabel: phasePriceTypeLabel(t, phase.priceType),
    value: phase.value,
    priceLabel,
    summary: datesLabel
      ? t('billing.ai.phase.summary', '{name}: {price}, {length} ({dates})', { name: displayName, price: priceLabel, length: lengthLabel, dates: datesLabel })
      : t('billing.ai.phase.summary_undated', '{name}: {price}, {length}', { name: displayName, price: priceLabel, length: lengthLabel }),
  }
}

/** The saved phases of an items-list row (`phases[]` with computed dates). */
function savedPhases(view: ViewContext, row: Row): PhaseReadout[] {
  return asRecordArray(row.phases)
    .slice()
    .sort((a, b) => (num(a.sequence) ?? 0) - (num(b.sequence) ?? 0))
    .map((p, index) =>
      phaseReadout(
        view,
        {
          name: str(p.name),
          durationUnit: str(p.durationUnit),
          durationCount: num(p.durationCount),
          untilDate: day(p.untilDate),
          startDate: day(p.startDate),
          endDate: day(p.endDate),
          priceType: str(p.priceType) ?? 'free',
          value: num(p.value),
        },
        index,
        currency(row),
      ),
    )
}

/** Phases as an agent would send them, resolved to dates from the item's bill start. */
export function proposedPhases(view: ViewContext, row: Row, phases: readonly PhaseDefinition[]): PhaseReadout[] {
  const start = day(row.bill_start_date)
  const resolved = start ? resolvePhases(start, phases) : []
  return phases.map((phase, index) => {
    const dated = resolved.find((r) => r.index === index)
    return phaseReadout(
      view,
      {
        name: phase.name?.trim() ? phase.name.trim() : null,
        durationUnit: phase.durationUnit ?? null,
        durationCount: phase.durationCount ?? null,
        untilDate: typeof phase.endDate === 'string' ? phase.endDate : null,
        startDate: dated ? dated.start.toISOString().slice(0, 10) : null,
        endDate: dated ? dated.end.toISOString().slice(0, 10) : null,
        priceType: phase.priceType,
        value: phase.priceType === 'free' ? null : num(phase.value),
      },
      index,
      currency(row),
    )
  })
}

export type StatusReadout = {
  id: string | null
  status: string
  statusLabel: string
  fromDate: string | null
  toDate: string | null
  datesLabel: string
  chargeBehavior: string | null
  chargeLabel: string
  reason: string | null
  summary: string
}

export function statusReadout(view: ViewContext, period: Row): StatusReadout {
  const { t, locale } = view
  const status = str(period.status) ?? ''
  const fromDate = day(period.fromDate ?? period.from_date)
  const toDate = day(period.toDate ?? period.to_date)
  const behavior = str(period.chargeBehavior ?? period.charge_behavior)
  const label = statusLabel(t, status)
  const datesLabel = dayRangeLabel(t, fromDate, toDate, locale)
  const chargeLabel = chargeBehaviorLabel(t, status, behavior)
  return {
    id: str(period.id),
    status,
    statusLabel: label,
    fromDate,
    toDate,
    datesLabel,
    chargeBehavior: behavior,
    chargeLabel,
    reason: str(period.reason),
    summary: t('billing.ai.status.summary', '{status}, {dates}, {charge}', { status: label, dates: datesLabel, charge: chargeLabel }),
  }
}

export type ItemScheduleReadout = {
  id: string | null
  description: string
  account: { id: string | null; name: string }
  currency: string | null
  type: string | null
  billStartDate: string | null
  billEndDate: string | null
  regularPrice: { amount: number | null; label: string }
  billingPeriod: { unit: string | null; interval: number | null; label: string }
  billedToDate: string | null
  billedThroughLabel: string
  phasesEnabled: boolean
  phases: PhaseReadout[]
  regularPriceFrom: string | null
  statusPeriods: StatusReadout[]
}

/** The whole readable schedule of an items-list row (`GET /api/billing/items`). */
export function itemScheduleReadout(view: ViewContext, row: Row): ItemScheduleReadout {
  const { t, locale } = view
  const phases = savedPhases(view, row)
  const lastEnd = phases.length > 0 ? phases[phases.length - 1].endDate : null
  const price = regularPrice(row)
  const billedTo = day(row.billed_to_date)
  const unit = str(row.billing_period_unit)
  const interval = num(row.billing_period_interval)
  return {
    id: str(row.id),
    description: lineName(view, row),
    account: { id: str(row.bill_account_id), name: accountName(view, row) },
    currency: currency(row),
    type: str(row.type),
    billStartDate: day(row.bill_start_date),
    billEndDate: day(row.bill_end_date),
    regularPrice: {
      amount: price,
      label: price === null ? t('billing.ai.no_price', 'No price') : formatBillingMoney(price, currency(row), locale),
    },
    billingPeriod: { unit, interval, label: ownPeriodLabel(t, unit, interval, locale) },
    billedToDate: billedTo,
    billedThroughLabel: billedTo
      ? t('billing.ai.billed_through', 'Invoiced through {date}', { date: formatBillingDay(billedTo, locale) })
      : t('billing.ai.not_billed', 'Not invoiced yet'),
    phasesEnabled: Boolean(row.phases_enabled ?? row.phasesEnabled),
    phases,
    regularPriceFrom: lastEnd ? shiftIsoDay(lastEnd, 1) : null,
    statusPeriods: asRecordArray(row.statusPeriods).map((p) => statusReadout(view, p)),
  }
}

/** Phase sentences for the approval card, or "Off". */
export function phaseCardValue(view: ViewContext, enabled: boolean, phases: readonly PhaseReadout[]): string[] | string {
  if (!enabled) return view.t('billing.items.phases.off', 'Off')
  if (phases.length === 0) return view.t('billing.ai.phases.none', 'No phases')
  return phases.map((p) => p.summary)
}
