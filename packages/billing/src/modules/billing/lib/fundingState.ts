import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  BillingAccount,
  BillingAccountFunding,
  BillingAccountNoChargeWindow,
  BillingItem,
  type BillingSettings,
} from '../data/entities'
import { emitBillingEvent, type BillingEventId } from '../events'
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache, type CacheContainer } from './crudListCache'
import { lockAccountInTransaction } from './accountLock'
import { accountCycleSpec } from './accountCycle'
import { getPostpaidOutstanding } from './accountStatus'
import {
  accountWindowRef,
  loadAccountWindowRows,
  splitUnfundedWindow,
  toWindowState,
  windowView,
  type AccountWindowView,
} from './accountWindows'
import type { DomainEvent } from './balanceEvents'
import { cycleDayOf } from './billCycle'
import { isCycleDue, shiftCycles } from './billPeriod'
import { getBillingSettings } from './billingSettings'
import { toIsoDate, toUtcMidnight } from './dateOnly'
import { MAX_GRACE_DAYS, graceEndDate, isoPlusDays } from './graceDates'
import { fromUnits, toUnits } from './money'
import { forecastPrepaidRequirement } from './prepaidPeriodClose'
import { assertProcessingDateAllowed, todayIsoUtc } from './processingDate'
import { fundingModeOf, readFunding, refreshReservation, type FundingView } from './reservation'
import { findOpenReservation, lockBalanceRow, readBalance, reservationFigures } from './reservationStore'

/**
 * Funding state of a funded prepaid account (spec 2026-12-10, UC-B3, section
 * 3.3), `prepaidFundingMode = 'reserve'`.
 *
 * The state is a read model per account (`BillingAccountFunding`, A6):
 *   - `not_started`: no billable item yet;
 *   - `funded`: the open period's shortfall is 0;
 *   - `grace`: unfunded, service on through `graceUntil`;
 *   - `lapsed`: unfunded after `graceUntil` (the consumer suspends).
 *
 * Decisions, each under the account lock of its caller, each emitting at most
 * one event per transition (`last_transition_key`), always AFTER the commit
 * (the caller emits the returned events):
 *   - `decideActivation` (rule 13, BD4): the first billable item of an account
 *     that was never closed; installation grace from the activation date.
 *   - `graceOnShortIncrease` (Walix iteration 4): a reservation increase
 *     accepted short on a funded account (a service added without the money)
 *     starts installation grace from the change's day;
 *     `endGraceOfReleasedIncrease` ends it when that increase is released.
 *   - `decideRenewalAtClose` (rule 12, A4): after a close settled its period,
 *     reserve the next one; a shortfall starts renewal grace
 *     (its first day is the bill date, `graceEndDate`). A lapsed account (or one
 *     whose grace already ended) gets no renewal reservation.
 *   - `fundingBeforePayment` / `fundingAfterPayment` (rules 14, 16, 17): a
 *     wallet payment in grace that clears the shortfall restores the
 *     account; one dated after `graceUntil` applies the due lapse first.
 *   - `runFundingCheck` (rule 15, BD9): lapses every account past its grace
 *     and still unfunded, restores the ones money reached by another credit
 *     path, and decides pending activations.
 *
 *   - `fundingAfterPayment` on a `lapsed` account (rules 18 to 21, UC-B4):
 *     a payment that leaves enough available funds for one full period
 *     (plus the unfunded days that are charged) reactivates it with a
 *     re-anchored cycle (`reactivateOnPayment`).
 *
 * Every credit the spec counts as a payment runs the same hooks under the
 * account lock: the wallet payment, the gateway top-up capture and
 * convert-to-top-up (`lib/topupCapture.ts`).
 *
 * Billing only reports: it never suspends or resumes a line (D6).
 */

export type FundingStateName = BillingAccountFunding['state']
/** `operator`: a person ended the running grace (`lib/modifyGrace.ts`). */
export type FundingTrigger = 'close' | 'activation' | 'payment' | 'funding_check' | 'operator'

export const FUNDING_EVENTS = {
  graceStarted: 'billing.account.funding_grace_started',
  graceChanged: 'billing.account.funding_grace_changed',
  restored: 'billing.account.funding_restored',
  lapsed: 'billing.account.funding_lapsed',
  reactivated: 'billing.account.funding_reactivated',
} as const

export const FUNDING_ERROR = {
  /** Rule 17: a payment or a funding check dated before the account's latest funding decision. */
  beforeLastDecision: 'billing.funding.date_before_decision',
} as const

export { MAX_GRACE_DAYS }

type GraceSettings = Pick<BillingSettings, 'defaultRenewalGraceDays' | 'defaultInstallationGraceDays'>

type AccountRef = Pick<BillingAccount, 'id' | 'tenantId' | 'organizationId'>

export type FundingOutcome =
  | 'unchanged'
  | 'not_started'
  | 'funded'
  | 'grace_started'
  | 'grace_changed'
  | 'restored'
  | 'lapsed'
  | 'reactivated'

export type FundingDecision = {
  row: BillingAccountFunding | null
  events: DomainEvent[]
  outcome: FundingOutcome
  /** Rule 18: a lapsed account the payment did not reactivate; what is still needed. */
  reactivation?: ReactivationQuote
}

type PolicySettings = Pick<BillingSettings, 'unfundedDaysPolicy'>

/** Grace days in force: the account's own value, else the organization default, bounded to 0-27. */
export function resolveGraceDays(accountValue: number | null | undefined, orgDefault: number | null | undefined): number {
  const value = accountValue ?? orgDefault ?? 0
  if (!Number.isFinite(value)) return 0
  return Math.min(MAX_GRACE_DAYS, Math.max(0, Math.trunc(value)))
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  return value ? toIsoDate(value) : null
}

/** The funding row of an account, re-read from the database. */
export async function findFunding(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string; billAccountId: string },
): Promise<BillingAccountFunding | null> {
  return em.findOne(
    BillingAccountFunding,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, billAccountId: scope.billAccountId } as never,
    { refresh: true } as never,
  )
}

function newFundingRow(em: EntityManager, account: AccountRef): BillingAccountFunding {
  const now = new Date()
  const row = em.create(BillingAccountFunding, {
    tenantId: account.tenantId,
    organizationId: account.organizationId,
    billAccountId: account.id,
    state: 'not_started',
    createdAt: now,
    updatedAt: now,
  } as never)
  em.persist(row)
  return row
}

type Transition = {
  state: FundingStateName
  graceUntil: string | null
  unfundedFrom: string | null
  decisionDate: string
  trigger: FundingTrigger
}

function applyTransition(row: BillingAccountFunding, next: Transition): void {
  row.state = next.state
  row.graceUntil = next.graceUntil
  row.unfundedFrom = next.unfundedFrom
  row.lastDecisionDate = next.decisionDate
  row.lastTrigger = next.trigger
  row.updatedAt = new Date()
}

/** One event per transition: a key already recorded on the row is never emitted again. */
function pushOnce(row: BillingAccountFunding, key: string, event: DomainEvent, events: DomainEvent[]): void {
  if (row.lastTransitionKey === key) return
  row.lastTransitionKey = key
  events.push(event)
}

function eventBase(account: AccountRef) {
  return { tenantId: account.tenantId, organizationId: account.organizationId, accountId: account.id }
}

/**
 * Activation date (BD4): the start date of the account's first billable
 * (recurring or one-time) item. Null when it has none.
 */
export async function activationDateOf(em: EntityManager, account: AccountRef): Promise<string | null> {
  const items = (await em.find(BillingItem, {
    tenantId: account.tenantId,
    organizationId: account.organizationId,
    billAccountId: account.id,
    type: { $in: ['recurring', 'one_time'] },
    deletedAt: null,
  } as never)) as BillingItem[]
  let earliest: string | null = null
  for (const item of items) {
    if (item.type !== 'recurring' && item.type !== 'one_time') continue
    if (item.deletedAt || !item.billStartDate) continue
    const start = toIsoDate(item.billStartDate)
    if (!earliest || start < earliest) earliest = start
  }
  return earliest
}

function startGrace(
  account: AccountRef,
  row: BillingAccountFunding,
  input: {
    trigger: 'close' | 'activation'
    triggerDate: string
    graceUntil: string
    figures: { requirement: string; reserved: string; shortfall: string }
    /** The decision day when it is not the trigger day (a change effective later is decided today). */
    decisionDate?: string
  },
  events: DomainEvent[],
): void {
  applyTransition(row, {
    state: 'grace',
    graceUntil: input.graceUntil,
    unfundedFrom: input.triggerDate,
    decisionDate: input.decisionDate ?? input.triggerDate,
    trigger: input.trigger,
  })
  pushOnce(
    row,
    `grace:${input.trigger}:${input.triggerDate}`,
    {
      id: FUNDING_EVENTS.graceStarted,
      payload: {
        ...eventBase(account),
        trigger: input.trigger,
        triggerDate: input.triggerDate,
        graceUntil: input.graceUntil,
        requirement: input.figures.requirement,
        reserved: input.figures.reserved,
        shortfall: input.figures.shortfall,
      },
    },
    events,
  )
}

export function restore(account: AccountRef, row: BillingAccountFunding, restoredOn: string, trigger: FundingTrigger, events: DomainEvent[]): void {
  applyTransition(row, { state: 'funded', graceUntil: null, unfundedFrom: null, decisionDate: restoredOn, trigger })
  pushOnce(
    row,
    `restored:${trigger}:${restoredOn}`,
    { id: FUNDING_EVENTS.restored, payload: { ...eventBase(account), restoredOn } },
    events,
  )
}

/**
 * Rule 15 / 16: the account is lapsed from the day after `graceUntil`. Keeps
 * `graceUntil` and `unfundedFrom` (Phase 6 needs the unfunded window).
 */
export function lapse(account: AccountRef, row: BillingAccountFunding, shortfall: string, trigger: FundingTrigger, events: DomainEvent[]): void {
  const graceUntil = isoOrNull(row.graceUntil) ?? isoOrNull(row.unfundedFrom) ?? toIsoDate(new Date())
  const lapsedOn = isoPlusDays(graceUntil, 1)
  const unfundedFrom = isoOrNull(row.unfundedFrom) ?? graceUntil
  applyTransition(row, { state: 'lapsed', graceUntil, unfundedFrom, decisionDate: lapsedOn, trigger })
  pushOnce(
    row,
    `lapsed:${trigger}:${lapsedOn}`,
    { id: FUNDING_EVENTS.lapsed, payload: { ...eventBase(account), lapsedOn, unfundedFrom, shortfall } },
    events,
  )
}

/** Shortfall of the open reservation (0 without one). The caller holds the account lock. */
async function currentShortfall(em: EntityManager, account: AccountRef): Promise<string> {
  const scope = { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id }
  const balance = await lockBalanceRow(em, scope)
  const open = await findOpenReservation(em, scope)
  return reservationFigures(open, balance).shortfall
}

/**
 * Rule 13 (BD4): the first decision of an account that was never closed.
 * When its first billable item has started (activation date <= `asOfIso`)
 * the reservation of its open period is opened: covered, the account is
 * `funded`; otherwise it enters installation grace from the activation date
 * (`trigger: 'activation'`). An account already billed before the
 * organization switched to `reserve` is decided at its next close instead
 * (rule 12), so switching modes never lapses old accounts at once.
 * The caller holds the account lock.
 */
export async function decideActivation(
  em: EntityManager,
  account: BillingAccount,
  settings: GraceSettings,
  row: BillingAccountFunding | null,
  asOfIso: string,
): Promise<FundingDecision> {
  if (row && row.state !== 'not_started') return { row, events: [], outcome: 'unchanged' }
  if (account.lastBillDate) return { row, events: [], outcome: 'unchanged' }
  const activatedOn = await activationDateOf(em, account)
  if (!activatedOn || activatedOn > asOfIso) return { row, events: [], outcome: 'not_started' }
  const funding = row ?? newFundingRow(em, account)
  const view = await refreshReservation(em, account)
  const events: DomainEvent[] = []
  if (toUnits(view.shortfall) === 0) {
    applyTransition(funding, { state: 'funded', graceUntil: null, unfundedFrom: null, decisionDate: activatedOn, trigger: 'activation' })
    await em.flush()
    return { row: funding, events, outcome: 'funded' }
  }
  const graceDays = resolveGraceDays(account.installationGraceDays, settings.defaultInstallationGraceDays)
  startGrace(
    account,
    funding,
    { trigger: 'activation', triggerDate: activatedOn, graceUntil: graceEndDate(activatedOn, graceDays), figures: view },
    events,
  )
  await em.flush()
  return { row: funding, events, outcome: 'grace_started' }
}

/**
 * Walix iteration 4: an increase accepted short (`reservation/increase` with
 * `onShortfall: 'grace'`: a service added to, or upgraded on, a funded
 * account without the money for it) starts installation grace from the day
 * the change takes effect, as a first activation does (rule 13):
 * `graceFrom` is the first grace day (`graceEndDate`). Only a `funded`
 * account changes; an account already in grace keeps its running grace.
 * The trigger day is never before the latest decision (rule 17). A change
 * effective later is decided `asOf` (today), so a payment made before it
 * takes effect is not refused by rule 17. The grace key is recorded on the
 * increase, so releasing it can end this grace. The caller holds the account
 * lock and accepted the increase.
 */
export async function graceOnShortIncrease(
  em: EntityManager,
  account: BillingAccount,
  settings: GraceSettings,
  input: { idempotencyKey: string; graceFrom: string; asOf?: string },
): Promise<FundingDecision> {
  const scope = { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id }
  const stored = await findFunding(em, scope)
  // An account closed before the organization switched to `reserve` has no decision
  // yet (its next close takes it, rule 12) but is in service: it counts as funded.
  // One never closed and undecided is left to `decideActivation` (rule 13).
  const funded = stored ? stored.state === 'funded' : !!account.lastBillDate
  if (!funded) return { row: stored, events: [], outcome: 'unchanged' }
  const balance = await lockBalanceRow(em, scope)
  const open = await findOpenReservation(em, scope)
  if (!open) return { row: stored, events: [], outcome: 'unchanged' }
  const figures = reservationFigures(open, balance)
  if (toUnits(figures.shortfall) === 0) return { row: stored, events: [], outcome: 'unchanged' }
  const row = stored ?? newFundingRow(em, account)
  const last = isoOrNull(row.lastDecisionDate)
  const triggerDate = last && last > input.graceFrom ? last : input.graceFrom
  const asOf = input.asOf ?? todayIsoUtc()
  const decidedOn = last && last > asOf ? last : asOf
  const decisionDate = decidedOn < triggerDate ? decidedOn : triggerDate
  const graceDays = resolveGraceDays(account.installationGraceDays, settings.defaultInstallationGraceDays)
  const events: DomainEvent[] = []
  startGrace(
    account,
    row,
    { trigger: 'activation', triggerDate, graceUntil: graceEndDate(triggerDate, graceDays), figures, decisionDate },
    events,
  )
  const graceKey = row.lastTransitionKey ?? null
  open.increases = (Array.isArray(open.increases) ? open.increases : []).map((entry) =>
    entry.key === input.idempotencyKey ? { ...entry, graceKey } : entry,
  )
  open.updatedAt = new Date()
  await em.flush()
  return { row, events, outcome: 'grace_started' }
}

/**
 * Walix iteration 4: releasing an increase that started installation grace
 * (`graceOnShortIncrease`; the caller's own change failed) ends that grace
 * again, on the day that grace was decided, when it is still the account's latest decision
 * and the wallet now covers the period. Any later decision (a payment, a
 * lapse) stays. The caller holds the account lock and released the increase.
 */
export async function endGraceOfReleasedIncrease(
  em: EntityManager,
  account: BillingAccount,
  idempotencyKey: string,
): Promise<FundingDecision> {
  const scope = { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id }
  const row = await findFunding(em, scope)
  if (!row || row.state !== 'grace') return { row, events: [], outcome: 'unchanged' }
  const balance = await lockBalanceRow(em, scope)
  const open = await findOpenReservation(em, scope)
  const entry = open && Array.isArray(open.increases) ? open.increases.find((candidate) => candidate.key === idempotencyKey) : undefined
  if (!open || !entry?.graceKey || row.lastTransitionKey !== entry.graceKey) return { row, events: [], outcome: 'unchanged' }
  if (toUnits(reservationFigures(open, balance).shortfall) !== 0) return { row, events: [], outcome: 'unchanged' }
  const events: DomainEvent[] = []
  // Restored on the grace's own decision day, never on a later `graceFrom`
  // (`unfundedFrom`): a future decision day would refuse payments dated
  // before it (rule 17) and make the funding check skip the account.
  restore(account, row, isoOrNull(row.lastDecisionDate) ?? todayIsoUtc(), 'activation', events)
  await em.flush()
  return { row, events, outcome: 'restored' }
}

/**
 * Rule 12 (renewal decision at close), called after a close settled its
 * period and advanced the account to the next bill date (real close,
 * `reserve` mode, inside the Bill Run chunk under the account lock):
 *   - `lapsed`: nothing (A4: no renewal reservation, the account stays lapsed;
 *     Phase 6 reactivates it on a payment);
 *   - `grace` whose `graceUntil` is before this bill date: nothing (the due
 *     lapse is the funding check's, rule 15; no reservation for a period the
 *     account will not get);
 *   - otherwise the next period is reserved. In `grace`, a covered period
 *     restores the account and a short one keeps the running grace; from
 *     `funded` (or no decision yet), a short one starts renewal grace with
 *     the bill date as its first day (`graceEndDate`, `trigger: 'close'`).
 * An account without a billable item stays `not_started`.
 */
export async function decideRenewalAtClose(
  em: EntityManager,
  account: BillingAccount,
  settings: GraceSettings,
  row: BillingAccountFunding | null,
  billDate: Date | string,
): Promise<FundingDecision> {
  const billDateIso = toIsoDate(billDate)
  if (row?.state === 'lapsed') return { row, events: [], outcome: 'unchanged' }
  const graceUntil = isoOrNull(row?.graceUntil)
  if (row?.state === 'grace' && graceUntil && billDateIso > graceUntil) return { row, events: [], outcome: 'unchanged' }
  if (!(await activationDateOf(em, account))) return { row, events: [], outcome: 'not_started' }

  const funding = row ?? newFundingRow(em, account)
  const view = await refreshReservation(em, account)
  const covered = toUnits(view.shortfall) === 0
  const events: DomainEvent[] = []
  let outcome: FundingOutcome = 'unchanged'
  if (funding.state === 'grace') {
    if (covered) {
      restore(account, funding, billDateIso, 'close', events)
      outcome = 'restored'
    }
  } else if (covered) {
    applyTransition(funding, { state: 'funded', graceUntil: null, unfundedFrom: null, decisionDate: billDateIso, trigger: 'close' })
    outcome = 'funded'
  } else {
    const graceDays = resolveGraceDays(account.renewalGraceDays, settings.defaultRenewalGraceDays)
    startGrace(
      account,
      funding,
      { trigger: 'close', triggerDate: billDateIso, graceUntil: graceEndDate(billDateIso, graceDays), figures: view },
      events,
    )
    outcome = 'grace_started'
  }
  await em.flush()
  return { row: funding, events, outcome }
}

/** Rule 17 lower bound: a processing date before the latest funding decision is refused. */
export function assertAfterLastDecision(row: Pick<BillingAccountFunding, 'lastDecisionDate'> | null, date: string): void {
  const last = isoOrNull(row?.lastDecisionDate)
  if (!last || date >= last) return
  throw new CrudHttpError(422, {
    error: `The date ${date} is before the account's latest funding decision (${last})`,
    code: FUNDING_ERROR.beforeLastDecision,
    params: { date, lastDecisionDate: last },
  })
}

/**
 * Wallet payment, before anything is written (under the account lock):
 * rule 17 (`receivedAt` not before the latest decision), then rule 16 (a
 * payment dated after `graceUntil` on an account still in grace applies the
 * due lapse first, with the shortfall as it was before the payment).
 */
export async function fundingBeforePayment(
  em: EntityManager,
  account: BillingAccount,
  receivedAtIso: string,
  /**
   * `strict` (default, the wallet payment): a date before the latest
   * decision is refused (422). Not strict (gateway capture, convert-to-top-up,
   * whose money already arrived): the caller dates the credit with
   * `creditDecisionDate`, which never precedes it.
   */
  options: { strict?: boolean } = {},
): Promise<FundingDecision> {
  const row = await findFunding(em, { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id })
  if (options.strict !== false) assertAfterLastDecision(row, receivedAtIso)
  const graceUntil = isoOrNull(row?.graceUntil)
  if (!row || row.state !== 'grace' || !graceUntil || receivedAtIso <= graceUntil) {
    return { row, events: [], outcome: 'unchanged' }
  }
  const events: DomainEvent[] = []
  lapse(account, row, await currentShortfall(em, account), 'payment', events)
  await em.flush()
  return { row, events, outcome: 'lapsed' }
}

/**
 * After the credit of a payment (same transaction, under the lock):
 *   - rule 14: an account in grace whose shortfall the payment cleared is
 *     `funded` again; the bill date stays;
 *   - rules 18 to 21: a `lapsed` account is reactivated when the available
 *     funds cover a full period (plus the unfunded days that are charged),
 *     otherwise it stays lapsed and the decision carries the amount needed.
 */
export async function fundingAfterPayment(
  em: EntityManager,
  account: BillingAccount,
  row: BillingAccountFunding | null,
  receivedAtIso: string,
  /** The organization's `unfundedDaysPolicy` when the caller already read the settings; read here otherwise. */
  settings?: PolicySettings,
): Promise<FundingDecision> {
  if (!row) return { row, events: [], outcome: 'unchanged' }
  if (row.state === 'lapsed') {
    const policySettings = settings ?? (await getBillingSettings(em, { tenantId: account.tenantId, organizationId: account.organizationId }))
    return reactivateOnPayment(em, account, row, receivedAtIso, policyOf(policySettings))
  }
  if (row.state !== 'grace') return { row, events: [], outcome: 'unchanged' }
  const view = await refreshReservation(em, account)
  if (toUnits(view.shortfall) !== 0) return { row, events: [], outcome: 'unchanged' }
  const events: DomainEvent[] = []
  restore(account, row, receivedAtIso, 'payment', events)
  await em.flush()
  return { row, events, outcome: 'restored' }
}

// ─── Reactivation (rules 18 to 21, UC-B4) ───────────────────────

export type UnfundedDaysPolicy = 'charge' | 'waive'

export function policyOf(settings: PolicySettings | null | undefined): UnfundedDaysPolicy {
  return settings?.unfundedDaysPolicy === 'waive' ? 'waive' : 'charge'
}

export type ReactivationQuote = {
  /** The day the new period starts: the payment day (never inside a period already closed). */
  reactivationDate: string
  policy: UnfundedDaysPolicy
  /** Rule 19: the payment day, in the shape `bill_cycle_day` stores (null on a daily cycle). */
  billCycleDay: string | null
  /** Rule 19: payment date + 1 cycle (days 29 to 31 clamp to short months). */
  nextBillDate: string
  /** The new period `[reactivationDate, nextBillDate - 1]`. */
  periodStart: string
  periodEnd: string
  unfundedFrom: string | null
  /** Rule 20: `[unfundedFrom, reactivationDate - 1]`; null when empty. */
  window: { from: string; to: string } | null
  /** `window` split into the days charged and the days waived under `policy` (`splitUnfundedWindow`); oldest first. */
  windows: AccountWindowView[]
  /** What the next close would debit after the re-anchor: one full period, plus the charged days of `windows`. */
  requirement: string
  /** BD5: balance after the payment minus the open invoice amounts. */
  funds: string
  /** max(0, requirement - funds): what must still be paid in to reactivate. */
  amountNeeded: string
}

/**
 * Rule 19 (A5): the re-anchored cycle for a reactivation on `dateIso`. The
 * new period starts on the payment day, unless that day is inside a period
 * a close already billed (a payment dated before a later close of the
 * lapsed account): then it starts the day after that period.
 */
function reanchorOn(account: BillingAccount, dateIso: string) {
  const lastBilled = isoOrNull(account.lastBillDate)
  const start = lastBilled && dateIso <= lastBilled ? isoPlusDays(lastBilled, 1) : dateIso
  const cycle = accountCycleSpec(account)
  const billCycleDay = cycleDayOf(toUtcMidnight(start), cycle.cycle)
  const nextBillDate = toIsoDate(shiftCycles(toUtcMidnight(start), { ...cycle, day: billCycleDay }, 1))
  return { start, billCycleDay, nextBillDate, lastBillDate: isoPlusDays(start, -1) }
}

/**
 * Rule 18 / BD5: what a reactivation on `dateIso` needs and what the account
 * has, without writing anything. `locked`: the caller holds the account lock
 * (the balance row is read `FOR UPDATE`); a read path passes false.
 */
export async function quoteReactivation(
  em: EntityManager,
  account: BillingAccount,
  row: Pick<BillingAccountFunding, 'unfundedFrom' | 'graceUntil'>,
  dateIso: string,
  policy: UnfundedDaysPolicy,
  options: { locked: boolean },
): Promise<ReactivationQuote> {
  const anchor = reanchorOn(account, dateIso)
  const unfundedFrom = isoOrNull(row.unfundedFrom)
  const window = unfundedFrom && unfundedFrom <= anchor.lastBillDate ? { from: unfundedFrom, to: anchor.lastBillDate } : null
  const windows = splitUnfundedWindow(window, isoOrNull(row.graceUntil), policy)
  const stored = await loadAccountWindowRows(em, account)
  const accountWindows = stored.map(toWindowState)
  for (const added of windows) {
    if (stored.some((w) => w.sourceRef === accountWindowRef(added.from))) continue
    accountWindows.push(toWindowState({ fromDate: added.from, toDate: added.to, reason: added.reason }))
  }
  const reanchored = {
    ...account,
    billCycleDay: anchor.billCycleDay,
    nextBillDate: toUtcMidnight(anchor.nextBillDate),
    lastBillDate: toUtcMidnight(anchor.lastBillDate),
  } as BillingAccount
  const forecast = await forecastPrepaidRequirement(em, reanchored, {
    accountWindows,
    resumeStatusesOn: anchor.start,
  })
  const scope = { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id }
  const balance = options.locked ? await lockBalanceRow(em, scope) : await readBalance(em, scope)
  const funds = toUnits(balance) - toUnits(await getPostpaidOutstanding(em, account))
  const requirement = toUnits(forecast.requirement)
  return {
    reactivationDate: anchor.start,
    policy,
    billCycleDay: anchor.billCycleDay,
    nextBillDate: anchor.nextBillDate,
    periodStart: anchor.start,
    periodEnd: isoPlusDays(anchor.nextBillDate, -1),
    unfundedFrom,
    window,
    windows,
    requirement: fromUnits(requirement),
    funds: fromUnits(funds),
    amountNeeded: fromUnits(Math.max(0, requirement - funds)),
  }
}

/**
 * Rules 18 to 21 (UC-B4), after the credit of a payment on a `lapsed`
 * account, under the account lock:
 *   - not covered (rule 18): the account stays lapsed; the decision carries
 *     the quote (`amountNeeded`);
 *   - covered: the unfunded window is written (rule 20: charged with
 *     `charge`; with `waive` its grace days are charged and the lapsed days
 *     waived, `splitUnfundedWindow`), the cycle is
 *     re-anchored on the payment day (rule 19, A5: `lastBillDate = payment
 *     date - 1`, so the next close bills exactly one period and no
 *     alignment stub), the new period is reserved, the account is `funded`
 *     and `funding_reactivated` is returned (rule 21), once per payment day.
 */
export async function reactivateOnPayment(
  em: EntityManager,
  account: BillingAccount,
  row: BillingAccountFunding,
  dateIso: string,
  policy: UnfundedDaysPolicy,
): Promise<FundingDecision> {
  const quote = await quoteReactivation(em, account, row, dateIso, policy, { locked: true })
  if (toUnits(quote.amountNeeded) > 0) return { row, events: [], outcome: 'unchanged', reactivation: quote }

  const now = new Date()
  for (const window of quote.windows) {
    const sourceRef = accountWindowRef(window.from)
    const existing = await em.findOne(BillingAccountNoChargeWindow, {
      tenantId: account.tenantId,
      billAccountId: account.id,
      sourceRef,
    } as never)
    if (!existing) {
      em.persist(
        em.create(BillingAccountNoChargeWindow, {
          tenantId: account.tenantId,
          organizationId: account.organizationId,
          billAccountId: account.id,
          fromDate: window.from,
          toDate: window.to,
          reason: window.reason,
          sourceRef,
          createdAt: now,
          updatedAt: now,
        } as never),
      )
    }
  }
  // The row this transaction manages (the caller may hold a copy from another context).
  const managed =
    ((await em.findOne(BillingAccount, {
      id: account.id,
      tenantId: account.tenantId,
      organizationId: account.organizationId,
    } as never)) as BillingAccount | null) ?? account
  for (const target of managed === account ? [account] : [managed, account]) {
    target.billCycleDay = quote.billCycleDay
    target.nextBillDate = toUtcMidnight(quote.nextBillDate)
    target.lastBillDate = toUtcMidnight(isoPlusDays(quote.reactivationDate, -1))
    target.updatedAt = now
  }
  await em.flush()
  // The new period is reserved (rule 19); the open row of the lapsed period is released.
  await refreshReservation(em, managed, { minRequirement: quote.requirement })

  const events: DomainEvent[] = []
  const unfundedFrom = quote.unfundedFrom
  const waived = quote.windows.find((window) => window.reason === 'unfunded_waived')
  applyTransition(row, { state: 'funded', graceUntil: null, unfundedFrom: null, decisionDate: quote.reactivationDate, trigger: 'payment' })
  pushOnce(
    row,
    `reactivated:payment:${quote.reactivationDate}`,
    {
      id: FUNDING_EVENTS.reactivated,
      payload: {
        ...eventBase(account),
        restoredOn: quote.reactivationDate,
        billCycleDay: quote.billCycleDay,
        nextBillDate: quote.nextBillDate,
        unfundedFrom,
        ...(waived ? { waivedFrom: waived.from, waivedTo: waived.to } : {}),
      },
    },
    events,
  )
  await em.flush()
  return { row, events, outcome: 'reactivated' }
}

/**
 * The funding decision date of a credit that carries no operator date
 * (gateway capture: today) or one dated before the latest decision
 * (convert-to-top-up of an older bank line): never before the latest
 * decision, so the rule 17 order holds without refusing money that arrived.
 */
export function creditDecisionDate(row: Pick<BillingAccountFunding, 'lastDecisionDate'> | null, dateIso: string): string {
  const last = isoOrNull(row?.lastDecisionDate)
  return last && dateIso < last ? last : dateIso
}

// ─── Funding check (rule 15, BD9) ───────────────────────────────

export type FundingCheckSkipReason = 'not_prepaid' | 'close_due' | 'before_last_decision'

export type FundingCheckAccountResult = {
  accountId: string
  outcome: FundingOutcome | 'skipped' | 'failed'
  reason?: FundingCheckSkipReason
  events: DomainEvent[]
}

/**
 * One account of the funding check, under its account lock in the caller's
 * transaction. Skips an account whose close is due and has not run (rule
 * 15) and one whose latest decision is after `asOfIso` (rule 17).
 */
export async function checkAccountFunding(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  settings: GraceSettings,
  accountId: string,
  asOfIso: string,
): Promise<FundingCheckAccountResult> {
  await lockAccountInTransaction(em, { tenantId: scope.tenantId, billAccountId: accountId })
  const account = await em.findOne(
    BillingAccount,
    { id: accountId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null } as never,
    { refresh: true } as never,
  )
  if (!account || account.billingMode !== 'prepaid') {
    return { accountId, outcome: 'skipped', reason: 'not_prepaid', events: [] }
  }
  if (isCycleDue(toUtcMidnight(account.nextBillDate), toUtcMidnight(asOfIso))) {
    return { accountId, outcome: 'skipped', reason: 'close_due', events: [] }
  }
  let row = await findFunding(em, { ...scope, billAccountId: account.id })
  const last = isoOrNull(row?.lastDecisionDate)
  if (last && asOfIso < last) return { accountId, outcome: 'skipped', reason: 'before_last_decision', events: [] }

  const events: DomainEvent[] = []
  let outcome: FundingOutcome = 'unchanged'
  if (!row || row.state === 'not_started') {
    const activation = await decideActivation(em, account, settings, row, asOfIso)
    row = activation.row
    events.push(...activation.events)
    outcome = activation.outcome
  }
  if (row?.state === 'grace') {
    // Money may have arrived through a credit path that does not decide
    // (gateway top-up, convert-to-top-up, manual adjustment): the check
    // refreshes the reservation before it judges the account.
    const view = await refreshReservation(em, account)
    const graceUntil = isoOrNull(row.graceUntil)
    if (toUnits(view.shortfall) === 0) {
      restore(account, row, asOfIso, 'funding_check', events)
      outcome = 'restored'
    } else if (graceUntil && asOfIso > graceUntil) {
      lapse(account, row, view.shortfall, 'funding_check', events)
      outcome = 'lapsed'
    }
    await em.flush()
  }
  return { accountId, outcome, events }
}

export type FundingCheckResult = {
  mode: 'off' | 'reserve'
  asOfDate: string
  /** Accounts looked at (in grace, or waiting for their first decision). */
  checked: number
  lapsed: number
  restored: number
  graceStarted: number
  skipped: number
  failed: number
  /** Skipped and failed accounts with the reason (at most 200). */
  details: Array<{ accountId: string; outcome: 'skipped' | 'failed'; reason: string }>
}

export type FundingCheckOptions = {
  /** Processing date (YYYY-MM-DD); default today (UTC). */
  asOfDate?: string
  /** Only these accounts (still only the ones in grace or waiting for activation). */
  accountIds?: string[]
  now?: Date
  /** Accounts per transaction (A10: the account locks are held to the chunk commit). */
  chunkSize?: number
  /** Emits the events of a committed chunk (default: `emitBillingEvent`, persistent). */
  emit?: (events: DomainEvent[]) => Promise<void>
  /**
   * Clears the cached account list pages after a chunk that changed a
   * funding state (spec 2026-12-15 B1: the list filters and shows it).
   */
  cache?: CacheContainer | null
}

const DEFAULT_CHUNK_SIZE = 100
const DETAILS_CAP = 200

/**
 * Accounts the check must look at: the ones in grace, and prepaid accounts
 * never closed that have a started billable item and no decision yet.
 */
async function loadCandidates(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  asOfIso: string,
  accountIds: string[] | undefined,
): Promise<string[]> {
  const filter = accountIds && accountIds.length > 0 ? `{${Array.from(new Set(accountIds)).join(',')}}` : null
  const rows = (await em.execute(
    `SELECT f.bill_account_id AS id
       FROM billing_account_funding f
      WHERE f.tenant_id = ? AND f.organization_id = ? AND f.state = 'grace'
        AND (?::uuid[] IS NULL OR f.bill_account_id = ANY(?::uuid[]))
     UNION
     SELECT a.id
       FROM billing_accounts a
      WHERE a.tenant_id = ? AND a.organization_id = ? AND a.deleted_at IS NULL
        AND a.billing_mode = 'prepaid' AND a.last_bill_date IS NULL
        AND (?::uuid[] IS NULL OR a.id = ANY(?::uuid[]))
        AND NOT EXISTS (
          SELECT 1 FROM billing_account_funding f2
           WHERE f2.tenant_id = a.tenant_id AND f2.bill_account_id = a.id AND f2.state <> 'not_started')
        AND EXISTS (
          SELECT 1 FROM billing_items i
           WHERE i.tenant_id = a.tenant_id AND i.bill_account_id = a.id AND i.deleted_at IS NULL
             AND i.type IN ('recurring', 'one_time') AND i.bill_start_date <= ?)
     ORDER BY id`,
    [scope.tenantId, scope.organizationId, filter, filter, scope.tenantId, scope.organizationId, filter, filter, asOfIso],
  )) as unknown as Array<{ id: string }>
  return (rows ?? []).map((row) => row.id)
}

/** Emits funding events after the commit that decided them (persistent, like the Bill Run's). */
export async function emitFundingEvents(events: DomainEvent[]): Promise<void> {
  for (const event of events) {
    await emitBillingEvent(event.id as BillingEventId, event.payload, { persistent: true })
  }
}

/**
 * Rule 15 (BD9): the funding check of an organization on `asOfDate`. Runs
 * as the last step of the scheduled Bill Run, and on demand (API, CLI).
 * Accounts are processed in chunks, one transaction per chunk, each account
 * in its own savepoint under its account lock (A10); a chunk's events are
 * emitted after its commit. Idempotent: a rerun finds the decisions already
 * taken and emits nothing. `off` mode: nothing is read or written.
 */
export async function runFundingCheck(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  options: FundingCheckOptions = {},
): Promise<FundingCheckResult> {
  const now = options.now ?? new Date()
  const asOfDate = options.asOfDate ?? todayIsoUtc(now)
  const settings = await getBillingSettings(em, scope)
  const result: FundingCheckResult = {
    mode: fundingModeOf(settings),
    asOfDate,
    checked: 0,
    lapsed: 0,
    restored: 0,
    graceStarted: 0,
    skipped: 0,
    failed: 0,
    details: [],
  }
  if (result.mode !== 'reserve') return result
  // Rule 17 upper bound (BD8); the lower bound is per account (skipped).
  assertProcessingDateAllowed(asOfDate, settings, now)

  const emit = options.emit ?? emitFundingEvents
  const candidates = await loadCandidates(em, scope, asOfDate, options.accountIds)
  const chunkSize = Math.max(1, options.chunkSize ?? DEFAULT_CHUNK_SIZE)
  for (let index = 0; index < candidates.length; index += chunkSize) {
    const chunk = candidates.slice(index, index + chunkSize)
    const chunkEvents: DomainEvent[] = []
    const chunkResults: FundingCheckAccountResult[] = []
    await em.fork().transactional(async (tem) => {
      for (const accountId of chunk) {
        try {
          const one = await (tem as EntityManager).transactional((sub) =>
            checkAccountFunding(sub as EntityManager, scope, settings, accountId, asOfDate),
          )
          chunkResults.push(one)
          chunkEvents.push(...one.events)
        } catch (err) {
          console.error('[billing funding-check] account failed', accountId, err)
          chunkResults.push({ accountId, outcome: 'failed', reason: undefined, events: [] })
        }
      }
    })
    // After the chunk commit: a consumer never sees an uncommitted decision.
    for (const one of chunkResults) tally(result, one)
    await emit(chunkEvents)
    if (chunkResults.some(changedFunding)) {
      await invalidateBillingListCache(options.cache, BILLING_CACHE_RESOURCES.account, [scope], 'funding.check')
    }
  }
  return result
}

/**
 * An account the check judged may have a new funding row or state, or a
 * refreshed reservation (shortfall), even when the outcome reads `unchanged`.
 */
function changedFunding(one: FundingCheckAccountResult): boolean {
  return one.outcome !== 'skipped' && one.outcome !== 'failed'
}

function tally(result: FundingCheckResult, one: FundingCheckAccountResult): void {
  result.checked += 1
  if (one.outcome === 'lapsed') result.lapsed += 1
  else if (one.outcome === 'restored') result.restored += 1
  if (one.events.some((event) => event.id === FUNDING_EVENTS.graceStarted)) result.graceStarted += 1
  if (one.outcome === 'skipped' || one.outcome === 'failed') {
    if (one.outcome === 'skipped') result.skipped += 1
    else result.failed += 1
    if (result.details.length < DETAILS_CAP) {
      result.details.push({ accountId: one.accountId, outcome: one.outcome, reason: one.reason ?? 'error' })
    }
  }
}

// ─── Read model ─────────────────────────────────────────────────

export type FundingStateView = Omit<FundingView, 'state'> & {
  state: FundingStateName | null
  /** Rule 17: payments and funding checks must not be dated before this day. */
  lastDecisionDate: string | null
  /**
   * `grace` only: whole days left until `graceUntil`, counted from today
   * (UTC) or from the latest decision day when that is later (demo
   * processing dates). 0 = today is the last day; negative = the grace ended
   * and the account waits for the next funding check.
   */
  graceDaysLeft: number | null
  /**
   * Last day of the installation grace the account would get, while it waits
   * for its first funding decision: the installation grace days counted from
   * the start of its first billable item (`graceEndDate`). Null once decided, when nothing is billable, and
   * while the wallet covers the period.
   */
  expectedGraceUntil: string | null
  /**
   * Rule 18 (UC-B4), `lapsed` only: what a payment must bring to reactivate
   * the account, quoted for `reactivationDate` = today, or the latest
   * decision day when that is later (demo processing dates). Null otherwise.
   */
  reactivation?: ReactivationQuote | null
  /** BD6 (UC-B4): the account's unfunded windows, waived or charged, oldest first. */
  unfundedWindows?: AccountWindowView[]
  /** The account's own renewal grace days; null = the organization default below. */
  renewalGraceDays?: number | null
  defaultRenewalGraceDays?: number
}

/** Whole days from `fromIso` to `toIso` (both `YYYY-MM-DD`); negative when `toIso` is earlier. */
function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((toUtcMidnight(toIso).getTime() - toUtcMidnight(fromIso).getTime()) / 86_400_000)
}

/**
 * The installation grace `decideActivation` would give (same inputs: never
 * closed, first billable item, account or default grace days), for an
 * account whose wallet does not cover its first period yet.
 */
async function expectedGraceUntilOf(
  em: EntityManager,
  account: BillingAccount,
  settings: Partial<GraceSettings>,
  state: FundingView['state'],
): Promise<string | null> {
  if (state !== null || account.lastBillDate) return null
  const activatesOn = await activationDateOf(em, account)
  if (!activatesOn) return null
  return graceEndDate(activatesOn, resolveGraceDays(account.installationGraceDays, settings.defaultInstallationGraceDays))
}

/**
 * `GET /api/billing/accounts/{id}/funding` (reads only): the reservation
 * figures of Phase 3 plus the stored funding state. Without a stored
 * decision the state is derived as in Phase 3 (`not_started`, `funded`, or
 * null while an unfunded account waits for its first decision).
 */
export async function readFundingState(
  em: EntityManager,
  account: BillingAccount,
  settings: Pick<BillingSettings, 'prepaidFundingMode'> & Partial<PolicySettings> & Partial<GraceSettings>,
  options: { now?: Date } = {},
): Promise<FundingStateView> {
  const base = await readFunding(em, account, settings)
  if (base.mode === 'off') return { ...base, lastDecisionDate: null, graceDaysLeft: null, expectedGraceUntil: null }
  const row = await findFunding(em, { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id })
  const unfundedWindows = (await loadAccountWindowRows(em, account)).map(windowView)
  const renewalGrace = {
    renewalGraceDays: account.renewalGraceDays ?? null,
    defaultRenewalGraceDays: resolveGraceDays(null, settings.defaultRenewalGraceDays),
  }
  if (!row || row.state === 'not_started') {
    return {
      ...base,
      lastDecisionDate: isoOrNull(row?.lastDecisionDate),
      graceDaysLeft: null,
      expectedGraceUntil: await expectedGraceUntilOf(em, account, settings, base.state),
      reactivation: null,
      unfundedWindows,
      ...renewalGrace,
    }
  }
  const lastDecisionDate = isoOrNull(row.lastDecisionDate)
  const graceUntil = isoOrNull(row.graceUntil)
  const today = todayIsoUtc(options.now)
  const asOf = lastDecisionDate && lastDecisionDate > today ? lastDecisionDate : today
  let reactivation: ReactivationQuote | null = null
  if (row.state === 'lapsed') {
    reactivation = await quoteReactivation(em, account, row, asOf, policyOf(settings as PolicySettings), { locked: false })
  }
  return {
    ...base,
    state: row.state,
    graceUntil,
    unfundedFrom: isoOrNull(row.unfundedFrom),
    lastDecisionDate,
    graceDaysLeft: row.state === 'grace' && graceUntil ? daysBetween(asOf, graceUntil) : null,
    expectedGraceUntil: null,
    amountNeeded: reactivation ? reactivation.amountNeeded : base.reservation ? base.reservation.shortfall : fromUnits(0),
    reactivation,
    unfundedWindows,
    ...renewalGrace,
  }
}
