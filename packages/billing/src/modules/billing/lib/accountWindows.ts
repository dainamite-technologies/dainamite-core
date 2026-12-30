import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingAccountNoChargeWindow } from '../data/entities'
import { toIsoDate } from './dateOnly'
import { isoPlusDays } from './graceDates'
import type { AccountWindowState } from './servicePeriods'

/**
 * Account windows of a reactivated funded prepaid account (spec 2026-12-10,
 * UC-B4, rule 20, BD6): the unfunded window `[unfundedFrom, reactivation
 * date - 1]`.
 *
 *   - `unfunded_waived`: the engine adds the days to the no-charge set of
 *     every recurring item of the account.
 *   - `unfunded_charged`: the days are billed at the next close, on their own
 *     labeled line ("Unfunded days, charged").
 *
 * `unfundedDaysPolicy = 'charge'` charges the whole window. `'waive'` charges
 * its grace days, because the service was on, and waives only the days after
 * the grace, when the account was lapsed (Walix iteration 6, item 2). So an
 * unfunded episode has one or two rows (`splitUnfundedWindow`).
 *
 * Both act on days not billed yet only (A3). Read by the prepaid close and
 * the requirement forecast in `reserve` mode only, so `off` mode reads and
 * bills exactly as before.
 */

export type AccountWindowReason = BillingAccountNoChargeWindow['reason']

export type AccountWindowView = { from: string; to: string; reason: AccountWindowReason }

/** Source ref of the window that starts on `fromDate` (the episode's `unfundedFrom`, or its first lapsed day). */
export function accountWindowRef(fromDate: string): string {
  return `unfunded:${fromDate}`
}

/**
 * The windows a reactivation writes for the unfunded days `window`:
 * everything charged with `charge`; with `waive` the days through
 * `graceUntil` charged and the rest waived. Pure.
 */
export function splitUnfundedWindow(
  window: { from: string; to: string } | null,
  graceUntil: string | null,
  policy: 'charge' | 'waive',
): AccountWindowView[] {
  if (!window) return []
  if (policy === 'charge') return [{ ...window, reason: 'unfunded_charged' }]
  if (!graceUntil || graceUntil < window.from) return [{ ...window, reason: 'unfunded_waived' }]
  if (graceUntil >= window.to) return [{ ...window, reason: 'unfunded_charged' }]
  return [
    { from: window.from, to: graceUntil, reason: 'unfunded_charged' },
    { from: isoPlusDays(graceUntil, 1), to: window.to, reason: 'unfunded_waived' },
  ]
}

export function toWindowState(row: Pick<BillingAccountNoChargeWindow, 'fromDate' | 'toDate' | 'reason'>): AccountWindowState {
  return { fromDate: toIsoDate(row.fromDate), toDate: toIsoDate(row.toDate), charge: row.reason === 'unfunded_charged' }
}

export async function loadAccountWindowRows(
  em: EntityManager,
  account: { id: string; tenantId: string; organizationId: string },
): Promise<BillingAccountNoChargeWindow[]> {
  return (await em.find(
    BillingAccountNoChargeWindow,
    { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id } as never,
    { orderBy: { fromDate: 'asc' } } as never,
  )) as BillingAccountNoChargeWindow[]
}

/** The account's windows as the engine reads them (`RecurringItemState.accountWindows`). */
export async function loadAccountWindows(
  em: EntityManager,
  account: { id: string; tenantId: string; organizationId: string },
): Promise<AccountWindowState[]> {
  return (await loadAccountWindowRows(em, account)).map(toWindowState)
}

export function windowView(row: Pick<BillingAccountNoChargeWindow, 'fromDate' | 'toDate' | 'reason'>): AccountWindowView {
  return { from: toIsoDate(row.fromDate), to: toIsoDate(row.toDate), reason: row.reason }
}
