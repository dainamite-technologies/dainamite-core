import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BillingAccount } from '../data/entities'
import {
  billingReservationIncreaseSchema,
  billingReservationReleaseSchema,
  type BillingReservationIncreaseInput,
  type BillingReservationReleaseInput,
} from '../data/validators'
import { withAccountLock } from '../lib/accountLock'
import { getBillingSettings } from '../lib/billingSettings'
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache } from '../lib/crudListCache'
import {
  emitFundingEvents,
  endGraceOfReleasedIncrease,
  findFunding,
  graceOnShortIncrease,
} from '../lib/fundingState'
import { toIsoDate } from '../lib/dateOnly'
import { todayIsoUtc } from '../lib/processingDate'
import type { DomainEvent } from '../lib/balanceEvents'
import {
  fundingModeOf,
  increaseReservation,
  releaseReservationIncrease,
  RESERVATION_ERROR,
  type IncreaseResult,
} from '../lib/reservation'

/**
 * Wallet reservation commands (spec 2026-12-10, UC-B2, rule 4), only in
 * `prepaidFundingMode = 'reserve'`:
 *
 *   - `billing.reservations.increase`: grows the open reservation by
 *     `amount` when the wallet's available money covers it, else 409
 *     `billing.reservation.insufficient_funds` with `shortfall` and nothing
 *     changes. With `onShortfall: 'grace'` (Walix iteration 4) it grows
 *     anyway and a funded account enters installation grace from
 *     `graceFrom` (`graceOnShortIncrease`). Idempotent on `idempotencyKey`.
 *   - `billing.reservations.release_increase`: undoes that increase once
 *     (for a caller whose own transaction failed), and ends the grace it
 *     started (`endGraceOfReleasedIncrease`).
 *
 * Funding events are emitted after the commit.
 *
 * Both run in one transaction under the account lock, so two increases on
 * one account are serialized: together they can never reserve more than
 * the wallet holds.
 */

function getEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

export async function loadReserveAccount(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  accountId: string,
): Promise<{ account: BillingAccount; settings: Awaited<ReturnType<typeof getBillingSettings>> }> {
  const account = await em.findOne(BillingAccount, { id: accountId, ...scope, deletedAt: null } as never)
  if (!account) {
    throw new CrudHttpError(404, { error: 'Billing account not found', code: RESERVATION_ERROR.accountMissing })
  }
  if (account.billingMode !== 'prepaid') {
    throw new CrudHttpError(409, { error: 'Only prepaid accounts hold a reservation', code: RESERVATION_ERROR.notPrepaid })
  }
  const settings = await getBillingSettings(em, scope)
  if (fundingModeOf(settings) !== 'reserve') {
    throw new CrudHttpError(409, {
      error: 'Wallet reservations need the prepaid funding mode "reserve"',
      code: RESERVATION_ERROR.modeOff,
    })
  }
  return { account, settings }
}

const increaseReservationCommand: CommandHandler<BillingReservationIncreaseInput, IncreaseResult> = {
  id: 'billing.reservations.increase',
  async execute(rawInput, ctx) {
    const parsed = billingReservationIncreaseSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = getEm(ctx)
    const { account, settings } = await loadReserveAccount(em, scope, parsed.accountId)
    const graceOnShortfall = parsed.onShortfall === 'grace'
    const outcome = await withAccountLock(em, { tenantId: scope.tenantId, billAccountId: account.id }, async (tem) => {
      const result = await increaseReservation(tem, account, {
        amount: parsed.amount,
        reason: parsed.reason,
        idempotencyKey: parsed.idempotencyKey,
        allowShortfall: graceOnShortfall,
      })
      if (!graceOnShortfall) return { result, events: [] as DomainEvent[] }
      const decision = result.replayed
        ? { row: await findFunding(tem, { ...scope, billAccountId: account.id }), events: [] as DomainEvent[], outcome: 'unchanged' as const }
        : await graceOnShortIncrease(tem, account, settings, {
            idempotencyKey: parsed.idempotencyKey,
            graceFrom: parsed.graceFrom ?? todayIsoUtc(),
          })
      const graceUntil = decision.row?.graceUntil ? toIsoDate(decision.row.graceUntil) : null
      return {
        result: {
          ...result,
          funding: {
            state: decision.row?.state ?? null,
            graceUntil: decision.row?.state === 'grace' || decision.row?.state === 'lapsed' ? graceUntil : null,
            graceStarted: decision.outcome === 'grace_started',
          },
        },
        events: decision.events,
      }
    })
    // After the commit: a consumer never sees an uncommitted decision.
    await emitFundingEvents(outcome.events)
    if (!outcome.result.replayed) await clearAccountList(ctx, account, 'reservation.increase')
    return outcome.result
  },
}

const releaseReservationIncreaseCommand: CommandHandler<BillingReservationReleaseInput, IncreaseResult> = {
  id: 'billing.reservations.release_increase',
  async execute(rawInput, ctx) {
    const parsed = billingReservationReleaseSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = getEm(ctx)
    const { account } = await loadReserveAccount(em, scope, parsed.accountId)
    const outcome = await withAccountLock(em, { tenantId: scope.tenantId, billAccountId: account.id }, async (tem) => {
      const result = await releaseReservationIncrease(tem, account, parsed.idempotencyKey)
      const decision = result.replayed ? null : await endGraceOfReleasedIncrease(tem, account, parsed.idempotencyKey)
      return { result, events: decision?.events ?? [] }
    })
    await emitFundingEvents(outcome.events)
    if (!outcome.result.replayed) await clearAccountList(ctx, account, 'reservation.release')
    return outcome.result
  },
}

/**
 * An increase or release changes the shortfall and maybe the funding state,
 * both inputs of the account list filters (`hasShortfall`, `fundingState`,
 * `needsAttention`): clear the cached pages after the commit.
 */
export async function clearAccountList(ctx: CommandRuntimeContext, account: BillingAccount, reason: string): Promise<void> {
  await invalidateBillingListCache(
    ctx.container,
    BILLING_CACHE_RESOURCES.account,
    [{ id: account.id, tenantId: account.tenantId, organizationId: account.organizationId }],
    reason,
  )
}

registerCommand(increaseReservationCommand)
registerCommand(releaseReservationIncreaseCommand)

export { increaseReservationCommand, releaseReservationIncreaseCommand }
