import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import {
  ensureOrganizationScope,
  ensureTenantScope,
} from '@open-mercato/shared/lib/commands/scope'
import {
  emitCrudSideEffects,
  requireId,
} from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { BillingAccount, BillingAccountBalance } from '../data/entities'
import { billingEntityIds } from '../data/entityIds'
import {
  billingAccountCreateSchema,
  billingAccountDeleteSchema,
  billingAccountUpdateSchema,
  type BillingAccountCreateInput,
  type BillingAccountDeleteInput,
  type BillingAccountUpdateInput,
} from '../data/validators'
import { ensureBalanceRow } from '../lib/balanceLedger'
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache } from '../lib/crudListCache'
import { formatMoney } from '../lib/money'
import { accountCycleSpec, resolveCreateCycle, resolveCycleUpdate } from '../lib/accountCycle'

/**
 * BillingAccount writes — create / update / soft-delete.
 *
 * Phase 1 keeps the command surface lean — no undo / snapshot / audit
 * log. Phase 4 (admin UI + posting flow) revisits to add operator-driven
 * undo. The patterns to add:
 *   - `prepare`: capture BEFORE snapshot for update / delete
 *   - `captureAfter`: capture AFTER snapshot
 *   - `buildLog`: emit a structured audit log entry
 *   - `undo`: restore from snapshots + reverse side effects
 * See `node_modules/@open-mercato/core/src/modules/customers/commands/people.ts`
 * for the canonical full-feature shape.
 */

const accountIndexer = { entityType: billingEntityIds.account } as const
const accountEvents = { module: 'billing', entity: 'account', persistent: true } as const

/**
 * Clears the cached account list pages after a write: the CPQ connector
 * creates accounts outside the accounts CRUD route (`lib/crudListCache.ts`).
 */
async function clearAccountListCache(
  ctx: CommandRuntimeContext,
  account: Pick<BillingAccount, 'id' | 'tenantId' | 'organizationId'>,
  reason: string,
): Promise<void> {
  await invalidateBillingListCache(
    ctx.container,
    BILLING_CACHE_RESOURCES.account,
    [{ id: account.id, tenantId: account.tenantId, organizationId: account.organizationId }],
    reason,
  )
}

function getEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

function getDataEngine(ctx: CommandRuntimeContext): DataEngine {
  return ctx.container.resolve('dataEngine') as DataEngine
}

// ─── Create ──────────────────────────────────────────────────────

const createAccountCommand: CommandHandler<BillingAccountCreateInput, { id: string }> = {
  id: 'billing.accounts.create',

  async execute(rawInput, ctx) {
    const parsed = billingAccountCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = getEm(ctx)
    const now = new Date()
    const billingMode = parsed.billingMode ?? 'postpaid'
    const { spec, nextBillDate } = resolveCreateCycle(
      {
        cycle: parsed.billCycle,
        interval: parsed.billCycleInterval,
        day: parsed.billCycleDay,
        nextBillDate: parsed.nextBillDate ?? null,
      },
      now,
    )
    const entity = em.create(BillingAccount, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      customerId: parsed.customerId,
      customerKind: parsed.customerKind,
      name: parsed.name,
      currencyCode: parsed.currencyCode,
      billCycle: spec.cycle,
      billCycleInterval: spec.interval,
      billCycleDay: spec.day,
      invoiceEmail: parsed.invoiceEmail,
      invoiceLanguage: parsed.invoiceLanguage,
      taxId: parsed.taxId ?? null,
      invoiceAddress: parsed.invoiceAddress as Record<string, unknown>,
      nextBillDate,
      lastBillDate: parsed.lastBillDate ?? null,
      billingMode,
      creditLimit:
        parsed.creditLimit !== undefined ? formatMoney(parsed.creditLimit) : '0',
      // Spec B: null = organization default terms.
      paymentTermsDays: parsed.paymentTermsDays ?? null,
      autoSendInvoice: parsed.autoSendInvoice ?? false,
      renewalGraceDays: parsed.renewalGraceDays ?? null,
      installationGraceDays: parsed.installationGraceDays ?? null,
      isActive: parsed.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(entity)
    await em.flush()

    // SPEC-002: a prepaid account gets its 1:1 balance row (starting at 0)
    // at create time, so the consume path never races a missing row.
    if (billingMode === 'prepaid') {
      await ensureBalanceRow(em, {
        organizationId: entity.organizationId,
        tenantId: entity.tenantId,
        billAccountId: entity.id,
        currencyCode: entity.currencyCode,
        lowBalanceThreshold:
          parsed.lowBalanceThreshold !== undefined && parsed.lowBalanceThreshold !== null
            ? formatMoney(parsed.lowBalanceThreshold)
            : null,
      })
    }

    await emitCrudSideEffects({
      dataEngine: getDataEngine(ctx),
      action: 'created',
      entity,
      identifiers: {
        id: entity.id,
        tenantId: entity.tenantId,
        organizationId: entity.organizationId,
      },
      indexer: accountIndexer,
      events: accountEvents,
    })
    await clearAccountListCache(ctx, entity, 'accounts.create')

    return { id: entity.id }
  },
}

// ─── Update ──────────────────────────────────────────────────────

const updateAccountCommand: CommandHandler<BillingAccountUpdateInput, { id: string }> = {
  id: 'billing.accounts.update',

  async execute(rawInput, ctx) {
    const parsed = billingAccountUpdateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = getEm(ctx)
    const record = await em.findOne(BillingAccount, {
      id: parsed.id,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      deletedAt: null,
    })
    if (!record) {
      throw new CrudHttpError(404, { error: 'Billing account not found' })
    }

    if (parsed.name !== undefined) record.name = parsed.name
    const cycleUpdate = resolveCycleUpdate(
      { ...accountCycleSpec(record), lastBillDate: record.lastBillDate ?? null },
      {
        cycle: parsed.billCycle,
        interval: parsed.billCycleInterval,
        day: parsed.billCycleDay,
        nextBillDate: parsed.nextBillDate ?? null,
      },
      new Date(),
    )
    if (!cycleUpdate.ok) {
      throw new CrudHttpError(400, {
        error: cycleUpdate.issue.message,
        code: 'billing.account.invalid_bill_cycle',
      })
    }
    record.billCycle = cycleUpdate.spec.cycle
    record.billCycleInterval = cycleUpdate.spec.interval
    record.billCycleDay = cycleUpdate.spec.day
    if (cycleUpdate.nextBillDate) record.nextBillDate = cycleUpdate.nextBillDate
    if (parsed.invoiceEmail !== undefined) record.invoiceEmail = parsed.invoiceEmail
    if (parsed.invoiceLanguage !== undefined) record.invoiceLanguage = parsed.invoiceLanguage
    if (parsed.taxId !== undefined) record.taxId = parsed.taxId
    if (parsed.invoiceAddress !== undefined) {
      record.invoiceAddress = parsed.invoiceAddress as Record<string, unknown>
    }
    if (parsed.lastBillDate !== undefined) record.lastBillDate = parsed.lastBillDate
    if (parsed.isActive !== undefined) record.isActive = parsed.isActive
    // SPEC-002: credit_limit is editable in both modes (billing_mode is not).
    if (parsed.creditLimit !== undefined) record.creditLimit = formatMoney(parsed.creditLimit)
    if (parsed.paymentTermsDays !== undefined) record.paymentTermsDays = parsed.paymentTermsDays
    if (parsed.autoSendInvoice !== undefined) record.autoSendInvoice = parsed.autoSendInvoice
    if (parsed.renewalGraceDays !== undefined) record.renewalGraceDays = parsed.renewalGraceDays
    if (parsed.installationGraceDays !== undefined) record.installationGraceDays = parsed.installationGraceDays

    record.updatedAt = new Date()

    // SPEC-002: edit the prepaid balance row's low-balance threshold when
    // supplied (null clears it back to the tenant config default). No-op for
    // postpaid accounts (they have no balance row).
    if (parsed.lowBalanceThreshold !== undefined && record.billingMode === 'prepaid') {
      const balanceRow = await em.findOne(BillingAccountBalance, {
        tenantId: parsed.tenantId,
        billAccountId: record.id,
      })
      if (balanceRow) {
        balanceRow.lowBalanceThreshold =
          parsed.lowBalanceThreshold === null
            ? null
            : formatMoney(parsed.lowBalanceThreshold)
        balanceRow.updatedAt = new Date()
      }
    }

    await em.flush()

    await emitCrudSideEffects({
      dataEngine: getDataEngine(ctx),
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        tenantId: record.tenantId,
        organizationId: record.organizationId,
      },
      indexer: accountIndexer,
      events: accountEvents,
    })
    await clearAccountListCache(ctx, record, 'accounts.update')

    return { id: record.id }
  },
}

// ─── Delete (soft) ───────────────────────────────────────────────

const deleteAccountCommand: CommandHandler<BillingAccountDeleteInput, { id: string }> = {
  id: 'billing.accounts.delete',

  async execute(rawInput, ctx) {
    const parsed = billingAccountDeleteSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const id = requireId(parsed)

    const em = getEm(ctx)
    const record = await em.findOne(BillingAccount, {
      id,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      deletedAt: null,
    })
    if (!record) {
      throw new CrudHttpError(404, { error: 'Billing account not found' })
    }

    record.deletedAt = new Date()
    record.updatedAt = record.deletedAt
    await em.flush()

    await emitCrudSideEffects({
      dataEngine: getDataEngine(ctx),
      action: 'deleted',
      entity: record,
      identifiers: {
        id: record.id,
        tenantId: record.tenantId,
        organizationId: record.organizationId,
      },
      indexer: accountIndexer,
      events: accountEvents,
    })
    await clearAccountListCache(ctx, record, 'accounts.delete')

    return { id: record.id }
  },
}

registerCommand(createAccountCommand)
registerCommand(updateAccountCommand)
registerCommand(deleteAccountCommand)

export {
  createAccountCommand,
  updateAccountCommand,
  deleteAccountCommand,
}
