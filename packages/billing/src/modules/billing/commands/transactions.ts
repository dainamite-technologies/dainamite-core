import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import {
  ensureOrganizationScope,
  ensureTenantScope,
} from '@open-mercato/shared/lib/commands/scope'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { BillingAccount, BillingAccountBalance } from '../data/entities'
import { billingEntityIds } from '../data/entityIds'
import {
  billingTransactionAdjustSchema,
  type BillingTransactionAdjustInput,
  type BalanceStatus,
} from '../data/validators'
import { applyBalanceMovement } from '../lib/balanceLedger'
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache } from '../lib/crudListCache'
import { buildBalanceCrossingEvents } from '../lib/balanceEvents'
import { computeBalanceStatus, resolveLowBalanceThreshold } from '../lib/balanceStatus'
import { formatMoney } from '../lib/money'
import {
  getLowBalanceThresholdDefault,
  getNearLimitBufferDefault,
  getPrepaidFundingMode,
} from '../lib/prepaidConfig'
import { withAccountLock } from '../lib/accountLock'
import { refreshReservation } from '../lib/reservation'
import { emitBillingEvent, type BillingEventId } from '../events'

/**
 * Manual balance adjustment (SPEC-002 P5).
 *
 * Operator-driven credit/debit (`type='adjustment'`) audited via `user_id`.
 * Non-fiscal by default — an adjustment moves already-taxed balance, so no
 * receipt is issued (Open Question #3; can be revisited per jurisdiction).
 * Goes through the same atomic ledger primitive as every other movement, so
 * the reconciliation invariant still holds.
 */

const transactionIndexer = { entityType: billingEntityIds.transaction } as const
const transactionEvents = { module: 'billing', entity: 'transaction', persistent: true } as const

function getEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

function getDataEngine(ctx: CommandRuntimeContext): DataEngine {
  return ctx.container.resolve('dataEngine') as DataEngine
}

export type AdjustResult = {
  transactionId: string
  balance: string
  balanceStatus: BalanceStatus
  deduplicated: boolean
}

const adjustTransactionCommand: CommandHandler<BillingTransactionAdjustInput, AdjustResult> = {
  id: 'billing.transactions.adjust',

  async execute(rawInput, ctx) {
    const parsed = billingTransactionAdjustSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = getEm(ctx)
    const account = await em.findOne(BillingAccount, {
      id: parsed.billAccountId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      deletedAt: null,
    })
    if (!account) {
      throw new CrudHttpError(404, { error: 'Billing account not found' })
    }
    if (account.billingMode !== 'prepaid') {
      throw new CrudHttpError(409, {
        error: 'Balance adjustments are only available on prepaid accounts',
        code: 'billing.account.not_prepaid',
      })
    }

    const balanceRow = await em.findOne(BillingAccountBalance, {
      tenantId: parsed.tenantId,
      billAccountId: account.id,
    })
    const threshold = resolveLowBalanceThreshold(
      balanceRow?.lowBalanceThreshold ?? null,
      await getLowBalanceThresholdDefault(em, { tenantId: account.tenantId, organizationId: account.organizationId }),
    )
    const nearLimitBuffer = await getNearLimitBufferDefault(em, { tenantId: account.tenantId, organizationId: account.organizationId })
    const userId = (ctx.auth?.sub as string | undefined) ?? null

    const movement = (tem: EntityManager, clampReservation: boolean) =>
      applyBalanceMovement(tem, {
        organizationId: parsed.organizationId,
        tenantId: parsed.tenantId,
        billAccountId: account.id,
        currencyCode: account.currencyCode,
        type: 'adjustment',
        amount: formatMoney(parsed.amount),
        description: parsed.description,
        sourceRef: parsed.sourceRef ?? null,
        userId,
        metadata: { manual: true },
        ...(clampReservation ? { clampReservation } : {}),
      })
    // Spec 2026-12-10 A2: in 'reserve' mode the adjustment runs under the
    // account lock; a debit clamps the reservation in its statement, a
    // credit refreshes it. 'off': the same transaction as before.
    const reserveMode =
      (await getPrepaidFundingMode(em, { tenantId: account.tenantId, organizationId: account.organizationId })) === 'reserve'
    const outcome = reserveMode
      ? await withAccountLock(em, { tenantId: parsed.tenantId, billAccountId: account.id }, async (tem) => {
          const moved = await movement(tem, true)
          if (!moved.deduplicated && parsed.amount > 0) await refreshReservation(tem, account)
          return moved
        })
      : await em.transactional(async (tem) => movement(tem as EntityManager, false))

    // Index the transaction + emit threshold-crossing events after commit.
    const created = outcome.transaction
    await emitCrudSideEffects({
      dataEngine: getDataEngine(ctx),
      action: 'created',
      entity: created,
      identifiers: {
        id: created.id,
        tenantId: created.tenantId,
        organizationId: created.organizationId,
      },
      indexer: transactionIndexer,
      events: transactionEvents,
    })
    // The adjust route's own cache key is `billing.transaction`; the
    // Transactions list is `billing.account.transaction` (`lib/crudListCache.ts`).
    if (!outcome.deduplicated) {
      await invalidateBillingListCache(
        ctx.container,
        BILLING_CACHE_RESOURCES.transaction,
        [{ id: created.id, tenantId: created.tenantId, organizationId: created.organizationId }],
        'transactions.adjust',
      )
      // 'reserve' mode: the adjustment moved the reservation, so the account
      // list's shortfall and its filters changed (spec 2026-12-15 B1).
      if (reserveMode) {
        await invalidateBillingListCache(
          ctx.container,
          BILLING_CACHE_RESOURCES.account,
          [{ id: account.id, tenantId: account.tenantId, organizationId: account.organizationId }],
          'transactions.adjust',
        )
      }
    }

    if (!outcome.deduplicated) {
      const events = buildBalanceCrossingEvents({
        scope: {
          billAccountId: account.id,
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
          currencyCode: account.currencyCode,
        },
        balanceBefore: outcome.balanceBefore,
        balanceAfter: outcome.balanceAfter,
        threshold,
        creditLimit: account.creditLimit ?? '0',
        nearLimitBuffer,
      })
      for (const ev of events) {
        await emitBillingEvent(ev.id as BillingEventId, ev.payload, { persistent: true })
      }
    }

    return {
      transactionId: created.id,
      balance: outcome.balanceAfter,
      balanceStatus: computeBalanceStatus(outcome.balanceAfter, threshold),
      deduplicated: outcome.deduplicated,
    }
  },
}

registerCommand(adjustTransactionCommand)

export { adjustTransactionCommand }
