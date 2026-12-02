/**
 * Bill Run / outcome status labels: every enum value has a literal key in
 * every dictionary, and nothing falls back to the raw code.
 */

import { BILL_RUN_OUTCOME_STATUSES, BILL_RUN_STATUSES } from '../../data/validators'
import { billRunOutcomeStatusLabel, billRunStatusLabel, humanizeCode } from '../../lib/runStatusLabel'
import en from '../../i18n/en.json'
import pl from '../../i18n/pl.json'
import de from '../../i18n/de.json'
import es from '../../i18n/es.json'

const dictionaries: Record<string, Record<string, string>> = { en, pl, de, es }

function recordingT() {
  const keys: string[] = []
  const t = (key: string, fallback: string) => {
    keys.push(key)
    return fallback
  }
  return { t, keys }
}

describe('billRunStatusLabel', () => {
  it.each(BILL_RUN_STATUSES)('maps %s to its literal key, translated in en/pl/de/es', (status) => {
    const { t, keys } = recordingT()
    const label = billRunStatusLabel(status, t)
    expect(keys).toEqual([`billing.runs.status.${status}`])
    expect(label).not.toBe(status)
    for (const [locale, dict] of Object.entries(dictionaries)) {
      expect({ locale, value: typeof dict[keys[0]] }).toEqual({ locale, value: 'string' })
    }
  })

  it('uses the dictionary text', () => {
    const t = (key: string, fallback: string) => pl[key as keyof typeof pl] ?? fallback
    expect(billRunStatusLabel('completed', t)).toBe(pl['billing.runs.status.completed'])
    expect(billRunStatusLabel('partial_failure', t)).toBe(pl['billing.runs.status.partial_failure'])
  })

  it('humanises an unexpected value instead of showing the code', () => {
    const { t } = recordingT()
    expect(billRunStatusLabel('waiting_for_lock', t)).toBe('Waiting for lock')
  })
})

describe('billRunOutcomeStatusLabel', () => {
  it.each(BILL_RUN_OUTCOME_STATUSES)('maps %s to its literal key, translated in en/pl/de/es', (status) => {
    const { t, keys } = recordingT()
    const label = billRunOutcomeStatusLabel(status, t)
    expect(keys).toEqual([`billing.runs.outcomes.status.${status}`])
    expect(label).not.toBe(status)
    for (const [locale, dict] of Object.entries(dictionaries)) {
      expect({ locale, value: typeof dict[keys[0]] }).toEqual({ locale, value: 'string' })
    }
  })

  it('humanises an unexpected value', () => {
    const { t } = recordingT()
    expect(billRunOutcomeStatusLabel('odd_value', t)).toBe('Odd value')
  })
})

describe('humanizeCode', () => {
  it('turns snake case into a sentence', () => {
    expect(humanizeCode('partial_failure')).toBe('Partial failure')
    expect(humanizeCode('')).toBe('')
  })
})
