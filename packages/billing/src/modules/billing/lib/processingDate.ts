import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

/**
 * Operator-chosen processing dates (spec 2026-12-10, BD8 and rule 17).
 *
 * A date an operator enters for something that "happened" (a payment's
 * `receivedAt`, a funding check's `asOfDate`) must not be after today (UTC)
 * unless the organization turned on `allowFutureProcessingDates`, which demo
 * instances use to walk through months of a customer's life in one session.
 */

export const FUTURE_PROCESSING_DATE = 'billing.processing_date.future_not_allowed'

export function todayIsoUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

export function assertProcessingDateAllowed(
  date: string,
  settings: { allowFutureProcessingDates?: boolean | null },
  now: Date = new Date(),
): void {
  if (settings.allowFutureProcessingDates === true) return
  const today = todayIsoUtc(now)
  if (date > today) {
    throw new CrudHttpError(422, {
      error: `The date ${date} is after today (${today})`,
      code: FUTURE_PROCESSING_DATE,
      params: { date, today },
    })
  }
}
