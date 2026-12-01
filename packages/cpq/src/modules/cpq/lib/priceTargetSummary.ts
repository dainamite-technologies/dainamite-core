/**
 * Negotiated prices described by name, for the AI tools (`cpq.list_price_adjustments`,
 * `cpq.set_line_price`) and anything else that relays them to a person: the
 * line (offering) name, the target as "Whole line · recurring" / "Charge ·
 * Setup fee", every phase with its month range, name and resulting price
 * with currency, the reason label and the author. Ids stay next to the names.
 *
 * Pure (no ORM, no DI). Texts go through an injected `translate`; the AI
 * tools pass the operator's language (`ai-tools/_i18n.ts` `toolText()`).
 */
import { groupByTarget, groupSummary, kindOfTarget, targetName, type StoredRow } from './priceDialogView'
import { isAboveStandard, type AdjustmentType } from './priceAdjustmentView'
import { segmentAt, type ChargeScheduleSegment } from './priceSchedule'
import { isOnTarget, type PriceTarget, type TargetPhase, type TargetThen } from './targetPrice'
import { authorText, moneyText, phaseLabel, reasonText, type Translate } from './viewText'

export type SummaryCharge = {
  chargeCode: string
  chargeName?: string | null
  chargeType: 'nrc' | 'mrc' | 'usage'
  unitPrice?: number
  totalPrice?: number | null
  standardTotalPrice?: number | null
  schedule?: ChargeScheduleSegment[]
}
export type SummaryLine = { lineId: string; offeringName?: string | null; parentLineId?: string | null; quantity?: number | null; termMonths?: number | null; charges?: SummaryCharge[] | null }
export type SummaryQuote = { currencyCode?: string | null; lines?: SummaryLine[] | null }
export type SummaryReason = { value: string; label: string; active?: boolean }

export type Money = { amount: number; currencyCode: string | null; text: string }

export type PhaseView = {
  fromMonth: number
  /** Inclusive; null = to the end (the regular price, or the Then price). */
  toMonth: number | null
  /** "Months 2-4", "Month 1", "From month 5", or "Every month" for a One price. */
  months: string
  /** The phase name as billing gets it; "Regular price" for a gap or the regular tail. */
  name: string
  /** `regular` = no negotiated price in these months. */
  adjustmentType: 'regular' | AdjustmentType
  value: number | null
  /** What the target's charges cost in the first month of the phase (all line quantities, per billing period). */
  resultingPrice: Money | null
  adjustmentId: string | null
}

export type TargetView = {
  target: PriceTarget
  lineId: string
  lineName: string
  chargeName: string | null
  /** "Whole line · recurring", "Charge · Setup fee", "Removed charge". */
  appliesTo: string
  /** "2 phases: Free trial (month 1) → 50% off (months 2-4), then regular". */
  summary: string
  phases: PhaseView[]
  reason: { code: string; label: string; note: string | null }
  author: { name: string; email: string | null; userId: string | null }
  updatedAt: string | null
  adjustmentIds: string[]
}

const CHARGE_TYPE_OF: Record<string, 'mrc' | 'nrc' | null> = { mrc: 'mrc', nrc: 'nrc' }

function lineOf(quote: SummaryQuote, lineId: string): SummaryLine | undefined {
  return (quote.lines ?? []).find((line) => line.lineId === lineId)
}

/** The charges a target prices: the line's (bundle's) charges of its type, or the one charge. */
export function targetCharges(quote: SummaryQuote, target: PriceTarget): Array<{ line: SummaryLine; charge: SummaryCharge }> {
  const line = lineOf(quote, target.quoteLineId)
  if (!line) return []
  // A line adjustment on a bundle parent covers the whole bundle (spec F-D3): the line and its descendants.
  const scope = [line]
  if (target.level === 'line') {
    for (let index = 0; index < scope.length; index++) {
      for (const child of quote.lines ?? []) if (child.parentLineId === scope[index].lineId && !scope.includes(child)) scope.push(child)
    }
  }
  const filter = target.level === 'line' ? CHARGE_TYPE_OF[target.chargeTypeFilter ?? ''] ?? null : null
  return scope.flatMap((entry) => (entry.charges ?? [])
    .filter((charge) => charge.chargeType !== 'usage')
    .filter((charge) => (target.level === 'charge' ? charge.chargeCode === target.chargeCode : !filter || charge.chargeType === filter))
    .map((charge) => ({ line: entry, charge })))
}

/** The target's total in `month` (all line quantities): every charge at the price of its schedule segment. */
export function targetPriceAt(quote: SummaryQuote, target: PriceTarget, month: number): Money | null {
  const charges = targetCharges(quote, target)
  if (!charges.length) return null
  let amount = 0
  for (const { line, charge } of charges) {
    const segment = charge.schedule?.length ? segmentAt(charge.schedule, month) : undefined
    const price = segment ? segment.totalPrice ?? segment.unitPrice : charge.totalPrice ?? charge.unitPrice ?? 0
    amount += Number(price ?? 0) * (line.quantity ?? 1)
  }
  amount = Math.round(amount * 100) / 100
  const currencyCode = quote.currencyCode ?? null
  return { amount, currencyCode, text: moneyText(amount, currencyCode) }
}

/** Names of the target's charges priced above their standard price in any month. */
export function aboveStandardCharges(t: Translate, quote: SummaryQuote, target: PriceTarget): string[] {
  const names: string[] = []
  for (const { charge } of targetCharges(quote, target)) {
    const segments = charge.schedule?.length ? charge.schedule : [{ totalPrice: charge.totalPrice ?? null, standardTotalPrice: charge.standardTotalPrice ?? null }]
    if (segments.some((segment) => isAboveStandard(segment.standardTotalPrice, segment.totalPrice))) names.push(charge.chargeName?.trim() || t('cpq.priceDialog.target.unnamedCharge', 'Unnamed charge'))
  }
  return [...new Set(names)]
}

export function monthsText(t: Translate, fromMonth: number, toMonth: number | null): string {
  if (toMonth === null) return t('cpq.ai.months.from', 'From month {from}', { from: fromMonth })
  if (toMonth === fromMonth) return t('cpq.ai.months.single', 'Month {month}', { month: fromMonth })
  return t('cpq.ai.months.range', 'Months {from}-{to}', { from: fromMonth, to: toMonth })
}

/** "Internet 300 · Whole line · recurring"; the parts by name, never by id or code. */
export function targetLabels(t: Translate, quote: SummaryQuote, target: PriceTarget): { lineName: string; chargeName: string | null; appliesTo: string } {
  const line = lineOf(quote, target.quoteLineId)
  const charge = target.level === 'charge' ? line?.charges?.find((entry) => entry.chargeCode === target.chargeCode) : undefined
  const chargeName = charge ? (charge.chargeName?.trim() || t('cpq.priceDialog.target.unnamedCharge', 'Unnamed charge')) : null
  return {
    lineName: line?.offeringName?.trim() || t('cpq.priceAdjustments.panel.removedLine', 'Removed line'),
    chargeName,
    appliesTo: targetName(t, { kind: kindOfTarget(target), chargeName: chargeName ?? undefined }),
  }
}

/** Stored rows of one target as phases from month 1: gaps at the regular price, priced rows, then the tail. */
function rowPhases(t: Translate, quote: SummaryQuote, target: PriceTarget, rows: ReadonlyArray<StoredRow>): PhaseView[] {
  const sorted = [...rows].sort((a, b) => (a.fromMonth ?? 1) - (b.fromMonth ?? 1))
  const price = (month: number) => targetPriceAt(quote, target, month)
  const regular = (fromMonth: number, toMonth: number | null): PhaseView => ({
    fromMonth, toMonth, months: monthsText(t, fromMonth, toMonth), name: t('cpq.phases.regularPrice', 'Regular price'),
    adjustmentType: 'regular', value: null, resultingPrice: price(fromMonth), adjustmentId: null,
  })
  const one = sorted.length === 1 && (sorted[0].fromMonth ?? 1) === 1 && sorted[0].toMonth == null
  const phases: PhaseView[] = []
  let cursor = 1
  for (const row of sorted) {
    const fromMonth = row.fromMonth ?? 1
    const toMonth = row.toMonth ?? null
    if (fromMonth > cursor) phases.push(regular(cursor, fromMonth - 1))
    phases.push({
      fromMonth, toMonth,
      months: one ? t('cpq.ai.months.every', 'Every month') : monthsText(t, fromMonth, toMonth),
      name: phaseLabel(t, { name: row.phaseName, adjustmentType: row.adjustmentType, value: row.value, currencyCode: row.currencyCode ?? quote.currencyCode, fromMonth })
        ?? t('cpq.phases.negotiatedPrice', 'Negotiated price'),
      adjustmentType: row.adjustmentType, value: row.value, resultingPrice: price(fromMonth), adjustmentId: row.id,
    })
    if (toMonth === null) return phases
    cursor = toMonth + 1
  }
  phases.push(regular(cursor, null))
  return phases
}

/** Every target of a quote's stored rows, by name, with its phases and resulting prices (`cpq.list_price_adjustments`). */
export function describeTargets(t: Translate, quote: SummaryQuote, rows: ReadonlyArray<StoredRow>, reasons: ReadonlyArray<SummaryReason>): TargetView[] {
  const labels = new Map(reasons.map((reason) => [reason.value, reason.label]))
  return groupByTarget(rows).map((group) => {
    const names = targetLabels(t, quote, group.target)
    const first = group.rows[0]
    return {
      target: group.target,
      lineId: group.target.quoteLineId,
      ...names,
      summary: groupSummary(t, group.rows),
      phases: rowPhases(t, quote, group.target, group.rows),
      reason: { code: first.reasonCode, label: reasonText(t, first.reasonCode, labels.get(first.reasonCode)), note: first.reasonNote ?? null },
      author: { name: authorText(t, group.latest), email: group.latest.createdByEmail ?? null, userId: group.latest.createdByUserId ?? null },
      updatedAt: group.latest.updatedAt ?? group.latest.createdAt ?? null,
      adjustmentIds: group.rows.map((row) => row.id),
    }
  })
}

/** The rows of `rows` on `target` (helper for one target). */
export function rowsOnTarget(rows: ReadonlyArray<StoredRow>, target: PriceTarget): StoredRow[] {
  return rows.filter((row) => isOnTarget(row, target))
}

/**
 * The approval card's price lines of a target body, by name, with the
 * resulting price from the preview quote: "Month 1: Free trial $0.00",
 * "Months 2-4: 50% off $50.00", "From month 5: Regular price $100.00".
 */
export function bodyPriceLines(t: Translate, previewQuote: SummaryQuote, target: PriceTarget, phases: ReadonlyArray<TargetPhase>, then: TargetThen | null): string[] {
  const currencyCode = previewQuote.currencyCode ?? null
  const line = (range: string, name: string, month: number) => {
    const money = targetPriceAt(previewQuote, target, month)?.text
    // "Set price $110.00" already names its price: no second amount.
    return money && !name.endsWith(money) ? `${range}: ${name} ${money}` : `${range}: ${name}`
  }
  const thenName = (value: TargetThen) => phaseLabel(t, { name: value.name, adjustmentType: value.adjustmentType, value: value.value, currencyCode, fromMonth: 2 })
    ?? t('cpq.phases.negotiatedPrice', 'Negotiated price')
  if (!phases.length) {
    return then
      ? [line(target.level === 'line' && target.chargeTypeFilter === 'nrc' ? t('cpq.ai.months.oneTime', 'One-time') : t('cpq.ai.months.every', 'Every month'), thenName(then), 1)]
      : [line(t('cpq.ai.months.every', 'Every month'), t('cpq.ai.price.standard', 'Standard price (negotiated price removed)'), 1)]
  }
  const out: string[] = []
  let cursor = 1
  for (const phase of phases) {
    const fromMonth = cursor
    const toMonth = cursor + phase.months - 1
    cursor = toMonth + 1
    const name = phase.adjustmentType === 'regular'
      ? t('cpq.phases.regularPrice', 'Regular price')
      : phaseLabel(t, { name: phase.name, adjustmentType: phase.adjustmentType, value: phase.value ?? null, currencyCode, fromMonth }) ?? t('cpq.phases.negotiatedPrice', 'Negotiated price')
    out.push(line(monthsText(t, fromMonth, toMonth), name, fromMonth))
  }
  out.push(line(monthsText(t, cursor, null), then ? thenName(then) : t('cpq.phases.regularPrice', 'Regular price'), cursor))
  return out
}
