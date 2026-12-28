import type { EntityManager } from '@mikro-orm/postgresql'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import type { CommandHandler } from '@open-mercato/shared/lib/commands/types'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BillingAccount } from '../data/entities'
import { billingEntityIds } from '../data/entityIds'
import { billingModifyGraceSchema, type BillingModifyGraceInput } from '../data/validators'
import { withAccountLock } from '../lib/accountLock'
import { toIsoDate } from '../lib/dateOnly'
import { emitFundingEvents, findFunding, type FundingOutcome, type FundingStateName } from '../lib/fundingState'
import { modifyCurrentGrace } from '../lib/modifyGrace'
import { RESERVATION_ERROR } from '../lib/reservation'
import { clearAccountList, loadReserveAccount } from './reservations'

export type ModifyGraceResult = {
  state: FundingStateName | null
  graceUntil: string | null
  renewalGraceDays: number | null
  outcome: FundingOutcome
}

/**
 * `billing.accounts.modify_grace` (Walix iteration 5, item 3): one operator
 * step for both graces of a funded prepaid account, the running one (its last
 * day) and the one of the following periods (the account's renewal grace
 * days, the same value the account form edits). Both or neither, in one
 * transaction under the account lock; events after the commit.
 */
const modifyGraceCommand: CommandHandler<BillingModifyGraceInput, ModifyGraceResult> = {
  id: 'billing.accounts.modify_grace',
  async execute(rawInput, ctx) {
    const parsed = billingModifyGraceSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await loadReserveAccount(em, scope, parsed.accountId)

    const outcome = await withAccountLock(em, { tenantId: scope.tenantId, billAccountId: parsed.accountId }, async (tem) => {
      const account = (await tem.findOne(
        BillingAccount,
        { id: parsed.accountId, ...scope, deletedAt: null } as never,
        { refresh: true } as never,
      )) as BillingAccount | null
      if (!account) {
        throw new CrudHttpError(404, { error: 'Billing account not found', code: RESERVATION_ERROR.accountMissing })
      }
      const decision = parsed.graceUntil
        ? await modifyCurrentGrace(tem, account, {
            graceUntil: parsed.graceUntil,
            expectedGraceUntil: parsed.expectedGraceUntil,
            confirmLapse: parsed.confirmLapse,
            userId: ctx.auth?.sub ?? null,
          })
        : { row: await findFunding(tem, { ...scope, billAccountId: account.id }), events: [], outcome: 'unchanged' as const }
      const accountChanged =
        parsed.renewalGraceDays !== undefined && parsed.renewalGraceDays !== (account.renewalGraceDays ?? null)
      if (accountChanged) {
        account.renewalGraceDays = parsed.renewalGraceDays
        account.updatedAt = new Date()
        await tem.flush()
      }
      return { account, decision, accountChanged }
    })

    const { account, decision, accountChanged } = outcome
    await emitFundingEvents(decision.events)
    if (accountChanged) {
      await emitCrudSideEffects({
        dataEngine: ctx.container.resolve('dataEngine') as DataEngine,
        action: 'updated',
        entity: account,
        identifiers: { id: account.id, tenantId: account.tenantId, organizationId: account.organizationId },
        indexer: { entityType: billingEntityIds.account },
        events: { module: 'billing', entity: 'account', persistent: true },
      })
    }
    if (accountChanged || decision.outcome !== 'unchanged') await clearAccountList(ctx, account, 'funding.modify_grace')

    const { row } = decision
    return {
      state: row?.state ?? null,
      graceUntil: row?.graceUntil && (row.state === 'grace' || row.state === 'lapsed') ? toIsoDate(row.graceUntil) : null,
      renewalGraceDays: account.renewalGraceDays ?? null,
      outcome: decision.outcome,
    }
  },
}

registerCommand(modifyGraceCommand)

export { modifyGraceCommand }
