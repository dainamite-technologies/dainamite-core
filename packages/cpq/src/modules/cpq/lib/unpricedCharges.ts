import { pricingUnavailableMessage } from './lineCompleteness'

/**
 * Error code for an order write refused because a line carries a charge the
 * engine could not price (`pricingUnavailable`, V-LINE-2: its pricing table is
 * missing, inactive or deleted; xd-186 G-PT-7).
 *
 * Such a charge stores 0. Converting or activating it would create a new
 * subscription without its recurring charge, or (ARC) re-rate a live item to
 * 0, which ends its billing. So both steps refuse with 422 instead.
 */
export const PRICING_UNAVAILABLE_ERROR = 'PRICING_UNAVAILABLE'

/**
 * What the operator does next, returned as `message` next to the error.
 * Conversion never re-prices (that would change terms the customer accepted)
 * and an accepted quote cannot be recalculated, so the quote goes back to
 * `ready` first.
 */
export const PRICING_UNAVAILABLE_HINTS = {
  convert:
    'Restore or re-activate the pricing table, move the quote back to ready, recalculate it, and send it to the customer again.',
  transition: 'Restore or re-activate the pricing table (or point the charge at a live table), then recalculate the quote.',
  activate:
    'Cancel this order, restore or re-activate the pricing table, then recalculate the quote, send it to the customer again and convert it.',
} as const

export type UnpricedChargeError = {
  lineId: string
  chargeCode: string
  chargeName: string
  message: string
}

type StoredLine = { lineId: string; charges?: Array<Record<string, unknown>> | null }

/** Every stored charge flagged `pricingUnavailable`, one error per charge. */
export function findUnpricedCharges(lines: StoredLine[]): UnpricedChargeError[] {
  const errors: UnpricedChargeError[] = []
  for (const line of lines) {
    for (const charge of line.charges ?? []) {
      if (!charge?.pricingUnavailable) continue
      const chargeCode = String(charge.chargeCode ?? '')
      const chargeName = String(charge.chargeName ?? chargeCode)
      errors.push({
        lineId: line.lineId,
        chargeCode,
        chargeName,
        message: pricingUnavailableMessage({ chargeCode, chargeName }),
      })
    }
  }
  return errors
}
