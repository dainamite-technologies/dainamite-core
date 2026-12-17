import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingAccountNoChargeWindow } from '../data/entities'
import { toIsoDate } from './dateOnly'
import type { AccountWindowState } from './servicePeriods'

/**
 * Account windows of a reactivated funded prepaid account (spec 2026-12-10,
 * UC-B4, rule 20, BD6): the unfunded window `[unfundedFrom, reactivation
 * date - 1]`, one row per unfunded episode.
 *
 *   - `unfunded_waived` (`unfundedDaysPolicy = 'waive'`): the engine adds the
 *     days to the no-charge set of every recurring item of the account.
 *   - `unfunded_charged` (`charge`): the days are billed at the next close,
 *     on their own labeled line ("Unfunded days, charged").
 *
 * Both act on days not billed yet only (A3). Read by the prepaid close and
 * the requirement forecast in `reserve` mode only, so `off` mode reads and
 * bills exactly as before.
 */

export type AccountWindowReason = BillingAccountNoChargeWindow['reason']

export type AccountWindowView = { from: string; to: string; reason: AccountWindowReason }

/** Source ref of the window of the unfunded episode that started on `unfundedFrom`. */
export function accountWindowRef(unfundedFrom: string): string {
  return `unfunded:${unfundedFrom}`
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
