import { readFileSync } from 'fs'
import { join } from 'path'
import { apiErrorText, pricingUnavailableHintText, validationErrorText } from '../quoteErrorText'
import { englishText } from '../viewText'
import { evaluateLineCompleteness } from '../lineCompleteness'
import { findUnpricedCharges, pricingUnavailableDetails } from '../unpricedCharges'

/** Records each call and answers `<key>|<params>`, so tests see the key and params picked. */
function recordingT() {
  const calls: Array<{ key: string; fallback: string; params?: Record<string, string | number> }> = []
  const t = (key: string, fallback: string, params?: Record<string, string | number>) => {
    calls.push({ key, fallback, params })
    return `${key}|${JSON.stringify(params ?? {})}`
  }
  return { t, calls }
}

/** A translator backed by a real CPQ dictionary, with the framework's `{param}` substitution. */
function dictionaryT(locale: string) {
  const dict = JSON.parse(readFileSync(join(__dirname, '..', '..', 'i18n', `${locale}.json`), 'utf8')) as Record<string, string>
  return (key: string, fallback: string, params?: Record<string, string | number>) =>
    englishText(key, dict[key] ?? fallback, params)
}

const portCharge = { chargeName: 'Port MRC', chargeCode: 'port-mrc' }

describe('validationErrorText', () => {
  it('maps V-LINE-1 to its key', () => {
    const { t, calls } = recordingT()
    validationErrorText(t, { code: 'V-LINE-1', message: 'V-LINE-1: No charge ...' })
    expect(calls).toEqual([expect.objectContaining({ key: 'cpq.quotes.errors.vLine1', params: undefined })])
  })

  it('maps V-LINE-2 to its key with the charge from params', () => {
    const { t, calls } = recordingT()
    validationErrorText(t, { code: 'V-LINE-2', params: portCharge, message: 'V-LINE-2: ...' })
    expect(calls).toEqual([expect.objectContaining({ key: 'cpq.quotes.errors.vLine2', params: portCharge })])
  })

  it('reads the charge from a PRICING_UNAVAILABLE entry (chargeName / chargeCode on the entry)', () => {
    const { t, calls } = recordingT()
    const [entry] = findUnpricedCharges([{ lineId: 'L1', charges: [{ ...portCharge, pricingUnavailable: true }] }])
    validationErrorText(t, entry)
    expect(calls[0].params).toEqual(portCharge)
  })

  it('falls back to the server message for an unknown code, no code, or a V-LINE-2 without its charge', () => {
    const { t, calls } = recordingT()
    expect(validationErrorText(t, { code: 'V-QBUN-1', message: 'V-QBUN-1: slot empty' })).toBe('V-QBUN-1: slot empty')
    expect(validationErrorText(t, { message: 'speed is required' })).toBe('speed is required')
    expect(validationErrorText(t, { code: 'V-LINE-2', message: 'V-LINE-2: stored' })).toBe('V-LINE-2: stored')
    expect(calls).toEqual([])
  })

  it('English fallback equals the server message for both codes', () => {
    const [vLine1] = evaluateLineCompleteness({
      lineId: 'L1', attributeErrors: [], chargeCount: 0, hasChargeDefinitions: true,
      isBundleOffering: false, isArcMirrored: false, isArcCancelled: false,
    }).errors
    const [vLine2] = evaluateLineCompleteness({
      lineId: 'L1', attributeErrors: [], chargeCount: 1, hasChargeDefinitions: true, unavailableCharges: [portCharge],
      isBundleOffering: false, isArcMirrored: false, isArcCancelled: false,
    }).errors
    expect(validationErrorText(englishText, vLine1)).toBe(vLine1.message)
    expect(validationErrorText(englishText, vLine2)).toBe(vLine2.message)
    expect(validationErrorText(dictionaryT('en'), vLine2)).toBe(vLine2.message)
  })

  it('maps V-QBUN-3 to its key, and to the deleted-offering key when the offering was deleted', () => {
    const { t, calls } = recordingT()
    validationErrorText(t, { code: 'V-QBUN-3', params: { bundleName: 'Fiber Home' }, message: 'x' })
    validationErrorText(t, {
      code: 'V-QBUN-3',
      params: { bundleName: 'Fiber Home', offeringName: 'Fiber 2G', offeringDeleted: true },
      message: 'x',
    })
    expect(calls).toEqual([
      expect.objectContaining({ key: 'cpq.quotes.errors.vQbun3', params: { bundleName: 'Fiber Home' } }),
      expect.objectContaining({
        key: 'cpq.quotes.errors.vQbun3OfferingDeleted',
        params: { bundleName: 'Fiber Home', offeringName: 'Fiber 2G' },
      }),
    ])
    // Stored before the code had params: the server text.
    expect(validationErrorText(t, { code: 'V-QBUN-3', message: 'V-QBUN-3: stored' })).toBe('V-QBUN-3: stored')
  })

  it('V-QBUN-3: the English dictionary and fallbacks equal the server messages', () => {
    const plain = { code: 'V-QBUN-3', params: { bundleName: 'Fiber Home' }, message: 'V-QBUN-3: This item is not a component of bundle Fiber Home' }
    const deleted = {
      code: 'V-QBUN-3',
      params: { bundleName: 'Fiber Home', offeringName: 'Fiber 2G', offeringDeleted: true },
      message: 'V-QBUN-3: Offering "Fiber 2G" was deleted from the catalog and is no longer a component of bundle Fiber Home',
    }
    for (const error of [plain, deleted]) {
      expect(validationErrorText(englishText, error)).toBe(error.message)
      expect(validationErrorText(dictionaryT('en'), error)).toBe(error.message)
    }
    expect(validationErrorText(dictionaryT('pl'), deleted)).toBe(
      'V-QBUN-3: Produkt handlowy „Fiber 2G” został usunięty z katalogu i nie jest już komponentem pakietu „Fiber Home”',
    )
  })

  it('OFFERING_DELETED names the offering; the English dictionary equals the server message', () => {
    const error = { code: 'OFFERING_DELETED', params: { offeringName: 'Fiber 2G' }, message: 'Offering "Fiber 2G" was deleted from the catalog' }
    expect(validationErrorText(englishText, error)).toBe(error.message)
    expect(validationErrorText(dictionaryT('en'), error)).toBe(error.message)
    expect(validationErrorText(dictionaryT('pl'), error)).toBe('Produkt handlowy „Fiber 2G” został usunięty z katalogu')
    expect(validationErrorText(englishText, { code: 'OFFERING_DELETED', message: 'stored' })).toBe('stored')
  })

  it('reads naturally in Polish and keeps the code prefix', () => {
    expect(validationErrorText(dictionaryT('pl'), { code: 'V-LINE-2', params: portCharge, message: 'x' })).toBe(
      'V-LINE-2: Nie można wycenić opłaty „Port MRC” (port-mrc): jej tabela cen nie istnieje, jest nieaktywna lub została usunięta',
    )
  })
})

describe('pricingUnavailableHintText', () => {
  it.each([
    ['restore_and_recalculate', 'cpq.quotes.errors.pricingUnavailableHint.restoreAndRecalculate'],
    ['back_to_ready', 'cpq.quotes.errors.pricingUnavailableHint.backToReady'],
    ['cancel_order', 'cpq.quotes.errors.pricingUnavailableHint.cancelOrder'],
  ])('maps %s to %s', (hint, key) => {
    const { t, calls } = recordingT()
    pricingUnavailableHintText(t, hint, 'English')
    expect(calls.map((c) => c.key)).toEqual([key])
  })

  it('falls back to the server message for an unknown or missing hint', () => {
    const { t } = recordingT()
    expect(pricingUnavailableHintText(t, 'something_new', 'Do this.')).toBe('Do this.')
    expect(pricingUnavailableHintText(t, undefined, undefined)).toBeNull()
  })

  it('English fallbacks equal the server hints', () => {
    for (const step of ['transition', 'convert', 'activate'] as const) {
      const details = pricingUnavailableDetails(step, [])
      expect(pricingUnavailableHintText(englishText, details.hint, 'other')).toBe(details.message)
    }
  })
})

describe('apiErrorText', () => {
  const unpriced = findUnpricedCharges([{ lineId: 'L1', charges: [{ ...portCharge, pricingUnavailable: true }] }])

  it('translates a PRICING_UNAVAILABLE refusal: title, V-LINE-2 reasons and hint', () => {
    const body = { error: 'PRICING_UNAVAILABLE', ...pricingUnavailableDetails('transition', unpriced) }
    expect(apiErrorText(dictionaryT('pl'), body, 422)).toBe(
      'Operacja odrzucona: V-LINE-2: Nie można wycenić opłaty „Port MRC” (port-mrc): jej tabela cen nie istnieje, jest nieaktywna lub została usunięta. ' +
        'Przywróć lub ponownie aktywuj tabelę cen (albo wskaż w opłacie aktywną tabelę), a następnie przelicz ofertę.',
    )
  })

  it('keeps the server text of other coded refusals and their message', () => {
    const body = { error: 'BUNDLE_INCOMPLETE', errors: [{ message: 'V-QBUN-1: slot empty' }], message: 'Fix the bundle.' }
    expect(apiErrorText(englishText, body, 422)).toBe('BUNDLE_INCOMPLETE: V-QBUN-1: slot empty. Fix the bundle.')
  })

  it('says the request failed when the body has no error', () => {
    expect(apiErrorText(englishText, null, 500)).toBe('Request failed (500)')
    expect(apiErrorText(englishText, { error: '' }, 502)).toBe('Request failed (502)')
  })
})
