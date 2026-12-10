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
 *     changes. Idempotent on `idempotencyKey`.
 *   - `billing.reservations.release_increase`: undoes that increase once
 *     (for a caller whose own transaction failed).
 *
 * Both run in one transaction under the account lock, so two increases on
 * one account are serialized: together they can never reserve more than
 * the wallet holds.
 */

function getEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

async function loadReserveAccount(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  accountId: string,
): Promise<BillingAccount> {
  const account = await em.findOne(BillingAccount, { id: accountId, ...scope, deletedAt: null } as never)
  if (!account) {
    throw new CrudHttpError(404, { error: 'Billing account not found', code: RESERVATION_ERROR.accountMissing })
  }
  if (account.billingMode !== 'prepaid') {
    throw new CrudHttpError(409, { error: 'Only prepaid accounts hold a reservation', code: RESERVATION_ERROR.notPrepaid })
  }
  if (fundingModeOf(await getBillingSettings(em, scope)) !== 'reserve') {
    throw new CrudHttpError(409, {
      error: 'Wallet reservations need the prepaid funding mode "reserve"',
      code: RESERVATION_ERROR.modeOff,
    })
  }
  return account
}

const increaseReservationCommand: CommandHandler<BillingReservationIncreaseInput, IncreaseResult> = {
  id: 'billing.reservations.increase',
  async execute(rawInput, ctx) {
    const parsed = billingReservationIncreaseSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = getEm(ctx)
    const account = await loadReserveAccount(em, scope, parsed.accountId)
    return withAccountLock(em, { tenantId: scope.tenantId, billAccountId: account.id }, (tem) =>
      increaseReservation(tem, account, {
        amount: parsed.amount,
        reason: parsed.reason,
        idempotencyKey: parsed.idempotencyKey,
      }),
    )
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
    const account = await loadReserveAccount(em, scope, parsed.accountId)
    return withAccountLock(em, { tenantId: scope.tenantId, billAccountId: account.id }, (tem) =>
      releaseReservationIncrease(tem, account, parsed.idempotencyKey),
    )
  },
}

registerCommand(increaseReservationCommand)
registerCommand(releaseReservationIncreaseCommand)

export { increaseReservationCommand, releaseReservationIncreaseCommand }
