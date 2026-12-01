/**
 * Pure view helpers for the quote's Price dialog and the adjustments panels
 * (UX feedback spec `.ai/specs/2026-11-27-cpq-billing-phases-ux-feedback.md`,
 * §3 / §4). Client-safe: no ORM, no DI. Labels go through an injected
 * `translate` so the helpers stay testable and every text has an i18n key.
 */
import { adjustmentErrorCode, allowedAdjustmentTypes, type AdjustmentType, type WaterfallChargeInput } from './priceAdjustmentView'
import type { ChargeScheduleSegment } from './priceSchedule'
import { MAX_TARGET_STEPS, isOnTarget, stepsFromRows, targetKey, targetOf, type PriceTarget, type TargetPhase, type TargetPriceBody } from './targetPrice'
import { PHASE_COUNT, countText, phaseLabel, moneyText, pricedPhaseCount, priceText as pricedText, type Translate } from './viewText'

export type { Translate } from './viewText'
export { authorText, formatAmount } from './viewText'

/** A stored adjustment as the list GET returns it. */
export type StoredRow = {
  id: string
  level: 'charge' | 'line'
  quoteLineId: string
  chargeCode?: string | null
  chargeTypeFilter?: 'nrc' | 'mrc' | null
  adjustmentType: AdjustmentType
  value: number
  currencyCode?: string | null
  reasonCode: string
  reasonNote?: string | null
  fromMonth?: number
  toMonth?: number | null
  phaseName?: string | null
  createdByUserId: string
  createdByName?: string | null
  createdByEmail?: string | null
  createdAt: string
  updatedAt?: string
}

export type DialogCharge = WaterfallChargeInput & { chargeCode: string; chargeName: string; quantity?: number | null }
export type DialogLine = { lineId: string; offeringName: string; parentLineId?: string | null; quantity?: number; termMonths?: number | null; charges: DialogCharge[] }

export type TargetKind = 'line_mrc' | 'line_nrc' | 'line_all' | 'charge'
export type TargetState = { kind: 'none' } | { kind: 'one'; adjustmentType: AdjustmentType; value: number; currencyCode?: string | null } | { kind: 'phases'; count: number }

export type TargetOption = {
  key: string
  kind: TargetKind
  target: PriceTarget
  chargeName?: string
  /** A charge target whose charge left the line: shown as "Removed charge", never by its code. */
  removed?: boolean
  /** Types the target takes (D2 table). */
  types: AdjustmentType[]
  /** The One price / Price phases switcher shows only on recurring targets. */
  takesPhases: boolean
  rows: StoredRow[]
  state: TargetState
}

const byMonth = (a: StoredRow, b: StoredRow) => (a.fromMonth ?? 1) - (b.fromMonth ?? 1)

/** The line and its bundle descendants (a line adjustment on a bundle parent covers the bundle, spec F-D3). */
export function bundleLines<L extends DialogLine>(line: L, lines: ReadonlyArray<L>): L[] {
  const out = [line]
  for (let index = 0; index < out.length; index++) {
    for (const child of lines) if (child.parentLineId === out[index].lineId && !out.includes(child)) out.push(child)
  }
  return out
}

export function targetState(rows: ReadonlyArray<StoredRow>): TargetState {
  if (!rows.length) return { kind: 'none' }
  const steps = stepsFromRows(rows)
  if (steps.mode === 'one_price' && steps.then) {
    const currencyCode = rows.find((row) => row.currencyCode)?.currencyCode ?? null
    return { kind: 'one', adjustmentType: steps.then.adjustmentType, value: steps.then.value, currencyCode }
  }
  // The same count as the charge breakdown badge: priced phases only, no regular gaps, no tail.
  return { kind: 'phases', count: pricedPhaseCount(rows) || 1 }
}

/**
 * Applies-to options of one line (§3.2): whole line · recurring / one-time /
 * all charges, then each non-usage charge. A target that holds rows is always
 * listed, so rows stored through the API stay editable.
 */
export function targetOptions(line: DialogLine, bundle: ReadonlyArray<DialogLine>, rows: ReadonlyArray<StoredRow>): TargetOption[] {
  const charges = bundle.flatMap((entry) => entry.charges)
  const hasMrc = charges.some((charge) => charge.chargeType === 'mrc')
  const hasNrc = charges.some((charge) => charge.chargeType === 'nrc')
  const lineRows = rows.filter((row) => row.quoteLineId === line.lineId)
  const option = (kind: TargetKind, target: PriceTarget, types: AdjustmentType[], takesPhases: boolean, chargeName?: string, removed = false): TargetOption => {
    const own = lineRows.filter((row) => isOnTarget(row, target)).sort(byMonth)
    return { key: targetKey(target), kind, target, types, takesPhases, rows: own, state: targetState(own), ...(chargeName ? { chargeName } : {}), ...(removed ? { removed } : {}) }
  }
  const all: AdjustmentType[] = ['price_override', 'discount_percent', 'discount_absolute']
  const options: TargetOption[] = []
  const lineTarget = (filter: 'mrc' | 'nrc' | null): PriceTarget => ({ level: 'line', quoteLineId: line.lineId, chargeTypeFilter: filter })
  const held = (target: PriceTarget) => lineRows.some((row) => isOnTarget(row, target))
  if (hasMrc || held(lineTarget('mrc'))) options.push(option('line_mrc', lineTarget('mrc'), all, true))
  if (hasNrc || held(lineTarget('nrc'))) options.push(option('line_nrc', lineTarget('nrc'), all, false))
  if ((hasMrc && hasNrc) || held(lineTarget(null))) options.push(option('line_all', lineTarget(null), ['discount_percent'], false))
  for (const charge of line.charges) {
    if (charge.chargeType === 'usage') continue
    options.push(option('charge', { level: 'charge', quoteLineId: line.lineId, chargeCode: charge.chargeCode }, allowedAdjustmentTypes('charge', charge), charge.chargeType === 'mrc', charge.chargeName))
  }
  for (const row of lineRows) {
    const target = targetOf(row)
    if (options.some((entry) => entry.key === targetKey(target))) continue
    // A charge that left the line: still listed so its rows can be removed.
    if (target.level === 'charge') options.push(option('charge', target, all, false, undefined, true))
  }
  return options
}

/**
 * Default target (§3.2): a charge's % opens that charge; the line's % opens the
 * first target with an adjustment, otherwise recurring (one-time without MRC).
 */
export function defaultTargetKey(options: ReadonlyArray<TargetOption>, chargeCode?: string | null): string | null {
  if (chargeCode) {
    const charge = options.find((entry) => entry.target.level === 'charge' && entry.target.chargeCode === chargeCode)
    if (charge) return charge.key
  }
  return (options.find((entry) => entry.rows.length) ?? options.find((entry) => entry.kind === 'line_mrc') ?? options.find((entry) => entry.kind === 'line_nrc') ?? options[0])?.key ?? null
}

/** "Set price $80.00", "10% off", "$5.00 off" (money as the table cells show it). */
export function priceText(t: Translate, adjustmentType: AdjustmentType, value: number, currencyCode?: string | null): string {
  return pricedText(t, { adjustmentType, value, currencyCode })
}

export function stateText(t: Translate, state: TargetState): string | null {
  if (state.kind === 'none') return null
  if (state.kind === 'phases') return countText(t, PHASE_COUNT, state.count)
  return priceText(t, state.adjustmentType, state.value, state.currencyCode)
}

/** "Whole line · recurring", "Charge · Setup fee"; a charge that left the line reads "Removed charge" (never its code). */
export function targetName(t: Translate, option: Pick<TargetOption, 'kind' | 'chargeName'>): string {
  switch (option.kind) {
    case 'line_mrc': return t('cpq.priceDialog.target.lineMrc', 'Whole line · recurring')
    case 'line_nrc': return t('cpq.priceDialog.target.lineNrc', 'Whole line · one-time')
    case 'line_all': return t('cpq.priceDialog.target.lineAll', 'Whole line · all charges')
    default:
      return option.chargeName?.trim()
        ? t('cpq.priceDialog.target.charge', 'Charge · {name}', { name: option.chargeName.trim() })
        : t('cpq.priceDialog.target.removedCharge', 'Removed charge')
  }
}

/** "Whole line · recurring (2 phases)" (Applies to option, §3.2). */
export function targetOptionLabel(t: Translate, option: TargetOption): string {
  const state = stateText(t, option.state)
  return state ? `${targetName(t, option)} (${state})` : targetName(t, option)
}

export function kindOfTarget(target: PriceTarget): TargetKind {
  if (target.level === 'charge') return 'charge'
  return target.chargeTypeFilter === 'mrc' ? 'line_mrc' : target.chargeTypeFilter === 'nrc' ? 'line_nrc' : 'line_all'
}

/** "Month 1", "Months 2-4", "From month 5" (same keys as `useMonthRangeLabel`). */
export function monthRangeText(t: Translate, fromMonth: number, toMonth: number | null): string {
  if (toMonth === null) return t('cpq.phases.monthsFrom', 'From month {from}', { from: fromMonth })
  if (toMonth === fromMonth) return t('cpq.phases.month', 'Month {from}', { from: fromMonth })
  return t('cpq.phases.months', 'Months {from}-{to}', { from: fromMonth, to: toMonth })
}

/** Month range inside running text: "month 1", "months 2-4", "from month 5" (own keys, so German keeps "Monat"). */
export function inlineMonthRangeText(t: Translate, fromMonth: number, toMonth: number | null): string {
  if (toMonth === null) return t('cpq.priceDialog.summary.fromMonth', 'from month {from}', { from: fromMonth })
  if (toMonth === fromMonth) return t('cpq.priceDialog.summary.month', 'month {from}', { from: fromMonth })
  return t('cpq.priceDialog.summary.months', 'months {from}-{to}', { from: fromMonth, to: toMonth })
}

/** One-line schedule under a phased charge: "Month 1: $0.00 · Months 2-4: $45.00 · From month 5: $90.00". */
export function scheduleText(t: Translate, schedule: ReadonlyArray<ChargeScheduleSegment>, termMonths?: number | null, currencyCode?: string | null): string {
  return schedule
    .filter((segment) => !termMonths || segment.fromMonth <= termMonths)
    .map((segment) => `${monthRangeText(t, segment.fromMonth, segment.toMonth)}: ${moneyText(segment.totalPrice ?? segment.unitPrice, currencyCode)}`)
    .join(' · ')
}

/**
 * "Priced by" of one charge (§3.1): the manual adjustment the pricing applied
 * (most specific wins, as the server resolved it), else its price rules, else -.
 */
export function pricedByText(t: Translate, charge: Pick<DialogCharge, 'adjustments' | 'schedule'>, lineId: string, rows: ReadonlyArray<StoredRow>): string {
  const ids = new Set<string>()
  for (const entry of charge.adjustments ?? []) if (entry.origin === 'manual' && entry.adjustmentId) ids.add(entry.adjustmentId)
  for (const segment of charge.schedule ?? []) if (segment.source === 'manual' && segment.adjustmentId) ids.add(segment.adjustmentId)
  const applied = rows.find((row) => ids.has(row.id))
  if (applied) {
    const target = targetOf(applied)
    const own = rows.filter((row) => isOnTarget(row, target)).sort(byMonth)
    const kind = kindOfTarget(target)
    const scope = kind === 'charge' ? t('cpq.priceDialog.pricedBy.charge', 'Charge')
      : applied.quoteLineId !== lineId ? t('cpq.priceDialog.pricedBy.bundle', 'Bundle')
        : kind === 'line_mrc' ? t('cpq.priceDialog.pricedBy.lineMrc', 'Line · recurring')
          : kind === 'line_nrc' ? t('cpq.priceDialog.pricedBy.lineNrc', 'Line · one-time')
            : t('cpq.priceDialog.pricedBy.lineAll', 'Line · all charges')
    return `${scope}: ${stateText(t, targetState(own)) ?? ''}`
  }
  const rules = [...new Set((charge.adjustments ?? []).filter((entry) => entry.origin !== 'manual').map((entry) => entry.ruleName?.trim() || t('cpq.phases.rulePrice', 'Price rule')))]
  return rules.length ? rules.join(', ') : '-'
}

// ─── Editor state (D1) ───────────────────────────────────────────────

export type StepKind = 'regular' | 'free' | AdjustmentType
export type StepForm = { length: string; unit: 'month' | 'year'; kind: StepKind; value: string; name: string; nameTouched: boolean }
/** `name` is a stored name of the row to the end: never shown or suggested (§3.5), only sent back so a resave keeps it. */
export type ThenForm = { kind: 'regular' | AdjustmentType; value: string; name?: string | null }
export type EditorMode = 'one_price' | 'phases'
export type EditorState = {
  mode: EditorMode
  one: { adjustmentType: AdjustmentType; value: string; name?: string | null }
  steps: StepForm[]
  then: ThenForm
  reasonCode: string
  reasonNote: string
  /** True while the reason is the automatic default (not stored, not picked): it then follows the mode. */
  reasonDefaulted: boolean
}

export function emptyStep(kind: StepKind = 'free'): StepForm {
  return { length: '1', unit: 'month', kind, value: '', name: '', nameTouched: false }
}

const valueText = (value: number | null | undefined) => (value == null ? '' : String(value))

/** Editor state of a target's rows; rows with any month range open in Price phases (D1). */
export function editorFromRows(t: Translate, option: Pick<TargetOption, 'rows' | 'types' | 'takesPhases'>, phasesReason: string, currencyCode?: string | null): EditorState {
  const steps = stepsFromRows(option.rows)
  const firstType = option.types[0] ?? 'discount_percent'
  const base: EditorState = {
    mode: 'one_price', one: { adjustmentType: firstType, value: '' }, steps: [emptyStep()], then: { kind: 'regular', value: '' },
    reasonCode: steps.reasonCode ?? '', reasonNote: steps.reasonNote ?? '', reasonDefaulted: !steps.reasonCode,
  }
  if (steps.mode === 'one_price') {
    return steps.then ? { ...base, one: { adjustmentType: steps.then.adjustmentType, value: valueText(steps.then.value), ...named(steps.then.name) } } : base
  }
  const loaded = steps.phases.map((phase): StepForm => {
    const years = phase.months % 12 === 0 && phase.months >= 12
    const free = phase.adjustmentType === 'price_override' && phase.value === 0
    return { length: String(years ? phase.months / 12 : phase.months), unit: years ? 'year' : 'month', kind: free ? 'free' : phase.adjustmentType,
      value: free ? '' : valueText(phase.value), name: phase.name ?? '', nameTouched: false }
  })
  const ranges = stepRanges(loaded)
  return withDefaultReason({
    ...base,
    mode: 'phases',
    // A stored name equal to the suggestion keeps following the value (§3.5); any other name counts
    // as typed, so a resave never renames it. A row stored without a name gets the suggestion, so a
    // resave names it and billing never gets an unnamed phase by accident.
    steps: loaded.map((step, index) => ({ ...step, nameTouched: !!step.name.trim() && step.name !== suggestedPhaseName(t, step, index, ranges[index], currencyCode) })),
    then: steps.then ? { kind: steps.then.adjustmentType, value: valueText(steps.then.value), ...named(steps.then.name) } : { kind: 'regular', value: '' },
  }, phasesReason)
}

/**
 * The One price / Price phases switch. A defaulted reason follows the mode:
 * `phasesReason` (Promotion) in Price phases, none in One price, where the rep
 * picks one. A stored or picked reason is kept.
 */
export function withMode(state: EditorState, mode: EditorMode, phasesReason: string): EditorState {
  return withDefaultReason({ ...state, mode }, phasesReason)
}

function withDefaultReason(state: EditorState, phasesReason: string): EditorState {
  return state.reasonDefaulted ? { ...state, reasonCode: state.mode === 'phases' ? phasesReason : '' } : state
}

const named = (name: string | null | undefined) => (name ? { name } : {})

function positiveInt(raw: string): number | null {
  const value = Number(raw.trim())
  return raw.trim() && Number.isInteger(value) && value >= 1 ? value : null
}

function amount(raw: string): number | null {
  const text = raw.trim().replace(',', '.')
  const value = Number(text)
  return text && Number.isFinite(value) ? value : null
}

/** Back-to-back month ranges of the steps; null for a step whose length is not a whole number ≥ 1. */
export function stepRanges(steps: ReadonlyArray<Pick<StepForm, 'length' | 'unit'>>): Array<{ fromMonth: number; toMonth: number } | null> {
  let next = 1
  return steps.map((step) => {
    const length = positiveInt(step.length)
    if (length === null) return null
    const range = { fromMonth: next, toMonth: next + (step.unit === 'year' ? length * 12 : length) - 1 }
    next = range.toMonth + 1
    return range
  })
}

/**
 * Suggested phase name (§3.5), in the rep's UI language, from the same
 * naming as everywhere else (`phaseLabel`): Free trial (first step) / Free,
 * "50% off", "$10.00 off", "Set price $110.00"; "Year N" for a Set price
 * over exactly one year from a year boundary. Regular price steps have no
 * name (no row is stored); a step without a value yet has none either.
 */
export function suggestedPhaseName(t: Translate, step: Pick<StepForm, 'kind' | 'value'>, stepIndex: number, range: { fromMonth: number; toMonth: number } | null, currencyCode?: string | null): string {
  if (step.kind === 'regular') return ''
  const value = step.kind === 'free' ? 0 : amount(step.value)
  if (value === null) return ''
  const type: AdjustmentType = step.kind === 'free' ? 'price_override' : step.kind
  if (step.kind === 'price_override' && range && range.toMonth - range.fromMonth + 1 === 12 && range.fromMonth % 12 === 1) {
    return t('cpq.priceDialog.names.year', 'Year {year}', { year: (range.fromMonth - 1) / 12 + 1 })
  }
  return phaseLabel(t, { adjustmentType: type, value, currencyCode, fromMonth: stepIndex === 0 ? 1 : range?.fromMonth ?? 2 }) ?? ''
}

/** The name a step saves: what the rep typed, else (also when the rep cleared it) the suggestion. */
export function stepName(t: Translate, step: StepForm, stepIndex: number, range: { fromMonth: number; toMonth: number } | null, currencyCode?: string | null): string {
  return (step.nameTouched ? step.name.trim() : '') || suggestedPhaseName(t, step, stepIndex, range, currencyCode)
}

export type EditorError = 'PHASE_LENGTH_INVALID' | 'PHASE_VALUE_INVALID' | 'PHASE_TOO_MANY' | 'PHASE_NONE' | 'PHASE_PAST_TERM' | 'THEN_PAST_TERM' | 'VALUE_REQUIRED' | 'REASON_REQUIRED' | 'REASON_NOTE_REQUIRED'

function valid(type: AdjustmentType, value: number | null): value is number {
  if (value === null || value < 0) return false
  if (type === 'discount_percent') return value > 0 && value <= 100
  if (type === 'discount_absolute') return value > 0
  return true
}

/**
 * The PUT / preview body of the editor (§6.1), or the first error the server
 * would refuse, with its step (`stepIndex === steps.length` = Then).
 */
export function bodyFromEditor(t: Translate, state: EditorState, option: Pick<TargetOption, 'target' | 'takesPhases'>, currencyCode: string, termMonths?: number | null):
  { body: TargetPriceBody | null; error: EditorError | null; stepIndex?: number } {
  const reason = { currencyCode, reasonCode: state.reasonCode || null, reasonNote: state.reasonNote.trim() || null }
  const fail = (error: EditorError, stepIndex?: number) => ({ body: null, error, ...(stepIndex !== undefined ? { stepIndex } : {}) })
  // Value errors first, then the reason: the hints follow the order of the form.
  const reasonError: EditorError | null = !state.reasonCode ? 'REASON_REQUIRED'
    : state.reasonCode === 'other' && !state.reasonNote.trim() ? 'REASON_NOTE_REQUIRED' : null
  if (state.mode === 'one_price' || !option.takesPhases) {
    const value = amount(state.one.value)
    if (!state.one.value.trim()) return fail('VALUE_REQUIRED')
    if (!valid(state.one.adjustmentType, value)) return fail('PHASE_VALUE_INVALID')
    if (reasonError) return fail(reasonError)
    return { body: { target: option.target, phases: [], then: { adjustmentType: state.one.adjustmentType, value, ...named(state.one.name) }, ...reason }, error: null }
  }
  if (state.steps.length > MAX_TARGET_STEPS) return fail('PHASE_TOO_MANY')
  const ranges = stepRanges(state.steps)
  const phases: TargetPhase[] = []
  for (const [index, step] of state.steps.entries()) {
    const range = ranges[index]
    if (!range) return fail('PHASE_LENGTH_INVALID', index)
    if (termMonths && range.toMonth > termMonths) return fail('PHASE_PAST_TERM', index)
    const months = range.toMonth - range.fromMonth + 1
    if (step.kind === 'regular') { phases.push({ months, adjustmentType: 'regular' }); continue }
    const value = step.kind === 'free' ? 0 : amount(step.value)
    const type: AdjustmentType = step.kind === 'free' ? 'price_override' : step.kind
    if (!valid(type, value)) return fail('PHASE_VALUE_INVALID', index)
    const name = stepName(t, step, index, range, currencyCode)
    phases.push({ months, adjustmentType: type, value, ...(name ? { name } : {}) })
  }
  let then: TargetPriceBody['then'] = null
  if (state.then.kind !== 'regular') {
    const value = amount(state.then.value)
    if (!valid(state.then.kind, value)) return fail('PHASE_VALUE_INVALID', state.steps.length)
    // The server's rule (PHASE_PAST_TERM on the Then): a price after phases that fill the term never applies.
    const last = ranges.at(-1)
    if (termMonths && last && last.toMonth >= termMonths) return fail('THEN_PAST_TERM', state.steps.length)
    then = { adjustmentType: state.then.kind, value, ...named(state.then.name) }
  }
  if (!phases.some((phase) => phase.adjustmentType !== 'regular') && !then) return fail('PHASE_NONE')
  if (reasonError) return fail(reasonError)
  return { body: { target: option.target, phases, then, ...reason }, error: null }
}

/**
 * A refused save or preview as an editor error: the server's code and, for a
 * 422 with a `stepIndex`, the step it points at. PHASE_PAST_TERM on the Then
 * step reads as THEN_PAST_TERM, as the editor's own check does.
 */
export function serverEditorError(status: number, body: unknown, stepCount: number): { code: string; stepIndex?: number } {
  const code = adjustmentErrorCode(status, body)
  const raw = (body as { stepIndex?: unknown } | null)?.stepIndex
  if (status !== 422 || typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) return { code }
  return { code: code === 'PHASE_PAST_TERM' && raw === stepCount ? 'THEN_PAST_TERM' : code, stepIndex: raw }
}

/**
 * Save (and Ctrl/Cmd+Enter) needs the preview of the body being saved: a
 * preview of an earlier body (during the debounce) does not count.
 */
export function canSaveTarget(input: { previewKey: string | null; preview: { key: string; errors: ReadonlyArray<unknown> } | null; saving: boolean; previewing: boolean; serverError: string | null }): boolean {
  const { previewKey, preview, saving, previewing, serverError } = input
  return !!previewKey && !!preview && preview.key === previewKey && preview.errors.length === 0 && !saving && !previewing && !serverError
}

/** The removal body: nothing on the target (§3.4). */
export function removalBody(target: PriceTarget): TargetPriceBody {
  return { target, phases: [], then: null }
}

// ─── Panels (§4.2 / §4.3) ────────────────────────────────────────────

export type PanelGroup = { key: string; target: PriceTarget; rows: StoredRow[]; latest: StoredRow }

/** One group per target, in first-created order; `latest` is its last change (author and date). */
export function groupByTarget(rows: ReadonlyArray<StoredRow>): PanelGroup[] {
  const groups = new Map<string, PanelGroup>()
  for (const row of rows) {
    const target = targetOf(row)
    const key = targetKey(target)
    const group = groups.get(key)
    if (group) group.rows.push(row)
    else groups.set(key, { key, target, rows: [row], latest: row })
  }
  for (const group of groups.values()) {
    group.rows.sort(byMonth)
    group.latest = group.rows.reduce((latest, row) => ((row.updatedAt ?? row.createdAt) > (latest.updatedAt ?? latest.createdAt) ? row : latest))
  }
  return [...groups.values()]
}

/** "2 phases: Free trial (month 1) → 50% off (months 2-4), then regular" or "Set price $80.00". */
export function groupSummary(t: Translate, rows: ReadonlyArray<StoredRow>): string {
  const state = targetState(rows)
  if (state.kind !== 'phases') return stateText(t, state) ?? ''
  const bounded = rows.filter((row) => row.toMonth != null)
  const open = rows.find((row) => row.toMonth == null)
  const parts = bounded.map((row) => {
    const name = phaseLabel(t, { name: row.phaseName, adjustmentType: row.adjustmentType, value: row.value, currencyCode: row.currencyCode, fromMonth: row.fromMonth ?? 1 })
    return `${name ?? priceText(t, row.adjustmentType, row.value, row.currencyCode)} (${inlineMonthRangeText(t, row.fromMonth ?? 1, row.toMonth ?? null)})`
  })
  const then = open
    ? t('cpq.priceDialog.summary.thenPrice', 'then {price} from month {from}', { price: priceText(t, open.adjustmentType, open.value, open.currencyCode), from: open.fromMonth ?? 1 })
    : t('cpq.priceDialog.summary.thenRegular', 'then regular')
  return `${countText(t, PHASE_COUNT, state.count)}: ${parts.join(' → ')}${parts.length ? ', ' : ''}${then}`
}
