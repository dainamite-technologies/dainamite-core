import { addDays } from './billPeriod'
import { toIsoDate, toUtcMidnight } from './dateOnly'

/** Dates of a running grace, shared by the server rule and the dialog. Pure. */

/** BD3: grace days are bounded by the shortest month, so a grace never reaches the next bill date. */
export const MAX_GRACE_DAYS = 27

export function isoPlusDays(iso: string, days: number): string {
  return toIsoDate(addDays(toUtcMidnight(iso), days))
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
