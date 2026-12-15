import {
  bulkSkipReasonLabel,
  chargeBehaviorLabel,
  itemTypeLabel,
  itemTypeTagLabel,
  ownPeriodLabel,
  phaseDurationLabel,
  phaseName,
  phasePriceText,
  statusLabel,
  statusPeriodTooltip,
  unitWordLabel,
  type LabelTranslate,
} from '../../lib/itemLabels'
import { readFileSync } from 'fs'
import { join } from 'path'
import { formatBillingMoney } from '../../lib/displayMoney'
import { countText, PLURAL_CATEGORIES } from '../../lib/plurals'
import { fallbackLabelTranslate, loadDocumentLabelTranslator } from '../../lib/documentTranslator'
import { newPhaseRow, phaseRowFullyBilled, phaseRowsEditTouchesBilled, startingPhaseRows } from '../../lib/phaseEditorRows'
import { currentPhasePill, upcomingStatusPeriod, type StatusPeriodRow } from '../../lib/itemStatusLabel'

const t = fallbackLabelTranslate

function loadDict(lang: string): Record<string, string> {
  return JSON.parse(readFileSync(join(__dirname, '..', '..', 'i18n', `${lang}.json`), 'utf8')) as Record<string, string>
}

/** A translator over the real billing dictionary of `lang` (placeholders filled). */
function dictionaryTranslate(lang: string): LabelTranslate {
  const dict = loadDict(lang)
  return (key, fallback, params) => fallbackLabelTranslate(key, dict[key] ?? fallback, params)
}

describe('item labels: names and translated words, never ids or raw codes', () => {
  it('translates types, statuses and charging', () => {
    expect(itemTypeLabel(t, 'recurring')).toBe('Recurring (per cycle)')
    expect(itemTypeLabel(t, 'weird')).toBe('Unknown type')
    expect(statusLabel(t, 'suspended')).toBe('Suspended')
    expect(statusLabel(t, 'nope')).toBe('Unknown status')
    expect(chargeBehaviorLabel(t, 'grace', 'no_charge')).toBe('Billed normally')
    expect(chargeBehaviorLabel(t, 'paused', null)).toBe('No charge')
    expect(chargeBehaviorLabel(t, 'suspended', null)).toBe('Keep charging')
  })

  it('names unnamed phases like the item screens and invoice lines do', () => {
    expect(phaseName(t, null, 0, 'free')).toBe('Free period')
    expect(phaseName(t, '  ', 2, 'fixed')).toBe('Phase 3')
    expect(phaseName(t, 'Year 1', 0, 'fixed')).toBe('Year 1')
  })

  it('names an unnamed phase that charges nothing "Free period", whatever its price type', () => {
    expect(phaseName(t, null, 0, 'fixed', 0)).toBe('Free period')
    expect(phaseName(t, null, 0, 'fixed', '0.0000')).toBe('Free period')
    expect(phaseName(t, null, 1, 'percent_off', 100)).toBe('Free period')
    expect(phaseName(t, null, 0, 'fixed', 10)).toBe('Phase 1')
    expect(phaseName(t, null, 1, 'percent_off', 50)).toBe('Phase 2')
    expect(phaseName(t, null, 2, 'fixed', null)).toBe('Phase 3')
    expect(phaseName(t, 'Trial', 0, 'fixed', 0)).toBe('Trial')
  })

  it('formats phase prices as money with the currency, in the locale', () => {
    const money = formatBillingMoney(79900, 'COP', 'en')
    expect(money).toMatch(/COP/)
    expect(money).toMatch(/79,900/)
    expect(phasePriceText(t, 'fixed', 79900, 'COP', 'en')).toBe(money)
    expect(phasePriceText(t, 'amount_off', 5, 'EUR', 'en')).toBe(`${formatBillingMoney(5, 'EUR', 'en')} off`)
    expect(phasePriceText(t, 'percent_off', 50, 'COP', 'en')).toBe('50% off')
    expect(phasePriceText(t, 'free', null, 'COP', 'en')).toBe('Free')
    expect(phasePriceText(t, 'fixed', 79900, 'COP', 'en')).not.toMatch(/^79900 COP$/)
  })

  it('periods, durations and bulk skip reasons read as words', () => {
    expect(ownPeriodLabel(t, 'monthly', 3)).toBe('every 3 months')
    expect(ownPeriodLabel(t, null, null)).toBe('Same as account')
    expect(phaseDurationLabel(t, 'year', 1)).toBe('1 year')
    expect(phaseDurationLabel(t, 'month', 2)).toBe('2 months')
    expect(bulkSkipReasonLabel(t, 'not_recurring')).toBe('Usage line: billed from usage, never paused')
    expect(bulkSkipReasonLabel(t, 'read_only')).toMatch(/CPQ/)
  })

  it('counted texts take the plural form of the locale (Intl.PluralRules), never "lata/lat"', () => {
    const pl = dictionaryTranslate('pl')
    expect(ownPeriodLabel(pl, 'annually', 1, 'pl')).toBe('co rok')
    expect(ownPeriodLabel(pl, 'annually', 2, 'pl')).toBe('co 2 lata')
    expect(ownPeriodLabel(pl, 'annually', 5, 'pl')).toBe('co 5 lat')
    expect(ownPeriodLabel(pl, 'monthly', 3, 'pl')).toBe('co 3 miesiące')
    expect(ownPeriodLabel(pl, 'monthly', 12, 'pl')).toBe('co 12 miesięcy')
    expect(ownPeriodLabel(pl, 'monthly', 22, 'pl')).toBe('co 22 miesiące')
    expect(phaseDurationLabel(pl, 'year', 1, 'pl')).toBe('1 rok')
    expect(phaseDurationLabel(pl, 'year', 4, 'pl')).toBe('4 lata')
    expect(phaseDurationLabel(pl, 'year', 5, 'pl')).toBe('5 lat')
    expect(phaseDurationLabel(pl, 'week', 2, 'pl')).toBe('2 tygodnie')
    expect(phaseDurationLabel(pl, 'day', 5, 'pl')).toBe('5 dni')
    expect(unitWordLabel(pl, 'month', 1, 'pl')).toBe('miesiąc')
    expect(unitWordLabel(pl, 'month', 3, 'pl')).toBe('miesiące')
    expect(unitWordLabel(pl, 'month', 5, 'pl')).toBe('miesięcy')
    expect(countText(pl, 'billing.accounts.items.bulk_status.skipped_title', { one: '', other: '' }, 1, 'pl')).toBe('Pominięto 1 pozycję')
    expect(countText(pl, 'billing.accounts.items.bulk_status.skipped_title', { one: '', other: '' }, 3, 'pl')).toBe('Pominięto 3 pozycje')
    expect(countText(pl, 'billing.accounts.items.bulk_status.skipped_title', { one: '', other: '' }, 7, 'pl')).toBe('Pominięto 7 pozycji')
    expect(ownPeriodLabel(t, 'annually', 1, 'en')).toBe('every year')
    expect(unitWordLabel(t, 'month', 1, 'en')).toBe('month')
    expect(unitWordLabel(t, 'month', 2, 'en')).toBe('months')
    const de = dictionaryTranslate('de')
    expect(phaseDurationLabel(de, 'month', 1, 'de')).toBe('1 Monat')
    expect(phaseDurationLabel(de, 'month', 3, 'de')).toBe('3 Monate')
  })

  it('status pill tooltip: period, charging and the reason in words', () => {
    const text = statusPeriodTooltip(t, { status: 'paused', fromDate: '2026-12-01', toDate: '2026-12-31', chargeBehavior: 'no_charge', reason: ' Travel ' }, 'en')
    expect(text).toMatch(/^.+ to .+, No charge\. Reason: Travel$/)
    expect(text).not.toMatch(/2026-12-01|no_charge/)
    expect(statusPeriodTooltip(t, { status: 'grace', fromDate: '2026-12-01', toDate: null, chargeBehavior: 'charge', reason: null }, 'en')).toMatch(
      /open-ended, Billed normally$/,
    )
  })

  it('money hints use the locale formatter (decimal comma in Polish)', () => {
    expect(formatBillingMoney(244.77, 'PLN', 'pl')).toMatch(/244,77/)
    expect(formatBillingMoney(0.1234, 'EUR', 'de', 4)).toMatch(/0,1234/)
  })

  it('every plural key family (has a `.few` form) is complete: one / few / many / other, in every dictionary', () => {
    for (const lang of ['en', 'pl', 'de', 'es']) {
      const dict = loadDict(lang)
      const bases = new Set(
        Object.keys(dict)
          .filter((key) => key.endsWith('.few'))
          .map((key) => key.replace(/\.few$/, '')),
      )
      expect(bases.size).toBeGreaterThan(0)
      for (const base of bases) {
        for (const form of PLURAL_CATEGORIES) expect([lang, `${base}.${form}`, typeof dict[`${base}.${form}`]]).toEqual([lang, `${base}.${form}`, 'string'])
      }
      expect(Object.entries(dict).filter(([key, value]) => key.startsWith('billing.items.') && /\w\/\w/.test(value))).toEqual([])
    }
  })

  it('document translator: placeholders filled; without dictionaries it falls back to English', async () => {
    expect(fallbackLabelTranslate('k', 'Phase {n}', { n: 2 })).toBe('Phase 2')
    const translate = await loadDocumentLabelTranslator('pl')
    expect(typeof translate('billing.items.phases.default_name', 'Phase {n}', { n: 4 })).toBe('string')
  })
})

describe('phase editor: starting rows', () => {
  it('on an invoiced item the first row keeps the billed days at the regular price, so the server rule accepts it', () => {
    const rows = startingPhaseRows({ billStartDate: '2026-11-01', billedToDate: '2026-11-30', regularPrice: '199.00' })
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ mode: 'until', untilDate: '2026-11-30', priceType: 'fixed', value: '199' })
    const promo = { ...rows[1], priceType: 'percent_off' as const, value: '50' }
    expect(
      phaseRowsEditTouchesBilled({
        before: { billStartDate: '2026-11-01', phasesEnabled: false, rows: [] },
        after: { billStartDate: '2026-11-01', phasesEnabled: true, rows: [rows[0], promo] },
        billedToDate: '2026-11-30',
        regularPrice: 199,
      }),
    ).toBe(false)
    // The old default (a free first month over the billed days) is what the server refuses.
    expect(
      phaseRowsEditTouchesBilled({
        before: { billStartDate: '2026-11-01', phasesEnabled: false, rows: [] },
        after: { billStartDate: '2026-11-01', phasesEnabled: true, rows: [newPhaseRow()] },
        billedToDate: '2026-11-30',
        regularPrice: 199,
      }),
    ).toBe(true)
  })

  it('not invoiced yet (or no price): one editable free month', () => {
    expect(startingPhaseRows({ billStartDate: '2026-12-01', billedToDate: null, regularPrice: '199' })).toEqual([
      expect.objectContaining({ mode: 'duration', priceType: 'free', durationCount: '1', durationUnit: 'month' }),
    ])
    expect(startingPhaseRows({ billStartDate: '2026-12-01', billedToDate: '2026-11-30', regularPrice: '199' })).toHaveLength(1)
    expect(startingPhaseRows({ billStartDate: '2026-11-01', billedToDate: '2026-11-30', regularPrice: '' })).toHaveLength(1)
  })
})

describe('phase editor: the same "billed days are frozen" rule as the server', () => {
  const free = newPhaseRow({ priceType: 'free', durationCount: '1', durationUnit: 'month' })
  const promo = newPhaseRow({ priceType: 'percent_off', value: '50', durationCount: '2', durationUnit: 'month' })
  const side = (rows = [free, promo], enabled = true) => ({ billStartDate: '2026-12-01', phasesEnabled: enabled, rows })

  it('a row is read-only only when every day of it is invoiced', () => {
    expect(phaseRowFullyBilled({ start: '2026-12-01', end: '2026-12-31' }, '2026-12-31')).toBe(true)
    expect(phaseRowFullyBilled({ start: '2027-01-01', end: '2027-02-28' }, '2026-12-31')).toBe(false)
    expect(phaseRowFullyBilled({ start: '2027-01-01', end: '2027-02-28' }, '2027-01-31')).toBe(false)
    expect(phaseRowFullyBilled({ start: '2026-12-01', end: '2026-12-31' }, null)).toBe(false)
    expect(phaseRowFullyBilled(null, '2026-12-31')).toBe(false)
  })

  it('refuses a change that re-prices an invoiced day, allows future-only and name-only changes', () => {
    const billed = '2026-12-31'
    // Free month invoiced: making it 25% off re-prices December.
    const paidTrial = newPhaseRow({ priceType: 'percent_off', value: '25', durationCount: '1', durationUnit: 'month' })
    expect(phaseRowsEditTouchesBilled({ before: side(), after: side([paidTrial, promo]), billedToDate: billed, regularPrice: 79900 })).toBe(true)
    // Switching phases off after the trial was invoiced re-prices December too.
    expect(phaseRowsEditTouchesBilled({ before: side(), after: side(undefined, false), billedToDate: billed, regularPrice: 79900 })).toBe(true)
    // Changing the promotion that starts in January only touches unbilled days.
    const promo25 = { ...promo, value: '25' }
    expect(phaseRowsEditTouchesBilled({ before: side(), after: side([free, promo25]), billedToDate: billed, regularPrice: 79900 })).toBe(false)
    // Renaming the invoiced phase is cosmetic.
    expect(phaseRowsEditTouchesBilled({ before: side(), after: side([{ ...free, name: 'Trial' }, promo]), billedToDate: billed, regularPrice: 79900 })).toBe(false)
    // Nothing invoiced: anything goes.
    expect(phaseRowsEditTouchesBilled({ before: side(), after: side([paidTrial, promo]), billedToDate: null, regularPrice: 79900 })).toBe(false)
  })
})

describe('pill helpers', () => {
  it('an upcoming phase pill carries its start date ("from {date}")', () => {
    const pill = currentPhasePill(
      [{ id: 'p', sequence: 0, name: 'Free trial', durationUnit: 'month', durationCount: 1, untilDate: null, startDate: '2027-01-10', endDate: '2027-02-09', priceType: 'free', value: null }],
      true,
      '2026-12-01',
    )
    expect(pill).toMatchObject({ upcoming: true, startDate: '2027-01-10', endDate: '2027-02-09' })
  })

  it('upcomingStatusPeriod picks the next future status', () => {
    const periods: StatusPeriodRow[] = [
      { id: 'a', status: 'paused', fromDate: '2027-03-01', toDate: null, chargeBehavior: 'no_charge', reason: 'Travel' },
      { id: 'b', status: 'suspended', fromDate: '2027-02-01', toDate: '2027-02-10', chargeBehavior: 'charge', reason: null },
      { id: 'c', status: 'grace', fromDate: '2026-11-01', toDate: '2026-11-05', chargeBehavior: 'charge', reason: null },
    ]
    expect(upcomingStatusPeriod(periods, '2026-12-01')?.id).toBe('b')
    expect(upcomingStatusPeriod(periods, '2027-03-05')).toBeNull()
  })
})

describe('itemTypeTagLabel (short line type tag, Walix UI findings)', () => {
  const t = (key: string, fallback?: string) => `${key}|${fallback}`
  it('names known types with the short type keys and never prints the raw code', () => {
    expect(itemTypeTagLabel(t, 'recurring')).toBe('billing.items.type.recurring|Recurring')
    expect(itemTypeTagLabel(t, 'one_time')).toBe('billing.items.type.one_time|One-time')
    expect(itemTypeTagLabel(t, 'usage')).toBe('billing.items.type.usage|Usage')
    expect(itemTypeTagLabel(t, 'receipt')).toBe('billing.items.type.receipt|Top-up')
    expect(itemTypeTagLabel(t, 'manual')).toBe('billing.items.type.manual|Manual')
    expect(itemTypeTagLabel(t, 'weird')).toBe('billing.items.type.unknown|Unknown type')
  })
})
