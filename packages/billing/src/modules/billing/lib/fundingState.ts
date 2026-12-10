import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BillingAccount, BillingAccountFunding, BillingItem, type BillingSettings } from '../data/entities'
import { emitBillingEvent, type BillingEventId } from '../events'
import { lockAccountInTransaction } from './accountLock'
import type { DomainEvent } from './balanceEvents'
import { addDays, isCycleDue } from './billPeriod'
import { getBillingSettings } from './billingSettings'
import { toIsoDate, toUtcMidnight } from './dateOnly'
import { fromUnits, toUnits } from './money'
import { assertProcessingDateAllowed, todayIsoUtc } from './processingDate'
import { fundingModeOf, readFunding, refreshReservation, type FundingView } from './reservation'
import { findOpenReservation, lockBalanceRow, reservationFigures } from './reservationStore'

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
 *   - `decideRenewalAtClose` (rule 12, A4): after a close settled its period,
 *     reserve the next one; a shortfall starts renewal grace
 *     (`graceUntil = billDate + renewalGraceDays`). A lapsed account (or one
 *     whose grace already ended) gets no renewal reservation.
 *   - `fundingBeforePayment` / `fundingAfterPayment` (rules 14, 16, 17): a
 *     wallet payment in grace that clears the shortfall restores the
 *     account; one dated after `graceUntil` applies the due lapse first.
 *   - `runFundingCheck` (rule 15, BD9): lapses every account past its grace
 *     and still unfunded, restores the ones money reached by another credit
 *     path, and decides pending activations.
 *
 * Billing only reports: it never suspends or resumes a line (D6).
 * Reactivation of a lapsed account (rules 18 to 21) is Phase 6: see the
 * `reactivation seam` notes below.
 */

export type FundingStateName = BillingAccountFunding['state']
export type FundingTrigger = 'close' | 'activation' | 'payment' | 'funding_check'

export const FUNDING_EVENTS = {
  graceStarted: 'billing.account.funding_grace_started',
  restored: 'billing.account.funding_restored',
  lapsed: 'billing.account.funding_lapsed',
} as const

export const FUNDING_ERROR = {
  /** Rule 17: a payment or a funding check dated before the account's latest funding decision. */
  beforeLastDecision: 'billing.funding.date_before_decision',
} as const

/** BD3: grace days are bounded by the shortest month, so a grace never reaches the next bill date. */
export const MAX_GRACE_DAYS = 27

type GraceSettings = Pick<BillingSettings, 'defaultRenewalGraceDays' | 'defaultInstallationGraceDays'>

type AccountRef = Pick<BillingAccount, 'id' | 'tenantId' | 'organizationId'>

export type FundingOutcome = 'unchanged' | 'not_started' | 'funded' | 'grace_started' | 'restored' | 'lapsed'

export type FundingDecision = {
  row: BillingAccountFunding | null
  events: DomainEvent[]
  outcome: FundingOutcome
}

/** Grace days in force: the account's own value, else the organization default, bounded to 0-27. */
export function resolveGraceDays(accountValue: number | null | undefined, orgDefault: number | null | undefined): number {
  const value = accountValue ?? orgDefault ?? 0
  if (!Number.isFinite(value)) return 0
  return Math.min(MAX_GRACE_DAYS, Math.max(0, Math.trunc(value)))
}

function isoPlusDays(iso: string, days: number): string {
  return toIsoDate(addDays(toUtcMidnight(iso), days))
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
  input: { trigger: 'close' | 'activation'; triggerDate: string; graceUntil: string; figures: { requirement: string; reserved: string; shortfall: string } },
  events: DomainEvent[],
): void {
  applyTransition(row, {
    state: 'grace',
    graceUntil: input.graceUntil,
    unfundedFrom: input.triggerDate,
    decisionDate: input.triggerDate,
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

function restore(account: AccountRef, row: BillingAccountFunding, restoredOn: string, trigger: FundingTrigger, events: DomainEvent[]): void {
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
function lapse(account: AccountRef, row: BillingAccountFunding, shortfall: string, trigger: FundingTrigger, events: DomainEvent[]): void {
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
    { trigger: 'activation', triggerDate: activatedOn, graceUntil: isoPlusDays(activatedOn, graceDays), figures: view },
    events,
  )
  await em.flush()
  return { row: funding, events, outcome: 'grace_started' }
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
 *     `graceUntil = billDate + renewalGraceDays` (`trigger: 'close'`).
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
      { trigger: 'close', triggerDate: billDateIso, graceUntil: isoPlusDays(billDateIso, graceDays), figures: view },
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
): Promise<FundingDecision> {
  const row = await findFunding(em, { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id })
  assertAfterLastDecision(row, receivedAtIso)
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
 * Wallet payment, after the credit (same transaction, under the lock):
 * rule 14, an account in grace whose shortfall the payment cleared is
 * `funded` again; the bill date stays. A `lapsed` account stays lapsed here.
 */
export async function fundingAfterPayment(
  em: EntityManager,
  account: BillingAccount,
  row: BillingAccountFunding | null,
  receivedAtIso: string,
): Promise<FundingDecision> {
  if (!row) return { row, events: [], outcome: 'unchanged' }
  if (row.state === 'lapsed') {
    // Reactivation seam (Phase 6, rules 18 to 21): a payment on a lapsed
    // account that covers one full period (plus the unfunded window with
    // `charge`) re-anchors the cycle and emits `funding_reactivated`.
    return { row, events: [], outcome: 'unchanged' }
  }
  if (row.state !== 'grace') return { row, events: [], outcome: 'unchanged' }
  const view = await refreshReservation(em, account)
  if (toUnits(view.shortfall) !== 0) return { row, events: [], outcome: 'unchanged' }
  const events: DomainEvent[] = []
  restore(account, row, receivedAtIso, 'payment', events)
  await em.flush()
  return { row, events, outcome: 'restored' }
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
  }
  return result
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
  settings: Pick<BillingSettings, 'prepaidFundingMode'>,
): Promise<FundingStateView> {
  const base = await readFunding(em, account, settings)
  if (base.mode === 'off') return { ...base, lastDecisionDate: null }
  const row = await findFunding(em, { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id })
  if (!row || row.state === 'not_started') return { ...base, lastDecisionDate: isoOrNull(row?.lastDecisionDate) }
  return {
    ...base,
    state: row.state,
    graceUntil: isoOrNull(row.graceUntil),
    unfundedFrom: isoOrNull(row.unfundedFrom),
    lastDecisionDate: isoOrNull(row.lastDecisionDate),
    amountNeeded: base.reservation ? base.reservation.shortfall : fromUnits(0),
  }
}
