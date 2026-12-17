import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BillingAccount, BillingPayment, BillingTopup } from '../data/entities'
import { billingWalletPaymentRecordSchema, type BillingWalletPaymentRecordInput } from '../data/validators'
import { emitBillingEvent } from '../events'
import { withAccountLock } from '../lib/accountLock'
import { applyAccountCredit, emptyEffects, fromCents, toCents, type AllocationEffects, type ArScope } from '../lib/allocation'
import { emitAllocationEffects } from '../lib/allocationEvents'
import { getBillingSettings, receiptTaxRate } from '../lib/billingSettings'
import {
  findReferencedPayment,
  isSameReferencedPayment,
  referenceConflictError,
  referencedSourceRef,
} from '../lib/paymentReference'
import { assertProcessingDateAllowed } from '../lib/processingDate'
import { captureTopup } from '../lib/topupCapture'
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache } from '../lib/crudListCache'
import { fundingModeOf } from '../lib/reservation'
import { closeDocumentOf } from '../lib/prepaidConfig'
import type { DomainEvent } from '../lib/balanceEvents'
import { toIsoDate } from '../lib/dateOnly'
import { emitFundingEvents, fundingAfterPayment, fundingBeforePayment } from '../lib/fundingState'

/**
 * `billing.wallet_payments.record` (spec 2026-12-10, UC-B5): one step for a
 * cash or digital payment on a prepaid account.
 *
 * Under the account lock and in one transaction it records the payment,
 * settles the account's open invoices oldest first, and credits the rest to
 * the wallet as a captured top-up. With an external reference it is
 * idempotent on (method, externalReference): the same reference with the
 * same data returns the original payment and writes nothing; with different
 * data it is refused. Without a reference every call records a new payment.
 *
 * Events fire after the commit, only for a new payment.
 *
 * Funded prepaid (`reserve` mode, spec 2026-12-10 UC-B3): `receivedAt` must
 * not be before the account's latest funding decision (rule 17); a payment
 * after `graceUntil` applies the due lapse first (rule 16); a payment in
 * grace that clears the shortfall restores the account (rule 14); a payment
 * on a lapsed account that leaves enough available funds for a full period
 * reactivates it with a new cycle day (rules 18 to 21, UC-B4). The funding
 * events go out after the commit with the payment's.
 */

export type WalletPaymentResult = {
  paymentId: string
  status: string
  topupId: string | null
  allocatedAmount: string
  creditedAmount: string
  replayed: boolean
  /** Funded prepaid (`reserve` mode): the funding state after this payment; absent in `off` mode, before the first decision, and on a replay. */
  funding?: {
    state: string
    graceUntil: string | null
    unfundedFrom: string | null
    /** UC-B4: set when this payment reactivated the account (rule 19). */
    reactivated?: { restoredOn: string; billCycleDay: string | null; nextBillDate: string }
    /** UC-B4 (rule 18): the account stays lapsed; what a payment must still bring to reactivate it. */
    amountNeeded?: string
  }
}

function getEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

function replayResult(payment: BillingPayment): WalletPaymentResult {
  const credited = payment.topupId ? toCents(payment.amount) - allocatedCentsOf(payment) : 0
  return {
    paymentId: payment.id,
    status: payment.status,
    topupId: payment.topupId ?? null,
    allocatedAmount: fromCents(allocatedCentsOf(payment)),
    creditedAmount: fromCents(credited),
    replayed: true,
  }
}

function allocatedCentsOf(payment: BillingPayment): number {
  const recorded = (payment.metadata as { allocated_amount?: string } | null | undefined)?.allocated_amount
  if (recorded !== undefined) return toCents(recorded)
  return toCents(payment.amount) - toCents(payment.unallocatedAmount)
}

async function unallocatedCents(em: EntityManager, scope: ArScope, paymentId: string): Promise<number> {
  const rows = (await em.execute(
    `SELECT unallocated_amount FROM billing_payments WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
    [paymentId, scope.tenantId, scope.organizationId],
  )) as unknown as Array<{ unallocated_amount: string }>
  return toCents(rows?.[0]?.unallocated_amount ?? '0')
}

type Written = {
  result: WalletPaymentResult
  effects: AllocationEffects
  fundingEvents: DomainEvent[]
}

const recordWalletPaymentCommand: CommandHandler<BillingWalletPaymentRecordInput, WalletPaymentResult> = {
  id: 'billing.wallet_payments.record',
  async execute(rawInput, ctx) {
    const parsed = billingWalletPaymentRecordSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: ArScope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const em = getEm(ctx)

    const account = await em.findOne(BillingAccount, { id: parsed.accountId, ...scope, deletedAt: null } as never)
    if (!account) throw new CrudHttpError(404, { error: 'Billing account not found', code: 'billing.payment.account_missing' })
    if (account.billingMode !== 'prepaid') {
      throw new CrudHttpError(409, { error: 'Only prepaid accounts take wallet payments', code: 'billing.payment.not_prepaid' })
    }
    if (account.currencyCode !== parsed.currencyCode) {
      throw new CrudHttpError(409, { error: 'Payment currency differs from the account', code: 'billing.payment.currency_mismatch' })
    }
    const settings = await getBillingSettings(em, scope)
    assertProcessingDateAllowed(parsed.receivedAt, settings)

    const amount = parsed.amount.toFixed(4)
    // Idempotency key only when the operator gave a reference.
    const referencedRef = parsed.externalReference ? referencedSourceRef(parsed.method, parsed.externalReference) : null
    const data = { amount, currencyCode: parsed.currencyCode, receivedAt: parsed.receivedAt, billAccountId: account.id }
    const taxRate = receiptTaxRate(settings)

    let written: Written | null
    try {
      written = await withAccountLock(em, { tenantId: scope.tenantId, billAccountId: account.id }, async (tem) => {
        // Checked under the lock, so two calls for the same account and
        // reference cannot both pass it.
        const existing = referencedRef ? await findReferencedPayment(tem, scope, referencedRef) : null
        if (existing) {
          if (!isSameReferencedPayment(existing, data)) throw referenceConflictError()
          return null
        }
        // Rules 17 and 16, before anything is written (reserve mode only).
        const reserveMode = fundingModeOf(settings) === 'reserve'
        const before = reserveMode ? await fundingBeforePayment(tem, account, parsed.receivedAt) : null
        const now = new Date()
        const payment = tem.create(BillingPayment, {
          ...scope,
          receivedAt: new Date(`${parsed.receivedAt}T00:00:00Z`),
          amount,
          currencyCode: parsed.currencyCode,
          reference: parsed.externalReference || null,
          payerName: parsed.payerName ?? null,
          source: 'manual',
          method: parsed.method,
          billAccountId: account.id,
          status: 'matched',
          unallocatedAmount: amount,
          // Unreferenced payments get a unique key, as manual payments do.
          sourceRef: referencedRef ?? `manual:${randomUUID()}`,
          metadata: parsed.note ? { note: parsed.note } : null,
          createdAt: now,
          updatedAt: now,
        })
        tem.persist(payment)
        await tem.flush()

        // 1. Open invoices first (oldest due first).
        const effects = await applyAccountCredit(tem, scope, { id: account.id, currencyCode: account.currencyCode }, {
          onlySources: [{ type: 'payment', id: payment.id }],
        })
        const restCents = await unallocatedCents(tem, scope, payment.id)
        const allocatedCents = toCents(amount) - restCents

        // 2. The rest funds the wallet, as a captured top-up.
        let topupId: string | null = null
        let status = restCents === 0 ? 'allocated' : 'matched'
        if (restCents > 0) {
          const topup = tem.create(BillingTopup, {
            ...scope,
            billAccountId: account.id,
            status: 'pending',
            amount: fromCents(restCents),
            currencyCode: account.currencyCode,
            providerKey: parsed.method,
            paymentId: payment.id,
            sourceRef: `topup-${payment.id}`,
            metadata: { billing_payment_id: payment.id, reference: parsed.externalReference || null },
            createdAt: now,
            updatedAt: now,
          } as never)
          tem.persist(topup)
          await tem.flush()
          await captureTopup(
            tem,
            {
              topup,
              account: { id: account.id, organizationId: account.organizationId, tenantId: account.tenantId, currencyCode: account.currencyCode },
              taxRate,
              gatewayTransactionId: parsed.externalReference || null,
              // Spec 2026-12-10 A2: in 'reserve' mode the capture refreshes the
              // reservation after the credit (this lock is re-entered there).
              fundingMode: fundingModeOf(settings),
              // UC-B1 (BD7): no receipt when the close invoice is the fiscal document.
              closeDocument: closeDocumentOf(settings),
              // UC-B3 / UC-B4: this command runs the funding hooks itself, once.
              funding: false,
            },
            ctx.container,
          )
          topupId = topup.id
          status = 'converted_to_topup'
          await tem.execute(
            `UPDATE billing_payments
                SET status = 'converted_to_topup', topup_id = ?, unallocated_amount = 0,
                    metadata = COALESCE(metadata, '{}'::jsonb) || ?::jsonb, updated_at = now()
              WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
            [topup.id, JSON.stringify({ allocated_amount: fromCents(allocatedCents) }), payment.id, scope.tenantId, scope.organizationId],
          )
        }
        // Rule 14: a payment in grace that clears the shortfall restores the
        // account; rules 18 to 21: one that covers a lapsed account reactivates it.
        const after = before ? await fundingAfterPayment(tem, account, before.row, parsed.receivedAt, settings) : null
        const fundingRow = after?.row ?? before?.row ?? null
        return {
          effects,
          fundingEvents: [...(before?.events ?? []), ...(after?.events ?? [])],
          result: {
            paymentId: payment.id,
            status,
            topupId,
            allocatedAmount: fromCents(allocatedCents),
            creditedAmount: fromCents(restCents),
            replayed: false,
            ...(fundingRow
              ? {
                  funding: {
                    state: fundingRow.state,
                    graceUntil: fundingRow.graceUntil ? toIsoDate(fundingRow.graceUntil) : null,
                    unfundedFrom: fundingRow.unfundedFrom ? toIsoDate(fundingRow.unfundedFrom) : null,
                    ...(after?.outcome === 'reactivated'
                      ? {
                          reactivated: {
                            restoredOn: toIsoDate(fundingRow.lastDecisionDate ?? parsed.receivedAt),
                            billCycleDay: account.billCycleDay ?? null,
                            nextBillDate: toIsoDate(account.nextBillDate),
                          },
                        }
                      : {}),
                    ...(after?.reactivation ? { amountNeeded: after.reactivation.amountNeeded } : {}),
                  },
                }
              : {}),
          },
        }
      })
    } catch (err) {
      // The same reference was recorded on another account at the same moment.
      if (err instanceof UniqueConstraintViolationException) throw referenceConflictError()
      throw err
    }

    if (!written) {
      // Only a referenced payment can be a replay.
      const original = referencedRef ? await findReferencedPayment(getEm(ctx), scope, referencedRef) : null
      if (!original) throw referenceConflictError()
      return replayResult(original)
    }

    const effects = written.effects ?? emptyEffects()
    // Committed: the account list shows balance due, funding state and
    // shortfall, and filters on them (spec 2026-12-15 B1).
    await invalidateBillingListCache(
      ctx.container,
      BILLING_CACHE_RESOURCES.account,
      [{ id: account.id, tenantId: scope.tenantId, organizationId: scope.organizationId }],
      'wallet_payments.record',
    )
    await emitBillingEvent('billing.payment.created', { ...scope, paymentId: written.result.paymentId, source: 'manual' })
    await emitAllocationEffects(scope, effects)
    if (written.result.topupId) {
      await emitBillingEvent('billing.payment.converted_to_topup', {
        ...scope,
        paymentId: written.result.paymentId,
        topupId: written.result.topupId,
        billAccountId: account.id,
      })
    }
    await emitFundingEvents(written.fundingEvents)
    return written.result
  },
}

registerCommand(recordWalletPaymentCommand)

export { recordWalletPaymentCommand }
