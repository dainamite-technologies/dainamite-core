import { maxMergedPhaseCount } from '../../lib/chargeBillingPeriod'
import { MAX_PRICE_PHASES_PER_CHARGE } from '../../lib/payloadPhases'
import type { QuoteResult } from '../types'

/**
 * Review #1: a price change whose merged schedule would give one billing item
 * more than `MAX_PRICE_PHASES_PER_CHARGE` phases is refused with this code
 * (translated as `cpq.priceAdjustments.errors.MERGED_PHASES_TOO_MANY`).
 */
export const MERGED_PHASES_TOO_MANY = 'MERGED_PHASES_TOO_MANY'

/** The lines (of `quoteLineIds`) whose merged phases exceed the billing cap in the priced quote. */
export function linesOverPhaseLimit(quote: Pick<QuoteResult, 'lines'> | null | undefined, quoteLineIds: Iterable<string>): string[] {
  const wanted = new Set(quoteLineIds)
  const over: string[] = []
  for (const line of quote?.lines ?? []) {
    if (!wanted.has(line.lineId)) continue
    const charges = (line.charges ?? []) as unknown as Array<Record<string, unknown>>
    if (maxMergedPhaseCount(charges, Number(line.quantity ?? 1)) > MAX_PRICE_PHASES_PER_CHARGE) over.push(line.lineId)
  }
  return over
}
