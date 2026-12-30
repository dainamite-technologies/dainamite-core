import { addDays } from './billPeriod'
import { toIsoDate, toUtcMidnight } from './dateOnly'

/** Dates of a running grace, shared by the server rule and the dialog. Pure. */

/** BD3: grace days are bounded by the shortest month, so a grace never reaches the next bill date. */
export const MAX_GRACE_DAYS = 27

export function isoPlusDays(iso: string, days: number): string {
  return toIsoDate(addDays(toUtcMidnight(iso), days))
}

/**
 * The last day of a grace of `graceDays` that starts on `startIso`. The start
 * day is the first grace day (Walix iteration 6, item 3): 7 days from 24 Dec
 * end on 30 Dec. With 0 days the start day itself is still served, because
 * the account lapses at the next day's funding check; so 0 and 1 end alike.
 */
export function graceEndDate(startIso: string, graceDays: number): string {
  return isoPlusDays(startIso, Math.max(1, graceDays) - 1)
}

/** The last days a grace that started on `unfundedFrom` may have. */
export function graceEndBounds(unfundedFrom: string): { from: string; to: string } {
  return { from: unfundedFrom, to: isoPlusDays(unfundedFrom, MAX_GRACE_DAYS) }
}

/**
 * The day "passed" is judged against: today, or the latest funding decision
 * when that is later (a bill run on a future processing date, rule 17).
 */
export function graceReferenceDay(lastDecisionDate: string | null | undefined, today: string): string {
  return lastDecisionDate && lastDecisionDate > today ? lastDecisionDate : today
}
