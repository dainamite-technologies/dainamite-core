import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { BillingAccount } from '../data/entities'
import { toIsoDate } from './dateOnly'
import { FUNDING_EVENTS, findFunding, lapse, restore, type FundingDecision } from './fundingState'
import { graceEndBounds, graceReferenceDay, isoPlusDays } from './graceDates'
import { toUnits } from './money'
import { todayIsoUtc } from './processingDate'
import { refreshReservation } from './reservation'

/**
 * Moves the end of the grace an account is in now (Walix iteration 5, item 3).
 *
 * The renewal grace days of an account are read once, when a close leaves it
 * unfunded, so editing them never changes a grace that already runs. An
 * operator who means the running one moves its last day here.
 */

export const MODIFY_GRACE_ERROR = {
  /** The account has no running grace (paid, lapsed or never unfunded in the meantime). */
  notInGrace: 'billing.funding.not_in_grace',
  /** The grace end changed since the caller read it. */
  changed: 'billing.funding.grace_changed',
  /** Outside `[unfundedFrom, unfundedFrom + 27]` (BD3). */
  outOfRange: 'billing.funding.grace_out_of_range',
  /** The new last day has passed: the account lapses at once. Needs `confirmLapse`. */
  ended: 'billing.funding.grace_end_passed',
} as const

/**
 * Sets the last day of the running grace. The caller holds the account lock.
 *
 *   - a day that has not passed: only `graceUntil` changes. It is not a
 *     funding decision, so `lastDecisionDate` stays and payments dated before
 *     today are still accepted;
 *   - a day that has passed: refused (409 `grace_end_passed`) until the caller
 *     confirms, then the account lapses from the day after it, exactly as the
 *     funding check would do, unless the wallet covers the period by now.
 */
export async function modifyCurrentGrace(
  em: EntityManager,
  account: BillingAccount,
  input: { graceUntil: string; expectedGraceUntil?: string; confirmLapse?: boolean; userId?: string | null; today?: string },
): Promise<FundingDecision> {
  const row = await findFunding(em, {
    tenantId: account.tenantId,
    organizationId: account.organizationId,
    billAccountId: account.id,
  })
  if (!row || row.state !== 'grace' || !row.graceUntil || !row.unfundedFrom) {
    throw new CrudHttpError(409, { error: 'The account is not in grace', code: MODIFY_GRACE_ERROR.notInGrace })
  }
  const current = toIsoDate(row.graceUntil)
  if (input.expectedGraceUntil && input.expectedGraceUntil !== current) {
    throw new CrudHttpError(409, {
      error: `The grace now ends on ${current}`,
      code: MODIFY_GRACE_ERROR.changed,
      params: { graceUntil: current },
    })
  }
  if (input.graceUntil === current) return { row, events: [], outcome: 'unchanged' }

  const unfundedFrom = toIsoDate(row.unfundedFrom)
  const bounds = graceEndBounds(unfundedFrom)
  if (input.graceUntil < bounds.from || input.graceUntil > bounds.to) {
    throw new CrudHttpError(422, {
      error: `The grace must end between ${bounds.from} and ${bounds.to}`,
      code: MODIFY_GRACE_ERROR.outOfRange,
      params: bounds,
    })
  }
  const asOf = graceReferenceDay(row.lastDecisionDate ? toIsoDate(row.lastDecisionDate) : null, input.today ?? todayIsoUtc())
  const ended = input.graceUntil < asOf
  if (ended && !input.confirmLapse) {
    throw new CrudHttpError(409, {
      error: `The grace would have ended on ${input.graceUntil}: the account will be suspended`,
      code: MODIFY_GRACE_ERROR.ended,
      params: { graceUntil: input.graceUntil, lapsedOn: isoPlusDays(input.graceUntil, 1) },
    })
  }

  row.graceUntil = input.graceUntil
  row.updatedAt = new Date()
  const events: FundingDecision['events'] = [
    {
      id: FUNDING_EVENTS.graceChanged,
      payload: {
        tenantId: account.tenantId,
        organizationId: account.organizationId,
        accountId: account.id,
        previousGraceUntil: current,
        graceUntil: input.graceUntil,
        unfundedFrom,
        userId: input.userId ?? null,
      },
    },
  ]
  let outcome: FundingDecision['outcome'] = 'grace_changed'
  if (ended) {
    const view = await refreshReservation(em, account)
    if (toUnits(view.shortfall) === 0) {
      restore(account, row, asOf, 'operator', events)
      outcome = 'restored'
    } else {
      lapse(account, row, view.shortfall, 'operator', events)
      outcome = 'lapsed'
    }
  }
  await em.flush()
  return { row, events, outcome }
}
