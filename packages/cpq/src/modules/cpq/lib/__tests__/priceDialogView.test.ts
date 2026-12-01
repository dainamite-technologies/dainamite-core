import {
  authorText, bodyFromEditor, canSaveTarget, serverEditorError, bundleLines, defaultTargetKey, editorFromRows, emptyStep, groupByTarget, groupSummary, pricedByText,
  scheduleText, stepRanges, suggestedPhaseName, targetOptionLabel, targetOptions, withMode,
  type DialogLine, type EditorState, type StoredRow, type Translate,
} from '../priceDialogView'
import { planTargetWrite, rowsForTarget } from '../targetPrice'

const t: Translate = (_key, fallback, params) => fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? `{${name}}`))
const lineId = '44444444-4444-4444-8444-444444444444'
const charge = (chargeCode: string, chargeType: 'mrc' | 'nrc' | 'usage', price: number) => ({ chargeCode, chargeName: `Charge ${chargeCode}`, chargeType, unitPrice: price, totalPrice: price, standardUnitPrice: price, standardTotalPrice: price })
const line: DialogLine = { lineId, offeringName: 'Internet 300', termMonths: 12, charges: [charge('fee', 'mrc', 90), charge('setup', 'nrc', 100), charge('usage', 'usage', 1)] }
let seq = 0
const row = (patch: Partial<StoredRow>): StoredRow => ({ id: `row-${++seq}`, level: 'line', quoteLineId: lineId, chargeTypeFilter: 'mrc', adjustmentType: 'discount_percent', value: 10,
  reasonCode: 'promotion', createdByUserId: 'aaaaaaaa-1111-4111-8111-111111111111', createdAt: '2026-11-27T10:00:00.000Z', ...patch })
const phased = [row({ adjustmentType: 'price_override', value: 0, fromMonth: 1, toMonth: 1, phaseName: 'Free trial' }), row({ value: 50, fromMonth: 2, toMonth: 4, phaseName: '50% off' })]

describe('target options', () => {
  it('lists the line targets the charges allow and each non-usage charge, with their state', () => {
    const options = targetOptions(line, [line], [...phased, row({ level: 'charge', chargeCode: 'setup', chargeTypeFilter: null, adjustmentType: 'price_override', value: 80 })])
    expect(options.map((option) => targetOptionLabel(t, option))).toEqual([
      'Whole line · recurring (2 phases)', 'Whole line · one-time', 'Whole line · all charges', 'Charge · Charge fee', 'Charge · Charge setup (Set price 80.00)',
    ])
    expect(options.map((option) => [option.kind, option.takesPhases, option.types])).toEqual([
      ['line_mrc', true, ['price_override', 'discount_percent', 'discount_absolute']],
      ['line_nrc', false, ['price_override', 'discount_percent', 'discount_absolute']],
      ['line_all', false, ['discount_percent']],
      ['charge', true, ['price_override', 'discount_percent', 'discount_absolute']],
      ['charge', false, ['price_override', 'discount_percent', 'discount_absolute']],
    ])
  })

  it('lists only recurring targets on a recurring-only line, unless rows exist on another one', () => {
    const recurringOnly = { ...line, charges: [charge('fee', 'mrc', 90)] }
    expect(targetOptions(recurringOnly, [recurringOnly], []).map((option) => option.kind)).toEqual(['line_mrc', 'charge'])
    const stored = targetOptions(recurringOnly, [recurringOnly], [row({ chargeTypeFilter: null, value: 5 })])
    expect(stored.map((option) => option.kind)).toEqual(['line_mrc', 'line_all', 'charge'])
  })

  it('uses the whole bundle for the line targets of a bundle parent', () => {
    const parent: DialogLine = { lineId: 'parent', offeringName: 'Bundle', charges: [] }
    const child: DialogLine = { lineId: 'child', parentLineId: 'parent', offeringName: 'Child', charges: [charge('fee', 'mrc', 10)] }
    const bundle = bundleLines(parent, [parent, child])
    expect(bundle.map((entry) => entry.lineId)).toEqual(['parent', 'child'])
    expect(targetOptions(parent, bundle, []).map((option) => option.kind)).toEqual(['line_mrc'])
  })

  it('opens the charge, else the first target with an adjustment, else recurring or one-time', () => {
    expect(defaultTargetKey(targetOptions(line, [line], []), 'setup')).toBe(`charge:${lineId}:setup`)
    expect(defaultTargetKey(targetOptions(line, [line], []))).toBe(`line:${lineId}:mrc`)
    expect(defaultTargetKey(targetOptions(line, [line], [row({ chargeTypeFilter: 'nrc' })]))).toBe(`line:${lineId}:nrc`)
    const oneTime = { ...line, charges: [charge('setup', 'nrc', 100)] }
    expect(defaultTargetKey(targetOptions(oneTime, [oneTime], []))).toBe(`line:${lineId}:nrc`)
  })
})

describe('suggested phase names', () => {
  it('names Free, % off, Amount off, Year N and Set price in the UI language (the one naming of phaseLabel)', () => {
    expect(suggestedPhaseName(t, { kind: 'free', value: '' }, 0, { fromMonth: 1, toMonth: 1 })).toBe('Free trial')
    expect(suggestedPhaseName(t, { kind: 'free', value: '' }, 2, { fromMonth: 4, toMonth: 4 })).toBe('Free')
    expect(suggestedPhaseName(t, { kind: 'discount_percent', value: '50' }, 1, { fromMonth: 2, toMonth: 4 })).toBe('50% off')
    expect(suggestedPhaseName(t, { kind: 'discount_absolute', value: '10' }, 1, null)).toBe('10.00 off')
    expect(suggestedPhaseName(t, { kind: 'price_override', value: '110' }, 1, { fromMonth: 13, toMonth: 24 })).toBe('Year 2')
    expect(suggestedPhaseName(t, { kind: 'price_override', value: '110' }, 1, { fromMonth: 2, toMonth: 13 })).toBe('Set price 110.00')
    // With the quote currency, amounts read as in the table cells.
    expect(suggestedPhaseName(t, { kind: 'discount_absolute', value: '10' }, 1, null, 'USD')).toBe('$10.00 off')
    expect(suggestedPhaseName(t, { kind: 'price_override', value: '110' }, 1, { fromMonth: 2, toMonth: 13 }, 'USD')).toBe('Set price $110.00')
    // A step without a value has nothing to suggest yet.
    expect(suggestedPhaseName(t, { kind: 'discount_percent', value: '' }, 1, null)).toBe('')
    expect(suggestedPhaseName(t, { kind: 'regular', value: '' }, 0, { fromMonth: 1, toMonth: 3 })).toBe('')
    const translated: Translate = (key) => key
    expect(suggestedPhaseName(translated, { kind: 'free', value: '' }, 0, null)).toBe('cpq.priceDialog.names.freeTrial')
  })
})

describe('editor ↔ body', () => {
  const recurring = targetOptions(line, [line], phased)[0]

  it('loads phased rows into Price phases with their names kept, and saves the same rows back', () => {
    const state = editorFromRows(t, recurring, 'promotion')
    expect(state.mode).toBe('phases')
    // Both stored names are the suggestions, so they are not "typed" (F3).
    expect(state.steps.map((step) => [step.length, step.kind, step.value, step.name, step.nameTouched])).toEqual([['1', 'free', '', 'Free trial', false], ['3', 'discount_percent', '50', '50% off', false]])
    const { body, error } = bodyFromEditor(t, state, recurring, 'USD', 12)
    expect(error).toBeNull()
    expect(rowsForTarget(body!).map((entry) => [entry.fromMonth, entry.toMonth, entry.value, entry.phaseName])).toEqual([[1, 1, 0, 'Free trial'], [2, 4, 50, '50% off']])
  })

  it('fills suggested names until the rep types one, supports years and a Then price', () => {
    const state: EditorState = { ...withMode(editorFromRows(t, { rows: [], types: recurring.types, takesPhases: true }, 'promotion'), 'phases', 'promotion'),
      steps: [emptyStep('free'), { ...emptyStep('discount_percent'), value: '50', length: '3' }, { ...emptyStep('price_override'), value: '110', length: '1', unit: 'year', name: 'Ramp', nameTouched: true }],
      then: { kind: 'price_override', value: '120' } }
    expect(stepRanges(state.steps)).toEqual([{ fromMonth: 1, toMonth: 1 }, { fromMonth: 2, toMonth: 4 }, { fromMonth: 5, toMonth: 16 }])
    const { body } = bodyFromEditor(t, state, recurring, 'USD', 24)
    expect(body!.phases.map((phase) => phase.name)).toEqual(['Free trial', '50% off', 'Ramp'])
    expect(body!.then).toEqual({ adjustmentType: 'price_override', value: 120 })
  })

  it('reports the first error with its step', () => {
    const base = editorFromRows(t, recurring, 'promotion')
    expect(bodyFromEditor(t, { ...base, reasonCode: '' }, recurring, 'USD')).toMatchObject({ error: 'REASON_REQUIRED' })
    expect(bodyFromEditor(t, { ...base, reasonCode: 'other' }, recurring, 'USD')).toMatchObject({ error: 'REASON_NOTE_REQUIRED' })
    expect(bodyFromEditor(t, { ...base, steps: [{ ...base.steps[0], length: '0' }] }, recurring, 'USD')).toMatchObject({ error: 'PHASE_LENGTH_INVALID', stepIndex: 0 })
    expect(bodyFromEditor(t, { ...base, steps: [{ ...base.steps[0], length: '13' }] }, recurring, 'USD', 12)).toMatchObject({ error: 'PHASE_PAST_TERM', stepIndex: 0 })
    expect(bodyFromEditor(t, { ...base, steps: [{ ...emptyStep('discount_percent'), value: '120' }] }, recurring, 'USD')).toMatchObject({ error: 'PHASE_VALUE_INVALID', stepIndex: 0 })
    expect(bodyFromEditor(t, { ...base, steps: [emptyStep('regular')] }, recurring, 'USD')).toMatchObject({ error: 'PHASE_NONE' })
    expect(bodyFromEditor(t, { ...base, steps: Array.from({ length: 13 }, () => emptyStep()) }, recurring, 'USD')).toMatchObject({ error: 'PHASE_TOO_MANY' })
    expect(bodyFromEditor(t, { ...base, then: { kind: 'discount_absolute', value: '0' } }, recurring, 'USD')).toMatchObject({ error: 'PHASE_VALUE_INVALID', stepIndex: 2 })
  })

  it('saves One price as then without phases, also on a target without the switcher', () => {
    const oneTime = targetOptions(line, [line], [])[1]
    const state = { ...editorFromRows(t, oneTime, 'promotion'), mode: 'phases' as const, reasonCode: 'loyalty', reasonDefaulted: false,
      one: { adjustmentType: 'discount_percent' as const, value: '20' } }
    expect(bodyFromEditor(t, state, oneTime, 'USD').body).toMatchObject({ phases: [], then: { adjustmentType: 'discount_percent', value: 20 } })
    expect(bodyFromEditor(t, { ...state, one: { ...state.one, value: '' } }, oneTime, 'USD')).toMatchObject({ error: 'VALUE_REQUIRED' })
  })

  it('opens a legacy months 4-6 row as Regular price then the phase', () => {
    const legacy = targetOptions(line, [line], [row({ value: 40, fromMonth: 4, toMonth: 6 })])[0]
    expect(editorFromRows(t, legacy, 'promotion').steps.map((step) => [step.length, step.kind])).toEqual([['3', 'regular'], ['3', 'discount_percent']])
  })
})

describe('default reason follows the mode', () => {
  const empty = targetOptions(line, [line], [])[0]

  it('starts One price without a reason and fills Promotion only in Price phases', () => {
    const state = editorFromRows(t, empty, 'promotion')
    expect(state).toMatchObject({ mode: 'one_price', reasonCode: '', reasonDefaulted: true })
    expect(withMode(state, 'phases', 'promotion').reasonCode).toBe('promotion')
    expect(withMode(withMode(state, 'phases', 'promotion'), 'one_price', 'promotion').reasonCode).toBe('')
  })

  it('keeps a picked reason across switches, and a stored one on load', () => {
    const picked = { ...editorFromRows(t, empty, 'promotion'), reasonCode: 'loyalty', reasonDefaulted: false }
    expect(withMode(picked, 'phases', 'promotion').reasonCode).toBe('loyalty')
    const stored = editorFromRows(t, targetOptions(line, [line], [row({ value: 10, reasonCode: 'competitive_match' })])[0], 'promotion')
    expect(stored).toMatchObject({ mode: 'one_price', reasonCode: 'competitive_match', reasonDefaulted: false })
    expect(withMode(stored, 'phases', 'promotion').reasonCode).toBe('competitive_match')
  })

  it('asks for the value before the reason', () => {
    const state = editorFromRows(t, empty, 'promotion')
    expect(bodyFromEditor(t, state, empty, 'USD')).toMatchObject({ error: 'VALUE_REQUIRED' })
    expect(bodyFromEditor(t, { ...state, one: { ...state.one, value: '80' } }, empty, 'USD')).toMatchObject({ error: 'REASON_REQUIRED' })
  })
})

describe('priced by and schedules', () => {
  it('names the adjustment the pricing applied, else the rules, else -', () => {
    expect(pricedByText(t, { adjustments: [], schedule: [
      { fromMonth: 1, toMonth: 1, unitPrice: 0, totalPrice: 0, standardUnitPrice: 90, standardTotalPrice: 90, source: 'manual', name: 'Free trial', adjustmentId: phased[0].id },
    ] }, lineId, phased)).toBe('Line · recurring: 2 phases')
    const setPrice = row({ level: 'charge', chargeCode: 'setup', chargeTypeFilter: null, adjustmentType: 'price_override', value: 80 })
    expect(pricedByText(t, { adjustments: [{ origin: 'manual', adjustmentId: setPrice.id, ruleCode: 'manual', ruleName: 'Manual', ruleType: 'price_override', value: 80, unitPriceBefore: 100, unitPriceAfter: 80, delta: -20 }] }, lineId, [setPrice]))
      .toBe('Charge: Set price 80.00')
    const parentRow = row({ quoteLineId: 'parent', value: 5 })
    expect(pricedByText(t, { adjustments: [{ origin: 'manual', adjustmentId: parentRow.id, ruleCode: 'm', ruleName: 'm', ruleType: 'discount_percent', value: 5, unitPriceBefore: 1, unitPriceAfter: 1, delta: 0 }] }, lineId, [parentRow]))
      .toBe('Bundle: 5% off')
    expect(pricedByText(t, { adjustments: [{ origin: 'rule', ruleCode: 'R1', ruleName: 'Winter sale', ruleType: 'discount_percent', value: 5, unitPriceBefore: 1, unitPriceAfter: 1, delta: 0 }] }, lineId, [])).toBe('Winter sale')
    expect(pricedByText(t, {}, lineId, [])).toBe('-')
  })

  it('writes the one-line schedule inside the term', () => {
    const segment = (fromMonth: number, toMonth: number | null, price: number) => ({ fromMonth, toMonth, unitPrice: price, totalPrice: price, standardUnitPrice: 90, standardTotalPrice: 90, source: 'manual' as const, name: null })
    expect(scheduleText(t, [segment(1, 1, 0), segment(2, 4, 45), segment(5, null, 90)], 12)).toBe('Month 1: 0.00 · Months 2-4: 45.00 · From month 5: 90.00')
    expect(scheduleText(t, [segment(1, 12, 0), segment(13, null, 90)], 12)).toBe('Months 1-12: 0.00')
  })
})

describe('panels', () => {
  it('groups rows by target with the latest change and a phased summary', () => {
    const later = row({ level: 'charge', chargeCode: 'setup', chargeTypeFilter: null, value: 20, updatedAt: '2026-11-28T10:00:00.000Z', createdByName: 'Bob' })
    const groups = groupByTarget([phased[1], later, phased[0]])
    expect(groups.map((group) => [group.key, group.rows.length])).toEqual([[`line:${lineId}:mrc`, 2], [`charge:${lineId}:setup`, 1]])
    expect(groups[0].rows[0].id).toBe(phased[0].id)
    expect(groupSummary(t, groups[0].rows)).toBe('2 phases: Free trial (month 1) → 50% off (months 2-4), then regular')
    expect(groupSummary(t, [...phased, row({ adjustmentType: 'price_override', value: 120, fromMonth: 5, toMonth: null })])).toBe('2 phases: Free trial (month 1) → 50% off (months 2-4), then Set price 120.00 from month 5')
    // Unnamed phases read by what they do, amounts with the row currency.
    expect(groupSummary(t, [row({ adjustmentType: 'discount_absolute', value: 20, currencyCode: 'USD', fromMonth: 1, toMonth: 2 }), row({ adjustmentType: 'price_override', value: 110, currencyCode: 'USD', fromMonth: 3, toMonth: 3 })]))
      .toBe('2 phases: $20.00 off (months 1-2) → Set price $110.00 (month 3), then regular')
    expect(groupSummary(t, groups[1].rows)).toBe('20% off')
  })

  it('shows the author name, else the email, else "Unknown user" (never the user id)', () => {
    expect(authorText(t, { createdByName: 'Ann', createdByEmail: 'ann@x' })).toBe('Ann')
    expect(authorText(t, { createdByName: ' ', createdByEmail: 'ann@x' })).toBe('ann@x')
    expect(authorText(t, { createdByName: null, createdByEmail: null })).toBe('Unknown user')
  })

  it('counts priced phases only and reads German month ranges without lowercasing', () => {
    const de: Translate = (key, fallback, params) => ({ 'cpq.priceDialog.summary.months': 'Monate {from}-{to}', 'cpq.priceDialog.summary.month': 'Monat {from}' } as Record<string, string>)[key]
      ?.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name])) ?? t(key, fallback, params)
    expect(groupSummary(de, phased)).toBe('2 phases: Free trial (Monat 1) → 50% off (Monate 2-4), then regular')
  })
})

describe('loaded names follow the value until typed (F3)', () => {
  it('re-suggests a stored suggested name when the value changes, and keeps a typed one', () => {
    const recurring = targetOptions(line, [line], phased)[0]
    const state = editorFromRows(t, recurring, 'promotion')
    const changed = { ...state, steps: [state.steps[0], { ...state.steps[1], value: '30' }] }
    expect(bodyFromEditor(t, changed, recurring, 'USD', 12).body!.phases.map((phase) => phase.name)).toEqual(['Free trial', '30% off'])
    const custom = targetOptions(line, [line], [row({ value: 50, fromMonth: 1, toMonth: 3, phaseName: 'Spring promo' })])[0]
    const loaded = editorFromRows(t, custom, 'promotion')
    expect(loaded.steps[0]).toMatchObject({ name: 'Spring promo', nameTouched: true })
    expect(bodyFromEditor(t, { ...loaded, steps: [{ ...loaded.steps[0], value: '30' }] }, custom, 'USD', 12).body!.phases[0].name).toBe('Spring promo')
  })
})

describe('Then past the term (F4)', () => {
  const recurring = targetOptions(line, [line], [])[0]
  const filling: EditorState = { ...withMode(editorFromRows(t, recurring, 'promotion'), 'phases', 'promotion'),
    steps: [{ ...emptyStep('discount_percent'), value: '10', length: '1', unit: 'year' }], then: { kind: 'price_override', value: '120' } }

  it('refuses a Then price after phases that fill the term, on the Then row', () => {
    expect(bodyFromEditor(t, filling, recurring, 'USD', 12)).toMatchObject({ body: null, error: 'THEN_PAST_TERM', stepIndex: 1 })
    // Regular price after the term is fine, and so is a Then inside a longer term.
    expect(bodyFromEditor(t, { ...filling, then: { kind: 'regular', value: '' } }, recurring, 'USD', 12).error).toBeNull()
    expect(bodyFromEditor(t, filling, recurring, 'USD', 24).error).toBeNull()
  })

  it('maps a server 422 code to its step, the Then one to THEN_PAST_TERM', () => {
    expect(serverEditorError(422, { error: 'PHASE_PAST_TERM', code: 'PHASE_PAST_TERM', stepIndex: 1 }, 1)).toEqual({ code: 'THEN_PAST_TERM', stepIndex: 1 })
    expect(serverEditorError(422, { error: 'PHASE_PAST_TERM', code: 'PHASE_PAST_TERM', stepIndex: 0 }, 1)).toEqual({ code: 'PHASE_PAST_TERM', stepIndex: 0 })
    expect(serverEditorError(422, { error: 'INVALID_PERCENT', code: 'INVALID_PERCENT', stepIndex: 2 }, 3)).toEqual({ code: 'INVALID_PERCENT', stepIndex: 2 })
    expect(serverEditorError(409, { error: 'STALE_REVISION' }, 1)).toEqual({ code: 'STALE_REVISION' })
    expect(serverEditorError(422, { error: 'ADJUSTMENT_OVERLAP', code: 'ADJUSTMENT_OVERLAP', adjustmentId: 'x' }, 1)).toEqual({ code: 'ADJUSTMENT_OVERLAP' })
  })
})

describe('round trip of API-stored sets: an unchanged save keeps every row (D4)', () => {
  const resave = (rows: StoredRow[], index = 0) => {
    const option = targetOptions(line, [line], rows)[index]
    const { body, error } = bodyFromEditor(t, editorFromRows(t, option, 'promotion'), option, 'USD', line.termMonths)
    expect(error).toBeNull()
    return planTargetWrite(option.rows, rowsForTarget(body!, line.termMonths))
  }
  const ids = (plan: ReturnType<typeof resave>) => ({ keep: plan.keep.map((entry) => entry.id), update: plan.update.map((entry) => entry.row.id), create: plan.create.length, remove: plan.remove.map((entry) => entry.id) })

  it('a named Then (Trial months 1-3, Standard from month 4)', () => {
    const rows = [row({ adjustmentType: 'price_override', value: 50, currencyCode: 'USD', fromMonth: 1, toMonth: 3, phaseName: 'Trial' }),
      row({ adjustmentType: 'price_override', value: 90, currencyCode: 'USD', fromMonth: 4, toMonth: null, phaseName: 'Standard' })]
    expect(ids(resave(rows))).toEqual({ keep: rows.map((entry) => entry.id), update: [], create: 0, remove: [] })
  })

  it('a legacy "months 4-6 only" row without a name is named on resave, in place (billing never gets an unnamed phase)', () => {
    const rows = [row({ value: 40, currencyCode: null, fromMonth: 4, toMonth: 6, phaseName: null })]
    const plan = resave(rows)
    expect(ids(plan)).toEqual({ keep: [], update: rows.map((entry) => entry.id), create: 0, remove: [] })
    expect(plan.update[0].input.phaseName).toBe('40% off')
  })

  it('mixed types and currencies (Set price in USD, % off without currency, amount off)', () => {
    const rows = [row({ adjustmentType: 'price_override', value: 0, currencyCode: 'USD', fromMonth: 1, toMonth: 1, phaseName: 'Free trial' }),
      row({ value: 50, currencyCode: null, fromMonth: 2, toMonth: 4, phaseName: 'Half price' }),
      row({ adjustmentType: 'discount_absolute', value: 10, currencyCode: 'USD', fromMonth: 7, toMonth: 9, phaseName: null }),
      row({ adjustmentType: 'discount_percent', value: 5, currencyCode: null, fromMonth: 10, toMonth: null })]
    // Only the unnamed amount-off phase changes: it gets its name ("$10.00 off").
    const plan = resave(rows)
    expect(ids(plan)).toEqual({ keep: [rows[0].id, rows[1].id, rows[3].id], update: [rows[2].id], create: 0, remove: [] })
    expect(plan.update[0].input.phaseName).toBe('$10.00 off')
  })

  it('mixed reasons: the shown (first) reason applies to every row (§3.4), so only the other-reason row is updated', () => {
    const rows = [row({ value: 20, fromMonth: 1, toMonth: 3, phaseName: '20% off' }), row({ value: 10, fromMonth: 4, toMonth: 6, reasonCode: 'loyalty', phaseName: '10% off' })]
    expect(ids(resave(rows))).toEqual({ keep: [rows[0].id], update: [rows[1].id], create: 0, remove: [] })
  })

  it('a One price charge row with a stored name', () => {
    const rows = [row({ level: 'charge', chargeCode: 'setup', chargeTypeFilter: null, adjustmentType: 'price_override', value: 80, currencyCode: 'USD', phaseName: 'Install' })]
    const index = targetOptions(line, [line], rows).findIndex((option) => option.key === `charge:${lineId}:setup`)
    expect(ids(resave(rows, index))).toEqual({ keep: rows.map((entry) => entry.id), update: [], create: 0, remove: [] })
  })
})

describe('save gate', () => {
  const preview = { key: 'a', errors: [] }
  it('enables Save only for the preview of the current body', () => {
    expect(canSaveTarget({ previewKey: 'a', preview, saving: false, previewing: false, serverError: null })).toBe(true)
    // The body changed; the preview is of the old one until the fresh one arrives.
    expect(canSaveTarget({ previewKey: 'b', preview, saving: false, previewing: false, serverError: null })).toBe(false)
    expect(canSaveTarget({ previewKey: null, preview, saving: false, previewing: false, serverError: null })).toBe(false)
    expect(canSaveTarget({ previewKey: 'a', preview: null, saving: false, previewing: false, serverError: null })).toBe(false)
    expect(canSaveTarget({ previewKey: 'a', preview: { key: 'a', errors: [{}] }, saving: false, previewing: false, serverError: null })).toBe(false)
    expect(canSaveTarget({ previewKey: 'a', preview, saving: true, previewing: false, serverError: null })).toBe(false)
    expect(canSaveTarget({ previewKey: 'a', preview, saving: false, previewing: true, serverError: null })).toBe(false)
    expect(canSaveTarget({ previewKey: 'a', preview, saving: false, previewing: false, serverError: 'X' })).toBe(false)
  })
})

describe('names, never codes (PR #153 review)', () => {
  it('shows a charge that left the line as "Removed charge", not by its code', () => {
    const orphan = row({ level: 'charge', chargeCode: 'OLD_FEE', chargeTypeFilter: null, adjustmentType: 'price_override', value: 5, currencyCode: 'USD' })
    const option = targetOptions(line, [line], [orphan]).find((entry) => entry.target.level === 'charge' && entry.target.chargeCode === 'OLD_FEE')!
    expect(option.removed).toBe(true)
    expect(targetOptionLabel(t, option)).toBe('Removed charge (Set price $5.00)')
    expect(targetOptionLabel(t, option)).not.toContain('OLD_FEE')
  })

  it('counts phases with the locale plural forms', () => {
    const dict: Record<string, string> = {
      'cpq.phases.count.one': '{count} faza', 'cpq.phases.count.few': '{count} fazy', 'cpq.phases.count.many': '{count} faz', 'cpq.phases.count.other': '{count} fazy',
    }
    const pl: Translate = Object.assign((key: string, fallback: string, params?: Record<string, string | number>) =>
      (dict[key] ?? fallback).replace(/\{(\w+)\}/g, (_: string, name: string) => String(params?.[name])), { locale: 'pl' })
    const phases = (count: number) => Array.from({ length: count }, (_, index) => row({ fromMonth: index + 1, toMonth: index + 1, value: 10 }))
    expect(targetOptionLabel(pl, targetOptions(line, [line], phases(1))[0])).toBe('Whole line · recurring (1 faza)')
    expect(targetOptionLabel(pl, targetOptions(line, [line], phases(3))[0])).toBe('Whole line · recurring (3 fazy)')
    expect(targetOptionLabel(pl, targetOptions(line, [line], phases(5))[0])).toBe('Whole line · recurring (5 faz)')
    // English: one / other.
    expect(targetOptionLabel(Object.assign(t, { locale: 'en' }), targetOptions(line, [line], phases(1))[0])).toBe('Whole line · recurring (1 phase)')
  })

  it('suggests a name for a stored row without one and never saves an empty name', () => {
    const option = targetOptions(line, [line], [row({ adjustmentType: 'discount_absolute', value: 20, currencyCode: 'USD', fromMonth: 1, toMonth: 2, phaseName: null })])[0]
    const state = editorFromRows(t, option, 'promotion', 'USD')
    expect(state.steps[0]).toMatchObject({ name: '', nameTouched: false })
    const cleared = { ...state, steps: [{ ...state.steps[0], name: '  ', nameTouched: true }] }
    const { body } = bodyFromEditor(t, cleared, option, 'USD', line.termMonths)
    expect(body?.phases[0]).toMatchObject({ adjustmentType: 'discount_absolute', value: 20, name: '$20.00 off' })
  })

  it('writes the one-line schedule with the currency, as the table cells do', () => {
    const segment = (fromMonth: number, toMonth: number | null, price: number) => ({ fromMonth, toMonth, unitPrice: price, totalPrice: price, standardUnitPrice: 90, standardTotalPrice: 90, source: 'manual' as const, name: null })
    expect(scheduleText(t, [segment(1, 1, 0), segment(2, null, 90)], 12, 'USD')).toBe('Month 1: $0.00 · From month 2: $90.00')
  })
})
