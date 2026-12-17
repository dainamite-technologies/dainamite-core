import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingAccountReservation } from '../data/entities'
import { toIsoDate } from './dateOnly'
import { fromUnits, toUnits } from './money'

/**
 * Row-level helpers of the wallet reservation (spec 2026-12-10, UC-B2,
 * `prepaidFundingMode = 'reserve'`). No forecast here, so the period close
 * can use them without importing the requirement engine.
 *
 * Locking contract: a writer takes the account lock (`withAccountLock` or
 * `lockAccountInTransaction`) and then `lockBalanceRow`, and only then reads
 * the open reservation. The balance row lock is what serializes a writer
 * with the debits that run without the account lock (usage): their clamp
 * (`lib/balanceLedger.ts`) updates the balance row first, so it waits for
 * the writer, or the writer reads the row after the clamp committed.
 */

export type ReservationScope = { tenantId: string; organizationId: string; billAccountId: string }

export type ReservationFigures = {
  /** The wallet balance (Total). */
  total: string
  requirement: string
  reserved: string
  /** balance - reserved (negative when the balance is). */
  available: string
  /** requirement - reserved. */
  shortfall: string
}

/** Reads the balance with a row lock held to the end of the transaction. 0 when the account has no balance row. */
export async function lockBalanceRow(em: EntityManager, scope: ReservationScope): Promise<string> {
  const rows = (await em.execute(
    `SELECT balance FROM billing_account_balances WHERE tenant_id = ? AND bill_account_id = ? FOR UPDATE`,
    [scope.tenantId, scope.billAccountId],
  )) as unknown as Array<{ balance: string | number }>
  return fromUnits(toUnits(rows?.[0]?.balance ?? 0))
}

/** Reads the balance without a lock (read paths). */
export async function readBalance(em: EntityManager, scope: ReservationScope): Promise<string> {
  const rows = (await em.execute(
    `SELECT balance FROM billing_account_balances WHERE tenant_id = ? AND bill_account_id = ?`,
    [scope.tenantId, scope.billAccountId],
  )) as unknown as Array<{ balance: string | number }>
  return fromUnits(toUnits(rows?.[0]?.balance ?? 0))
}

/** The open reservation of the account, re-read from the database (never a stale identity-map copy). */
export async function findOpenReservation(
  em: EntityManager,
  scope: ReservationScope,
): Promise<BillingAccountReservation | null> {
  return em.findOne(
    BillingAccountReservation,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      billAccountId: scope.billAccountId,
      status: 'open',
    } as never,
    { refresh: true } as never,
  )
}

/** Money a balance can hold: a negative balance holds nothing. */
export function holdableUnits(balance: string): number {
  return Math.max(0, toUnits(balance))
}

export function reservationFigures(
  row: Pick<BillingAccountReservation, 'requirement' | 'reserved'> | null,
  balance: string,
): ReservationFigures {
  const requirement = row ? toUnits(row.requirement) : 0
  const reserved = row ? toUnits(row.reserved) : 0
  return {
    total: fromUnits(toUnits(balance)),
    requirement: fromUnits(requirement),
    reserved: fromUnits(reserved),
    available: fromUnits(toUnits(balance) - reserved),
    shortfall: fromUnits(Math.max(0, requirement - reserved)),
  }
}

export type SettleInput = {
  billDate: Date | string
  /** What the close debited for this bill date (sum of its charges). */
  charged: string
  /** `reserved` of the row when the close started, before its debits clamped it. */
  reservedAtClose: string
  /** Spec 2026-12-10 UC-B1: the close invoice the debit was allocated to (`invoice` close document). */
  invoiceId?: string | null
}

/**
 * Phase 3 close: the open reservation is settled by the close's charges and
 * the rest is released (rule 3: a downgrade or pause frees money only here).
 * `settled = min(reserved at close, charged)`, `released = reserved at close
 * - settled`. The row keeps `reserved` = the figure at close as history.
 */
export async function settleReservation(
  em: EntityManager,
  row: BillingAccountReservation,
  input: SettleInput,
): Promise<{ settledAmount: string; releasedAmount: string }> {
  const reservedAtClose = Math.max(0, toUnits(input.reservedAtClose))
  const settled = Math.min(reservedAtClose, Math.max(0, toUnits(input.charged)))
  row.status = 'settled'
  row.reserved = fromUnits(reservedAtClose)
  row.settledAmount = fromUnits(settled)
  row.releasedAmount = fromUnits(reservedAtClose - settled)
  row.settledOn = toIsoDate(input.billDate)
  if (input.invoiceId) row.invoiceId = input.invoiceId
  row.updatedAt = new Date()
  await em.flush()
  return { settledAmount: row.settledAmount, releasedAmount: row.releasedAmount }
}

/**
 * Releases every open reservation of an organization (switch from
 * `reserve` back to `off`): `off` debits do not clamp reservations, so an
 * open row would be stale if the organization switched back later.
 */
export async function releaseOpenReservations(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  await em.execute(
    `UPDATE billing_account_reservations
        SET status = 'released', released_amount = reserved, updated_at = now()
      WHERE tenant_id = ? AND organization_id = ? AND status = 'open'`,
    [scope.tenantId, scope.organizationId],
  )
}
