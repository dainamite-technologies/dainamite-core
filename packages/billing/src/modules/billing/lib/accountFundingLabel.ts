import { toUtcMidnight } from './dateOnly'

/**
 * Funding label of the account header (spec 2026-12-15 iteration 3, B3): an
 * account reads "Active" while its wallet is in grace or lapsed, so the header
 * says so next to the status. Other funding states need no label.
 *
 * `fundedPrepaid` is whether the organization runs funded prepaid now: the
 * stored state outlives a switch back to `off`, where it means nothing.
 */

export type AccountFundingLabel = {
  kind: 'grace' | 'lapsed'
  /** grace: the last day of service; lapsed: the first day without funding (the day after). */
  date: string | null
}

export function accountFundingLabel(
  row: { funding_state?: string | null; grace_until?: string | null },
  fundedPrepaid: boolean,
): AccountFundingLabel | null {
  if (!fundedPrepaid) return null
  const graceUntil = row.grace_until ? row.grace_until.slice(0, 10) : null
  if (row.funding_state === 'grace') return { kind: 'grace', date: graceUntil }
  if (row.funding_state === 'lapsed') return { kind: 'lapsed', date: graceUntil ? dayAfter(graceUntil) : null }
  return null
}

function dayAfter(iso: string): string {
  const date = toUtcMidnight(iso)
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}
