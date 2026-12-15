import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { billingFundingCheckSchema, type BillingFundingCheckInput } from '../data/validators'
import { runFundingCheck, type FundingCheckResult } from '../lib/fundingState'

/**
 * `billing.funding.check` (spec 2026-12-10, UC-B3, rule 15, BD9): the funding
 * check of the caller's organization on `asOfDate` (default today). Lapses
 * the accounts past their grace and still unfunded, restores the ones that
 * are funded again, decides pending activations. Idempotent; a no-op in
 * `off` mode. Events go out after each chunk commits (`runFundingCheck`).
 * The scheduled Bill Run runs the same check as its last step.
 */

function getEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

const fundingCheckCommand: CommandHandler<BillingFundingCheckInput, FundingCheckResult> = {
  id: 'billing.funding.check',
  async execute(rawInput, ctx) {
    const parsed = billingFundingCheckSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    return runFundingCheck(
      getEm(ctx),
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      { asOfDate: parsed.asOfDate, accountIds: parsed.accountIds, cache: ctx.container },
    )
  },
}

registerCommand(fundingCheckCommand)

export { fundingCheckCommand }
