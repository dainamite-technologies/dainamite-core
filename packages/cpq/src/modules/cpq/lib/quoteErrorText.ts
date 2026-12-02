/**
 * Translated text for coded CPQ errors shown in the backoffice: quote line
 * validation errors (`V-LINE-1`, `V-LINE-2`, `V-QBUN-3`) and the 422 `PRICING_UNAVAILABLE`
 * refusal of a status change, conversion or activation.
 *
 * The server keeps its English `message` for API and AI consumers and adds a
 * stable `code` / `hint` (plus `params`). These helpers map a known code to a
 * dictionary key and fall back to the server's English text for anything
 * else, so an unknown or older error still says something.
 *
 * Client-safe and pure: the caller passes its `t` (from `useT()`).
 */
type TranslateParams = Record<string, string | number>
/** `useT()` fits; so does `englishText` (lib/viewText.ts). */
export type TranslateText = (key: string, fallback: string, params?: TranslateParams) => string

/** A validation error or a `PRICING_UNAVAILABLE` entry, as JSON from the API. */
export type CodedErrorLike = {
  code?: unknown
  params?: unknown
  chargeName?: unknown
  chargeCode?: unknown
  message?: unknown
}

const PRICING_UNAVAILABLE = 'PRICING_UNAVAILABLE'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

/** The charge a V-LINE-2 error names: from `params`, else from the entry itself (`PRICING_UNAVAILABLE` `errors[]`). */
function chargeParams(error: CodedErrorLike): { chargeName: string; chargeCode: string } | null {
  const source = isRecord(error.params) ? error.params : error
  const chargeCode = text(source.chargeCode)
  if (!chargeCode) return null
  return { chargeName: text(source.chargeName) ?? chargeCode, chargeCode }
}

/** The bundle (and deleted offering) a V-QBUN-3 error names, from `params`. */
function bundleParams(error: CodedErrorLike): { bundleName: string; offeringName: string | null; offeringDeleted: boolean } | null {
  if (!isRecord(error.params)) return null
  const bundleName = text(error.params.bundleName)
  if (!bundleName) return null
  return { bundleName, offeringName: text(error.params.offeringName), offeringDeleted: error.params.offeringDeleted === true }
}

/** One validation error in the UI language; the server `message` for codes this helper does not know. */
export function validationErrorText(t: TranslateText, error: CodedErrorLike): string {
  const message = text(error.message) ?? ''
  switch (error.code) {
    case 'V-LINE-1':
      return t('cpq.quotes.errors.vLine1', "V-LINE-1: No charge of this offering applies to the line's configuration")
    case 'V-LINE-2': {
      const charge = chargeParams(error)
      if (!charge) return message
      return t(
        'cpq.quotes.errors.vLine2',
        'V-LINE-2: Charge "{chargeName}" ({chargeCode}) cannot be priced: its pricing table is missing, inactive or deleted',
        charge,
      )
    }
    case 'V-QBUN-3': {
      const bundle = bundleParams(error)
      if (!bundle) return message
      if (bundle.offeringDeleted && bundle.offeringName) {
        return t(
          'cpq.quotes.errors.vQbun3OfferingDeleted',
          'V-QBUN-3: Offering "{offeringName}" was deleted from the catalog and is no longer a component of bundle {bundleName}',
          { offeringName: bundle.offeringName, bundleName: bundle.bundleName },
        )
      }
      return t('cpq.quotes.errors.vQbun3', 'V-QBUN-3: This item is not a component of bundle {bundleName}', {
        bundleName: bundle.bundleName,
      })
    }
    case 'OFFERING_DELETED': {
      const params = error.params as { offeringName?: unknown } | undefined
      if (typeof params?.offeringName !== 'string') return message
      return t('cpq.quotes.errors.offeringDeleted', 'Offering "{offeringName}" was deleted from the catalog', {
        offeringName: params.offeringName,
      })
    }
    default:
      return message
  }
}

/** The next step of a `PRICING_UNAVAILABLE` refusal (`hint`), else the server's English `message`. */
export function pricingUnavailableHintText(t: TranslateText, hint: unknown, fallback: unknown): string | null {
  switch (hint) {
    case 'restore_and_recalculate':
      return t(
        'cpq.quotes.errors.pricingUnavailableHint.restoreAndRecalculate',
        'Restore or re-activate the pricing table (or point the charge at a live table), then recalculate the quote.',
      )
    case 'back_to_ready':
      return t(
        'cpq.quotes.errors.pricingUnavailableHint.backToReady',
        'Restore or re-activate the pricing table, move the quote back to ready, recalculate it, and send it to the customer again.',
      )
    case 'cancel_order':
      return t(
        'cpq.quotes.errors.pricingUnavailableHint.cancelOrder',
        'Cancel this order, restore or re-activate the pricing table, then recalculate the quote, send it to the customer again and convert it.',
      )
    default:
      return text(fallback)
  }
}

/**
 * One line for a refused API call: the error, its reasons (`errors[]`) and the
 * next step. `PRICING_UNAVAILABLE` is translated in full; other coded refusals
 * (BUNDLE_INCOMPLETE, ...) keep the server text of `error` and `message`, with
 * any V-LINE reasons translated.
 */
export function apiErrorText(t: TranslateText, body: unknown, status: number): string {
  const json = isRecord(body) ? body : {}
  const reasons = Array.isArray(json.errors)
    ? json.errors.filter(isRecord).map((entry) => validationErrorText(t, entry)).filter((reason) => reason.length > 0)
    : []
  const pricingUnavailable = json.error === PRICING_UNAVAILABLE
  const base = pricingUnavailable
    ? t('cpq.quotes.errors.pricingUnavailable', 'Action refused')
    : text(json.error) ?? t('cpq.common.requestFailed', 'Request failed ({status})', { status })
  const nextStep = pricingUnavailable ? pricingUnavailableHintText(t, json.hint, json.message) : text(json.message)
  const head = reasons.length > 0 ? `${base}: ${reasons.join('; ')}.` : base
  return nextStep ? `${head} ${nextStep}` : head
}
