import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  BillingAccount,
  BillingAccountReservation,
  BillingItem,
  type BillingSettings,
  type ReservationIncrease,
} from '../data/entities'
import type { ReservationPreviewItemInput } from '../data/validators'
import { toIsoDate, toUtcMidnight } from './dateOnly'
import { fromUnits, toUnits } from './money'
import { forecastPrepaidRequirement, type PrepaidRequirementForecast } from './prepaidPeriodClose'
import {
  findOpenReservation,
  holdableUnits,
  lockBalanceRow,
  readBalance,
  reservationFigures,
  type ReservationFigures,
  type ReservationScope,
} from './reservationStore'

/**
 * Wallet reservation (spec 2026-12-10, UC-B2), `prepaidFundingMode = 'reserve'`.
 *
 * Each prepaid account has at most one open reservation, for the period its
 * next close charges (rule 2): `reserved = min(requirement, balance)`,
 * `shortfall = requirement - reserved`, `available = balance - reserved`.
 * The requirement is the forecast of that close (`forecastPrepaidRequirement`)
 * plus accepted increases, and only grows within the period (rule 3).
 *
 *   - Credits (wallet payment, top-up capture, convert-to-top-up, a positive
 *     manual adjustment) call `refreshReservation` under the account lock (A2).
 *   - Debits clamp `reserved` to the balance in the balance statement itself
 *     (`lib/balanceLedger.ts`, A2); usage is never rejected.
 *   - `increaseReservation` / `releaseReservationIncrease` are the atomic
 *     calls of rule 4; `previewReservation` (rule 5) writes nothing.
 *   - The close settles the open reservation (`lib/prepaidPeriodClose.ts`).
 *
 * Every writer here runs under the account lock taken by its caller; it then
 * locks the balance row before it reads the reservation (`lib/reservationStore.ts`).
 * In `off` mode nothing calls these functions.
 */

export type FundingMode = 'off' | 'reserve'

export const RESERVATION_ERROR = {
  accountMissing: 'billing.reservation.account_missing',
  notPrepaid: 'billing.reservation.not_prepaid',
  modeOff: 'billing.reservation.mode_off',
  insufficientFunds: 'billing.reservation.insufficient_funds',
  keyConflict: 'billing.reservation.key_conflict',
  increaseMissing: 'billing.reservation.increase_missing',
  itemMissing: 'billing.reservation.item_missing',
} as const

export function fundingModeOf(settings: Pick<BillingSettings, 'prepaidFundingMode'> | null | undefined): FundingMode {
  return settings?.prepaidFundingMode === 'reserve' ? 'reserve' : 'off'
}

export type ReservationStatusView = 'open' | 'projected'

export type ReservationView = ReservationFigures & {
  periodStart: string
  periodEnd: string
  /** `open` = the stored reservation; `projected` = none open yet, figures as the next credit would set them. */
  status: ReservationStatusView
}

function scopeOf(account: Pick<BillingAccount, 'id' | 'tenantId' | 'organizationId'>): ReservationScope {
  return { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id }
}

function viewOf(row: Pick<BillingAccountReservation, 'periodStart' | 'periodEnd' | 'requirement' | 'reserved'>, balance: string, status: ReservationStatusView): ReservationView {
  return {
    ...reservationFigures(row, balance),
    periodStart: toIsoDate(row.periodStart),
    periodEnd: toIsoDate(row.periodEnd),
    status,
  }
}

function projectedRow(forecast: PrepaidRequirementForecast, balance: string) {
  const requirement = toUnits(forecast.requirement)
  return {
    periodStart: forecast.periodStart,
    periodEnd: forecast.periodEnd,
    requirement: fromUnits(requirement),
    reserved: fromUnits(Math.min(requirement, holdableUnits(balance))),
  }
}

function createOpenRow(em: EntityManager, account: BillingAccount, forecast: PrepaidRequirementForecast, balance: string): BillingAccountReservation {
  const now = new Date()
  const row = em.create(BillingAccountReservation, {
    tenantId: account.tenantId,
    organizationId: account.organizationId,
    billAccountId: account.id,
    ...projectedRow(forecast, balance),
    status: 'open',
    settledAmount: '0',
    releasedAmount: '0',
    increases: [],
    createdAt: now,
    updatedAt: now,
  } as never)
  em.persist(row)
  return row
}

/**
 * Returns the open reservation, opening it when the account has none (or
 * when the stored one belongs to another period, which is then released).
 * The caller holds the account lock and the balance row (`lockBalanceRow`).
 */
async function openReservationFor(
  em: EntityManager,
  account: BillingAccount,
  balance: string,
): Promise<{ row: BillingAccountReservation; forecast: PrepaidRequirementForecast | null }> {
  const existing = await findOpenReservation(em, scopeOf(account))
  if (existing && toIsoDate(existing.periodEnd) === expectedPeriodEnd(account, existing)) {
    return { row: existing, forecast: null }
  }
  const forecast = await forecastPrepaidRequirement(em, account)
  if (existing) {
    if (toIsoDate(existing.periodEnd) === forecast.periodEnd) return { row: existing, forecast }
    releaseRow(existing)
    await em.flush()
  }
  const row = createOpenRow(em, account, forecast, balance)
  await em.flush()
  return { row, forecast }
}

/**
 * Cheap period check without a forecast: the open row is current while the
 * account's next close is the day after its period end.
 */
function expectedPeriodEnd(account: Pick<BillingAccount, 'nextBillDate'>, row: Pick<BillingAccountReservation, 'periodEnd'>): string | null {
  const nextBill = toUtcMidnight(account.nextBillDate)
  const end = toUtcMidnight(row.periodEnd)
  const dayAfterEnd = new Date(end.getTime() + 86_400_000)
  return dayAfterEnd.getTime() === nextBill.getTime() ? toIsoDate(end) : null
}

function releaseRow(row: BillingAccountReservation): void {
  row.status = 'released'
  row.releasedAmount = fromUnits(toUnits(row.reserved))
  row.updatedAt = new Date()
}

/**
 * A2: after money arrived, the open reservation follows it:
 * `requirement = max(stored, forecast)` (grow-only), `reserved =
 * min(requirement, balance)`. Opens the reservation when there is none.
 * The caller holds the account lock and already credited the balance in
 * the same transaction.
 */
export async function refreshReservation(
  em: EntityManager,
  account: BillingAccount,
  /**
   * Spec 2026-12-10 UC-B4: a reactivation passes the requirement it quoted
   * (a full period even while the consumer's suspension is still open).
   */
  options: { minRequirement?: string } = {},
): Promise<ReservationView> {
  const balance = await lockBalanceRow(em, scopeOf(account))
  const { row, forecast: used } = await openReservationFor(em, account, balance)
  const forecast = used ?? (await forecastPrepaidRequirement(em, account))
  const requirement = Math.max(
    toUnits(row.requirement),
    toUnits(forecast.requirement),
    options.minRequirement ? toUnits(options.minRequirement) : 0,
  )
  const reserved = Math.min(requirement, holdableUnits(balance))
  if (requirement !== toUnits(row.requirement) || reserved !== toUnits(row.reserved)) {
    row.requirement = fromUnits(requirement)
    row.reserved = fromUnits(reserved)
    row.updatedAt = new Date()
    await em.flush()
  }
  return viewOf(row, balance, 'open')
}

/** Loads the account and refreshes its reservation (credit paths that only know the account id). */
export async function refreshReservationById(em: EntityManager, scope: ReservationScope): Promise<ReservationView | null> {
  const account = await em.findOne(BillingAccount, {
    id: scope.billAccountId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  } as never)
  if (!account || account.billingMode !== 'prepaid') return null
  return refreshReservation(em, account)
}

export type IncreaseInput = {
  amount: number
  reason: string
  idempotencyKey: string
  /**
   * Walix iteration 4 (`onShortfall: 'grace'`): accept the increase even when
   * the available money does not cover it. The requirement grows by `amount`
   * and the wallet holds what it can; the caller decides the funding state.
   */
  allowShortfall?: boolean
}

export type IncreaseResult = {
  reserved: string
  available: string
  shortfall: string
  requirement: string
  total: string
  replayed: boolean
  released: boolean
  /**
   * `onShortfall: 'grace'` only: the account's funding state after the call,
   * and whether this increase started its installation grace.
   */
  funding?: { state: string | null; graceUntil: string | null; graceStarted: boolean }
}

function resultOf(figures: ReservationFigures, replayed: boolean, released: boolean): IncreaseResult {
  return {
    reserved: figures.reserved,
    available: figures.available,
    shortfall: figures.shortfall,
    requirement: figures.requirement,
    total: figures.total,
    replayed,
    released,
  }
}

function increasesOf(row: BillingAccountReservation): ReservationIncrease[] {
  return Array.isArray(row.increases) ? row.increases : []
}

/**
 * Rule 4: grow the open reservation by `amount` when `available >= amount`;
 * with `allowShortfall` it grows anyway and holds what the wallet has;
 * otherwise nothing changes and 409 `billing.reservation.insufficient_funds`
 * carries `shortfall` = the money that must arrive before this increase
 * fits (`requirement + amount - balance`). Idempotent on `idempotencyKey`
 * within the open period: a repeat returns the current figures with
 * `replayed: true`; the same key with another amount is refused (409).
 * The caller holds the account lock (and rolls back on any error).
 */
export async function increaseReservation(
  em: EntityManager,
  account: BillingAccount,
  input: IncreaseInput,
): Promise<IncreaseResult> {
  const balance = await lockBalanceRow(em, scopeOf(account))
  const { row } = await openReservationFor(em, account, balance)
  const amount = toUnits(input.amount)
  const existing = increasesOf(row).find((entry) => entry.key === input.idempotencyKey)
  if (existing) {
    if (toUnits(existing.amount) !== amount) {
      throw new CrudHttpError(409, {
        error: 'This idempotency key was used for another amount',
        code: RESERVATION_ERROR.keyConflict,
        params: { idempotencyKey: input.idempotencyKey },
      })
    }
    return resultOf(reservationFigures(row, balance), true, existing.released === true)
  }
  const figures = reservationFigures(row, balance)
  const covered = toUnits(figures.available) >= amount
  if (!covered && !input.allowShortfall) {
    const shortfall = fromUnits(toUnits(figures.requirement) + amount - toUnits(balance))
    throw new CrudHttpError(409, {
      error: 'The wallet does not hold enough available money for this increase',
      code: RESERVATION_ERROR.insufficientFunds,
      shortfall,
      reserved: figures.reserved,
      available: figures.available,
      params: { shortfall },
    })
  }
  const requirement = toUnits(row.requirement) + amount
  row.requirement = fromUnits(requirement)
  // Short (allowShortfall): the wallet holds what it can, the rest is the shortfall.
  row.reserved = fromUnits(covered ? toUnits(row.reserved) + amount : Math.min(requirement, holdableUnits(balance)))
  row.increases = [
    ...increasesOf(row),
    {
      key: input.idempotencyKey,
      amount: fromUnits(amount),
      reason: input.reason,
      at: new Date().toISOString(),
      released: false,
    },
  ]
  row.updatedAt = new Date()
  await em.flush()
  return resultOf(reservationFigures(row, balance), false, false)
}

/**
 * Rule 4: undoes one accepted increase of the open period, once. The
 * requirement drops by its amount and `reserved` follows (never above the
 * new requirement). A repeat returns the current figures (`replayed: true`).
 * A key unknown to the open reservation answers 404.
 */
export async function releaseReservationIncrease(
  em: EntityManager,
  account: BillingAccount,
  idempotencyKey: string,
): Promise<IncreaseResult> {
  const balance = await lockBalanceRow(em, scopeOf(account))
  const row = await findOpenReservation(em, scopeOf(account))
  const entry = row ? increasesOf(row).find((candidate) => candidate.key === idempotencyKey) : undefined
  if (!row || !entry) {
    throw new CrudHttpError(404, {
      error: 'No increase with this idempotency key on the open reservation',
      code: RESERVATION_ERROR.increaseMissing,
      params: { idempotencyKey },
    })
  }
  if (entry.released) return resultOf(reservationFigures(row, balance), true, true)
  const requirement = Math.max(0, toUnits(row.requirement) - toUnits(entry.amount))
  row.requirement = fromUnits(requirement)
  row.reserved = fromUnits(Math.min(toUnits(row.reserved), requirement))
  row.increases = increasesOf(row).map((candidate) =>
    candidate.key === idempotencyKey ? { ...candidate, released: true, releasedAt: new Date().toISOString() } : candidate,
  )
  row.updatedAt = new Date()
  await em.flush()
  return resultOf(reservationFigures(row, balance), false, true)
}

export type PreviewInput = {
  addItems?: ReservationPreviewItemInput[]
  endItems?: Array<{ itemId: string; endDate: string }>
}

export type PreviewResult = {
  periodStart: string
  periodEnd: string
  /** Requirement after the proposed changes (never below the current one: grow-only). */
  requirement: string
  /** What the current requirement must grow by: the amount to ask for in `reservation/increase`. */
  requirementIncrease: string
  reserved: string
  available: string
  total: string
  /** Money that must still arrive to cover the new requirement. */
  amountNeeded: string
}

function transientItem(account: BillingAccount, input: ReservationPreviewItemInput, defaultTaxRate: string): BillingItem {
  return {
    id: randomUUID(),
    tenantId: account.tenantId,
    organizationId: account.organizationId,
    billAccountId: account.id,
    type: input.type,
    billStartDate: toUtcMidnight(input.billStartDate),
    billEndDate: input.billEndDate ? toUtcMidnight(input.billEndDate) : null,
    description: input.description ?? 'Preview',
    rateJson: input.rateJson as Record<string, unknown>,
    billedToDate: null,
    chargeTiming: input.chargeTiming ?? 'in_advance',
    prorate: input.prorate ?? true,
    taxRate: input.taxRate !== undefined ? String(input.taxRate) : defaultTaxRate,
    priceBasis: input.priceBasis ?? 'net',
    taxCategory: null,
    billingPeriodUnit: input.billingPeriodUnit ?? null,
    billingPeriodInterval: input.billingPeriodInterval ?? null,
    phasesEnabled: false,
    isActive: true,
    deletedAt: null,
  } as unknown as BillingItem
}

/**
 * Rule 5: the requirement of the open period with proposed item additions
 * (item-create shape, no phases) and endings, and what must still arrive.
 * Reads only; works in both modes (in `off` nothing is reserved).
 */
export async function previewReservation(
  em: EntityManager,
  account: BillingAccount,
  settings: Pick<BillingSettings, 'prepaidFundingMode' | 'defaultTaxRate'>,
  input: PreviewInput,
): Promise<PreviewResult> {
  const scope = scopeOf(account)
  const stored = (await em.find(BillingItem, {
    tenantId: account.tenantId,
    organizationId: account.organizationId,
    billAccountId: account.id,
    deletedAt: null,
  } as never)) as BillingItem[]
  const ends = new Map((input.endItems ?? []).map((entry) => [entry.itemId, entry.endDate]))
  for (const itemId of ends.keys()) {
    if (!stored.some((item) => item.id === itemId)) {
      throw new CrudHttpError(404, {
        error: 'Billing item not found on this account',
        code: RESERVATION_ERROR.itemMissing,
        params: { itemId },
      })
    }
  }
  // Copies: the stored entities must not change (nothing is written).
  const edited = stored.map((item) => {
    const end = ends.get(item.id)
    return end ? ({ ...item, billEndDate: toUtcMidnight(end) } as BillingItem) : item
  })
  const added = (input.addItems ?? []).map((entry) => transientItem(account, entry, String(settings.defaultTaxRate ?? '0')))
  const proposed = await forecastPrepaidRequirement(em, account, {
    items: [...edited, ...added],
    transientItemIds: new Set(added.map((item) => item.id)),
  })

  const balance = await readBalance(em, scope)
  const reserveMode = fundingModeOf(settings) === 'reserve'
  const open = reserveMode ? await findOpenReservation(em, scope) : null
  const current = open
    ? { requirement: open.requirement, reserved: open.reserved }
    : reserveMode
      ? projectedRow(await forecastPrepaidRequirement(em, account, { items: stored }), balance)
      : { requirement: '0', reserved: '0' }
  const currentRequirement = toUnits(current.requirement)
  const requirement = Math.max(currentRequirement, toUnits(proposed.requirement))
  const figures = reservationFigures(current, balance)
  return {
    periodStart: proposed.periodStart,
    periodEnd: proposed.periodEnd,
    requirement: fromUnits(requirement),
    requirementIncrease: fromUnits(requirement - currentRequirement),
    reserved: figures.reserved,
    available: figures.available,
    total: figures.total,
    amountNeeded: fromUnits(Math.max(0, requirement - toUnits(balance))),
  }
}

/**
 * Funding state derived from the reservation alone (spec 3.3). The stored
 * state (grace, lapsed) is overlaid by `readFundingState` (`lib/fundingState.ts`).
 */
export type FundingState = 'not_started' | 'funded'

export type FundingView = {
  mode: FundingMode
  /** `not_started` (no billable item), `funded` (no shortfall), or null (unfunded: decided by Phase 5). */
  state: FundingState | null
  graceUntil: string | null
  unfundedFrom: string | null
  reservation: ReservationView | null
  amountNeeded: string | null
}

/** Reservation figures of `GET /api/billing/accounts/{id}/funding` (reads only); see `readFundingState`. */
export async function readFunding(
  em: EntityManager,
  account: BillingAccount,
  settings: Pick<BillingSettings, 'prepaidFundingMode'>,
): Promise<FundingView> {
  const mode = fundingModeOf(settings)
  if (mode === 'off') {
    return { mode, state: null, graceUntil: null, unfundedFrom: null, reservation: null, amountNeeded: null }
  }
  const scope = scopeOf(account)
  const balance = await readBalance(em, scope)
  const open = await findOpenReservation(em, scope)
  const reservation = open
    ? viewOf(open, balance, 'open')
    : viewOf(projectedRow(await forecastPrepaidRequirement(em, account), balance), balance, 'projected')
  const billable = (await em.find(
    BillingItem,
    {
      tenantId: account.tenantId,
      organizationId: account.organizationId,
      billAccountId: account.id,
      type: { $in: ['recurring', 'one_time'] },
      deletedAt: null,
    } as never,
    { fields: ['id', 'type'] as never, limit: 1 },
  )) as BillingItem[]
  const started = billable.some((item) => item.type === 'recurring' || item.type === 'one_time')
  const shortfall = toUnits(reservation.shortfall)
  return {
    mode,
    state: !started ? 'not_started' : shortfall === 0 ? 'funded' : null,
    graceUntil: null,
    unfundedFrom: null,
    reservation,
    amountNeeded: reservation.shortfall,
  }
}
