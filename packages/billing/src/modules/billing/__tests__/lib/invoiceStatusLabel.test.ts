/**
 * Invoice status labels: every status has a literal key in every dictionary,
 * and nothing falls back to the raw code (the invoice detail header showed
 * "posted" untranslated before).
 */

import { INVOICE_STATUSES } from '../../data/validators'
import { invoiceStatusLabel } from '../../lib/invoiceStatusLabel'
import en from '../../i18n/en.json'
import pl from '../../i18n/pl.json'
import de from '../../i18n/de.json'
import es from '../../i18n/es.json'

const dictionaries: Record<string, Record<string, string>> = { en, pl, de, es }

describe('invoiceStatusLabel', () => {
  it.each(INVOICE_STATUSES)('maps %s to its literal key, translated in en/pl/de/es', (status) => {
    const keys: string[] = []
    const label = invoiceStatusLabel(status, (key, fallback) => {
      keys.push(key)
      return fallback
    })
    expect(keys).toEqual([`billing.invoices.status.${status}`])
    expect(label).not.toBe(status)
    for (const [locale, dict] of Object.entries(dictionaries)) {
      expect({ locale, value: dict[`billing.invoices.status.${status}`] }).toEqual({ locale, value: expect.any(String) })
    }
  })

  it('uses the translation, and humanises an unknown status instead of showing the code', () => {
    const translate = (key: string, fallback: string) => (pl as Record<string, string>)[key] ?? fallback
    expect(invoiceStatusLabel('posted', translate)).toBe((pl as Record<string, string>)['billing.invoices.status.posted'])
    expect(invoiceStatusLabel('written_off', translate)).toBe('Written off')
  })
})
