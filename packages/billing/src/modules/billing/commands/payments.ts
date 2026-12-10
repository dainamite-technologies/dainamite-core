import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BillingAccount, BillingPayment, BillingTopup } from '../data/entities'
import {
  billingAllocationRemoveSchema,
  billingPaymentAllocateSchema,
  billingPaymentAssignSchema,
  billingPaymentConvertSchema,
  billingPaymentCreateSchema,
  billingPaymentIdSchema,
  billingPaymentImportSchema,
  billingPaymentImportProcessSchema,
  billingPaymentImportRetrySchema,
  type BillingAllocationRemoveInput,
  type BillingPaymentAllocateInput,
  type BillingPaymentAssignInput,
  type BillingPaymentConvertInput,
  type BillingPaymentCreateInput,
  type BillingPaymentIdInput,
  type BillingPaymentImportInput,
  type BillingPaymentImportProcessInput,
  type BillingPaymentImportRetryInput,
} from '../data/validators'
import { emitBillingEvent } from '../events'
import { withAccountLock } from '../lib/accountLock'
import {
  allocate,
  applyAccountCredit,
  emptyEffects,
  mergeEffects,
  toCents,
  unallocate,
  type AllocationEffects,
  type ArScope,
} from '../lib/allocation'
import { emitAllocationEffects } from '../lib/allocationEvents'
import { getBillingSettings, receiptTaxRate } from '../lib/billingSettings'
import { fundingModeOf } from '../lib/reservation'
import { emitFundingEvents } from '../lib/fundingState'
import { toIsoDate } from '../lib/dateOnly'
import {
  createPaymentImport,
  enqueuePaymentImport,
  failPaymentImport,
  PAYMENT_IMPORT_JOB_TYPE,
  processPaymentImport,
  requeueFailedImport,
  setPaymentImportProgressJob,
  type ImportSummary,
  type QueuedPaymentImport,
} from '../lib/paymentImport'
import { resolveProgressService } from '../lib/progressJob'
import { captureTopup } from '../lib/topupCapture'
import {
  findReferencedPayment,
  isSameReferencedPayment,
  referenceConflictError,
  referencedSourceRef,
} from '../lib/paymentReference'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { createHash } from 'node:crypto'

/**
 * Payment commands (Spec C). Every receivables change runs inside the
 * per-account lock (`withAccountLock`); events fire after commit.
 *
 * Reversals are explicit inverse commands, consistent with the rest of the
 * billing module (which does not use the framework undo log): allocate ↔
 * unallocate, assign ↔ unassign, ignore ↔ restore. Convert-to-top-up is
 * terminal (reverse through the prepaid adjustment flow, C-D3).
 */

function getEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

function userIdOf(ctx: CommandRuntimeContext): string | null {
  return (ctx.auth?.sub as string | undefined) ?? null
}

function scopeOf(input: { tenantId: string; organizationId: string }): ArScope {
  return { tenantId: input.tenantId, organizationId: input.organizationId }
}

async function loadPayment(em: EntityManager, scope: ArScope, paymentId: string): Promise<BillingPayment> {
  const payment = await em.findOne(BillingPayment, { id: paymentId, ...scope, deletedAt: null } as never)
  if (!payment) throw new CrudHttpError(404, { error: 'Payment not found', code: 'billing.payment.not_found' })
  return payment
}

async function loadAccount(em: EntityManager, scope: ArScope, billAccountId: string): Promise<BillingAccount> {
  const account = await em.findOne(BillingAccount, { id: billAccountId, ...scope, deletedAt: null } as never)
  if (!account) throw new CrudHttpError(404, { error: 'Billing account not found', code: 'billing.payment.account_missing' })
  return account
}

async function countActiveAllocations(em: EntityManager, scope: ArScope, paymentId: string): Promise<number> {
  const rows = (await em.execute(
    `SELECT COUNT(*)::int AS n FROM billing_allocations
      WHERE tenant_id = ? AND organization_id = ? AND source_type = 'payment' AND source_id = ? AND deleted_at IS NULL`,
    [scope.tenantId, scope.organizationId, paymentId],
  )) as unknown as Array<{ n: number }>
  return Number(rows?.[0]?.n ?? 0)
}

export type PaymentCommandResult = { paymentId: string; status: string; unallocatedAmount: string }

async function paymentResult(em: EntityManager, scope: ArScope, paymentId: string): Promise<PaymentCommandResult> {
  const rows = (await em.execute(
    `SELECT status, unallocated_amount FROM billing_payments WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
    [paymentId, scope.tenantId, scope.organizationId],
  )) as unknown as Array<{ status: string; unallocated_amount: string }>
  return { paymentId, status: rows?.[0]?.status ?? 'unmatched', unallocatedAmount: rows?.[0]?.unallocated_amount ?? '0' }
}

// ─── Import ──────────────────────────────────────────────────────

export type PaymentImportQueuedResult = QueuedPaymentImport & { ok: true }

/**
 * Upload side (perf spec 2026-12-08, Phase 3b): parses the file, stores the
 * batch as `queued`, opens a progress job and enqueues the processing. The
 * route answers 202 with `{ importId, progressJobId }`. `enqueue: false`
 * (seeds, scripts) stores the batch only; the caller then runs
 * `billing.payments.import_process` itself.
 */
const importPaymentsCommand: CommandHandler<BillingPaymentImportInput, PaymentImportQueuedResult> = {
  id: 'billing.payments.import',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentImportSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    const userId = userIdOf(ctx)
    const queued = await createPaymentImport(em, { scope, fileName: parsed.fileName, content: parsed.content, userId })
    if (parsed.enqueue === false) return { ok: true, ...queued }
    return queueImportProcessing(ctx, em, scope, queued, userId)
  },
}

/**
 * Opens the batch's progress job and enqueues its processing. When either
 * step fails (queue or progress store unavailable) the batch and the job end
 * `failed` (the file stays, so the operator can retry; a batch left `queued`
 * with no job could never be retried) and the call answers 503.
 */
async function queueImportProcessing(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  scope: ArScope,
  queued: QueuedPaymentImport,
  userId: string | null,
): Promise<PaymentImportQueuedResult> {
  const progress = resolveProgressService(ctx.container)
  const progressCtx = { ...scope, userId }
  let progressJobId: string | null = null
  try {
    if (progress) {
      const job = await progress.createJob(
        {
          jobType: PAYMENT_IMPORT_JOB_TYPE,
          name: `Payment import: ${queued.fileName}`.slice(0, 255),
          description: `${queued.rowCount} rows`,
          cancellable: false,
          meta: { importId: queued.importId },
        },
        progressCtx,
      )
      progressJobId = job.id
      await setPaymentImportProgressJob(em, scope, queued.importId, progressJobId)
    }
    await enqueuePaymentImport({ importId: queued.importId, progressJobId, ...scope, userId })
  } catch (err) {
    console.error('[billing.payments.import] could not queue the import', queued.importId, err)
    await failPaymentImport(em, scope, queued.importId, 'The import could not be queued')
    if (progress && progressJobId) await progress.failJob(progressJobId, { errorMessage: 'The import could not be queued' }, progressCtx)
    throw new CrudHttpError(503, { error: 'The import could not be queued, try again', code: 'billing.payment_import.queue_unavailable' })
  }
  return { ok: true, ...queued, progressJobId }
}

/**
 * Operator retry of a failed import (perf spec 2026-12-08, follow-up): the
 * batch goes back to `queued` with a new progress job and is processed again
 * by the worker, resuming where it stopped. Only a failed batch whose file is
 * still stored can be retried (`requeueFailedImport`).
 */
const retryPaymentImportCommand: CommandHandler<BillingPaymentImportRetryInput, PaymentImportQueuedResult> = {
  id: 'billing.payments.import_retry',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentImportRetrySchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    const queued = await requeueFailedImport(em, scope, parsed.importId)
    return queueImportProcessing(ctx, em, scope, queued, userIdOf(ctx))
  },
}

export type PaymentImportProcessResult =
  | (ImportSummary & { status: 'completed' })
  | { importId: string; status: 'skipped' }

/**
 * Worker side: processes one queued batch (resume-safe, idempotent), drives
 * its progress job, and emits the payment, allocation and import events after
 * everything committed. A failure marks the batch and the job `failed` and
 * rethrows, so the queue retry resumes it.
 */
const processPaymentImportCommand: CommandHandler<BillingPaymentImportProcessInput, PaymentImportProcessResult> = {
  id: 'billing.payments.import_process',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentImportProcessSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const progress = resolveProgressService(ctx.container)
    const progressCtx = { ...scope, userId: userIdOf(ctx) }
    let jobId: string | null = null
    try {
      const result = await processPaymentImport(getEm(ctx), {
        scope,
        importId: parsed.importId,
        onStart: async ({ progressJobId }) => {
          jobId = progressJobId
          if (progress && jobId) await progress.startJob(jobId, progressCtx)
        },
        onProgress: async (done, total) => {
          if (!progress || !jobId || total <= 0) return
          await progress.updateProgress(jobId, { processedCount: done, totalCount: total }, progressCtx)
        },
      })
      if (!result) return { importId: parsed.importId, status: 'skipped' }
      for (const paymentId of result.paymentIds) await emitBillingEvent('billing.payment.created', { ...scope, paymentId, source: 'csv' })
      await emitAllocationEffects(scope, result.effects)
      await emitBillingEvent('billing.payment_import.completed', { ...scope, importId: result.summary.importId, counts: result.summary.counts })
      if (progress && jobId) await progress.completeJob(jobId, { resultSummary: { counts: result.summary.counts } }, progressCtx)
      return { ...result.summary, status: 'completed' }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Payment import failed'
      await failPaymentImport(getEm(ctx), scope, parsed.importId, message)
      if (progress && jobId) await progress.failJob(jobId, { errorMessage: message.slice(0, 2000) }, progressCtx)
      throw err
    }
  },
}

// ─── Manual entry ────────────────────────────────────────────────

const createPaymentCommand: CommandHandler<BillingPaymentCreateInput, PaymentCommandResult> = {
  id: 'billing.payments.create',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    if (parsed.billAccountId) {
      const account = await loadAccount(em, scope, parsed.billAccountId)
      if (account.currencyCode !== parsed.currencyCode) {
        throw new CrudHttpError(409, { error: 'Payment currency differs from the account', code: 'billing.payment.currency_mismatch' })
      }
    }
    const amount = parsed.amount.toFixed(4)
    const now = new Date()
    // Spec 2026-12-10 UC-B5: a referenced entry is idempotent. The same
    // reference with the same data returns the original payment and changes
    // nothing; with different data it is refused.
    const referenced =
      parsed.method && parsed.externalReference
        ? {
            sourceRef: referencedSourceRef(parsed.method, parsed.externalReference),
            data: { amount, currencyCode: parsed.currencyCode, receivedAt: parsed.receivedAt, billAccountId: parsed.billAccountId ?? null },
          }
        : null
    if (referenced) {
      const existing = await findReferencedPayment(em, scope, referenced.sourceRef)
      if (existing) {
        if (!isSameReferencedPayment(existing, referenced.data)) throw referenceConflictError()
        return paymentResult(em, scope, existing.id)
      }
    }
    const payment = em.create(BillingPayment, {
      ...scope,
      receivedAt: new Date(`${parsed.receivedAt}T00:00:00Z`),
      amount,
      currencyCode: parsed.currencyCode,
      reference: parsed.reference ?? parsed.externalReference ?? null,
      payerName: parsed.payerName ?? null,
      payerAccount: parsed.payerAccount ?? null,
      source: 'manual',
      method: parsed.method ?? null,
      billAccountId: parsed.billAccountId ?? null,
      status: parsed.billAccountId ? 'matched' : 'unmatched',
      unallocatedAmount: amount,
      matchReason: parsed.billAccountId ? null : 'manual',
      sourceRef:
        referenced?.sourceRef ??
        `manual:${createHash('sha256').update(`${scope.tenantId}|${now.toISOString()}|${Math.random()}`).digest('hex')}`,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(payment)
    try {
      await em.flush()
    } catch (err) {
      // Two requests with the same reference raced past the check above: the
      // unique index kept one. Answer as if this call had come second.
      if (!referenced || !(err instanceof UniqueConstraintViolationException)) throw err
      const winnerEm = getEm(ctx)
      const winner = await findReferencedPayment(winnerEm, scope, referenced.sourceRef)
      if (!winner || !isSameReferencedPayment(winner, referenced.data)) throw referenceConflictError()
      return paymentResult(winnerEm, scope, winner.id)
    }
    let effects = emptyEffects()
    if (parsed.billAccountId) {
      effects = await withAccountLock(em, { tenantId: scope.tenantId, billAccountId: parsed.billAccountId }, (tem) =>
        applyAccountCredit(tem, scope, { id: parsed.billAccountId!, currencyCode: parsed.currencyCode }, {
          onlySources: [{ type: 'payment', id: payment.id }],
        }),
      )
    }
    await emitBillingEvent('billing.payment.created', { ...scope, paymentId: payment.id, source: 'manual' })
    await emitAllocationEffects(scope, effects)
    return paymentResult(em, scope, payment.id)
  },
}

// ─── Assign / unassign ───────────────────────────────────────────

const assignPaymentCommand: CommandHandler<BillingPaymentAssignInput, PaymentCommandResult> = {
  id: 'billing.payments.assign',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentAssignSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    const [payment, account] = await Promise.all([
      loadPayment(em, scope, parsed.paymentId),
      loadAccount(em, scope, parsed.billAccountId),
    ])
    if (payment.status !== 'unmatched') {
      throw new CrudHttpError(409, { error: 'Only unmatched payments can be assigned', code: 'billing.payment.not_unmatched' })
    }
    if (account.billingMode === 'prepaid') {
      throw new CrudHttpError(409, {
        error: 'Prepaid accounts take payments as top-ups — use "Convert to top-up"',
        code: 'billing.payment.prepaid_account',
      })
    }
    if (account.currencyCode !== payment.currencyCode) {
      throw new CrudHttpError(409, { error: 'Payment currency differs from the account', code: 'billing.payment.currency_mismatch' })
    }
    const effects = await withAccountLock(em, { tenantId: scope.tenantId, billAccountId: account.id }, async (tem) => {
      await tem.execute(
        `UPDATE billing_payments SET bill_account_id = ?, status = 'matched', match_reason = 'manual', updated_at = now()
          WHERE id = ? AND tenant_id = ? AND organization_id = ? AND status = 'unmatched'`,
        [account.id, payment.id, scope.tenantId, scope.organizationId],
      )
      return applyAccountCredit(tem, scope, { id: account.id, currencyCode: account.currencyCode }, {
        onlySources: [{ type: 'payment', id: payment.id }],
      })
    })
    await emitAllocationEffects(scope, effects)
    return paymentResult(em, scope, payment.id)
  },
}

const unassignPaymentCommand: CommandHandler<BillingPaymentIdInput, PaymentCommandResult> = {
  id: 'billing.payments.unassign',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentIdSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    const payment = await loadPayment(em, scope, parsed.paymentId)
    if (payment.status !== 'matched' || !payment.billAccountId) {
      throw new CrudHttpError(409, { error: 'Only fully unallocated matched payments can be unassigned', code: 'billing.payment.not_matched' })
    }
    if ((await countActiveAllocations(em, scope, payment.id)) > 0) {
      throw new CrudHttpError(409, { error: 'Un-allocate the payment first', code: 'billing.payment.has_allocations' })
    }
    await em.execute(
      `UPDATE billing_payments SET bill_account_id = NULL, status = 'unmatched', match_reason = 'manual', updated_at = now()
        WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
      [payment.id, scope.tenantId, scope.organizationId],
    )
    return paymentResult(em, scope, payment.id)
  },
}

// ─── Allocate / unallocate ───────────────────────────────────────

const allocatePaymentCommand: CommandHandler<BillingPaymentAllocateInput, PaymentCommandResult> = {
  id: 'billing.payments.allocate',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentAllocateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    const payment = await loadPayment(em, scope, parsed.paymentId)
    if (!payment.billAccountId) {
      throw new CrudHttpError(409, { error: 'Assign the payment to an account first', code: 'billing.payment.unassigned' })
    }
    const effects = await withAccountLock(em, { tenantId: scope.tenantId, billAccountId: payment.billAccountId }, async (tem) => {
      const all = emptyEffects()
      for (const entry of parsed.allocations) {
        mergeEffects(
          all,
          await allocate(tem, scope, {
            source: { type: 'payment', id: payment.id },
            invoiceId: entry.invoiceId,
            amountCents: toCents(entry.amount),
            by: 'user',
            userId: userIdOf(ctx),
          }),
        )
      }
      return all
    })
    await emitAllocationEffects(scope, effects)
    return paymentResult(em, scope, payment.id)
  },
}

/** Source-agnostic: removes a payment OR credit memo allocation (Spec D P-D10). */
const unallocateCommand: CommandHandler<BillingAllocationRemoveInput, { allocationId: string; effects: AllocationEffects }> = {
  id: 'billing.payments.unallocate',
  async execute(rawInput, ctx) {
    const parsed = billingAllocationRemoveSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    const rows = (await em.execute(
      `SELECT bill_account_id FROM billing_allocations
        WHERE id = ? AND tenant_id = ? AND organization_id = ? AND deleted_at IS NULL`,
      [parsed.allocationId, scope.tenantId, scope.organizationId],
    )) as unknown as Array<{ bill_account_id: string }>
    const billAccountId = rows?.[0]?.bill_account_id
    if (!billAccountId) throw new CrudHttpError(404, { error: 'Allocation not found', code: 'billing.allocation.not_found' })
    // Spec 2026-12-10 UC-B1: the wallet money of a close invoice already left
    // the wallet; removing its allocation would reopen the invoice and lose it.
    // (`unallocate` skips such rows too.)
    const wallet = (await em.execute(
      `SELECT source_type FROM billing_allocations
        WHERE id = ? AND tenant_id = ? AND organization_id = ? AND source_type = 'wallet'`,
      [parsed.allocationId, scope.tenantId, scope.organizationId],
    )) as unknown as Array<{ source_type: string }>
    if (wallet?.length) {
      throw new CrudHttpError(409, {
        error: 'The wallet settlement of a close invoice cannot be removed',
        code: 'billing.allocation.wallet_settlement',
      })
    }
    const effects = await withAccountLock(em, { tenantId: scope.tenantId, billAccountId }, (tem) =>
      unallocate(tem, scope, { allocationId: parsed.allocationId, userId: userIdOf(ctx) }),
    )
    await emitAllocationEffects(scope, effects)
    return { allocationId: parsed.allocationId, effects }
  },
}

// ─── Ignore / restore ────────────────────────────────────────────

const ignorePaymentCommand: CommandHandler<BillingPaymentIdInput, PaymentCommandResult> = {
  id: 'billing.payments.ignore',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentIdSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    const payment = await loadPayment(em, scope, parsed.paymentId)
    if (!['unmatched', 'matched'].includes(payment.status) || (await countActiveAllocations(em, scope, payment.id)) > 0) {
      throw new CrudHttpError(409, { error: 'Only unallocated payments can be ignored', code: 'billing.payment.has_allocations' })
    }
    await em.execute(
      `UPDATE billing_payments SET status = 'ignored', metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('ignored_from', ?::text), updated_at = now()
        WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
      [payment.status, payment.id, scope.tenantId, scope.organizationId],
    )
    return paymentResult(em, scope, payment.id)
  },
}

const restorePaymentCommand: CommandHandler<BillingPaymentIdInput, PaymentCommandResult> = {
  id: 'billing.payments.restore',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentIdSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    const payment = await loadPayment(em, scope, parsed.paymentId)
    if (payment.status !== 'ignored') {
      throw new CrudHttpError(409, { error: 'Only ignored payments can be restored', code: 'billing.payment.not_ignored' })
    }
    const status = payment.billAccountId ? 'matched' : 'unmatched'
    let effects = emptyEffects()
    if (payment.billAccountId) {
      const account = await loadAccount(em, scope, payment.billAccountId)
      effects = await withAccountLock(em, { tenantId: scope.tenantId, billAccountId: account.id }, async (tem) => {
        await tem.execute(`UPDATE billing_payments SET status = ?, updated_at = now() WHERE id = ?`, [status, payment.id])
        return applyAccountCredit(tem, scope, { id: account.id, currencyCode: account.currencyCode }, {
          onlySources: [{ type: 'payment', id: payment.id }],
        })
      })
    } else {
      await em.execute(`UPDATE billing_payments SET status = ?, updated_at = now() WHERE id = ?`, [status, payment.id])
    }
    await emitAllocationEffects(scope, effects)
    return paymentResult(em, scope, payment.id)
  },
}

// ─── Convert to top-up (C-D3) ────────────────────────────────────

const convertToTopupCommand: CommandHandler<BillingPaymentConvertInput, PaymentCommandResult & { topupId: string }> = {
  id: 'billing.payments.convert_to_topup',
  async execute(rawInput, ctx) {
    const parsed = billingPaymentConvertSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope = scopeOf(parsed)
    const em = getEm(ctx)
    const [payment, account] = await Promise.all([
      loadPayment(em, scope, parsed.paymentId),
      loadAccount(em, scope, parsed.billAccountId),
    ])
    if (account.billingMode !== 'prepaid') {
      throw new CrudHttpError(409, { error: 'Only prepaid accounts take top-ups', code: 'billing.payment.not_prepaid' })
    }
    if (account.currencyCode !== payment.currencyCode) {
      throw new CrudHttpError(409, { error: 'Payment currency differs from the account', code: 'billing.payment.currency_mismatch' })
    }
    const sourceRef = `topup-${payment.id}`
    if (payment.status === 'converted_to_topup' && payment.topupId) {
      return { ...(await paymentResult(em, scope, payment.id)), topupId: payment.topupId }
    }
    if (payment.status !== 'unmatched' || toCents(payment.unallocatedAmount) !== toCents(payment.amount)) {
      throw new CrudHttpError(409, { error: 'Only unmatched, unallocated payments can be converted', code: 'billing.payment.not_convertible' })
    }
    let topup = await em.findOne(BillingTopup, { ...scope, sourceRef } as never)
    if (!topup) {
      const now = new Date()
      topup = em.create(BillingTopup, {
        ...scope,
        billAccountId: account.id,
        status: 'pending',
        amount: payment.amount,
        currencyCode: payment.currencyCode,
        providerKey: 'bank_transfer',
        paymentId: payment.id,
        sourceRef,
        metadata: { billing_payment_id: payment.id, reference: payment.reference ?? null },
        createdAt: now,
        updatedAt: now,
      } as never)
      em.persist(topup)
      await em.flush()
    }
    const settings = await getBillingSettings(em, scope)
    const captured = await captureTopup(em, {
      topup,
      account: { id: account.id, organizationId: account.organizationId, tenantId: account.tenantId, currencyCode: account.currencyCode },
      taxRate: receiptTaxRate(settings),
      gatewayTransactionId: payment.reference ?? null,
      // Spec 2026-12-10 A2: 'reserve' mode refreshes the reservation under the account lock.
      fundingMode: fundingModeOf(settings),
      // UC-B3 / UC-B4: the converted payment is a payment for the funding
      // rules (restore in grace, reactivation when lapsed), dated when received.
      funding: payment.receivedAt ? { date: toIsoDate(payment.receivedAt) } : {},
    }, ctx.container)
    await em.execute(
      `UPDATE billing_payments
          SET status = 'converted_to_topup', bill_account_id = ?, topup_id = ?, unallocated_amount = 0, updated_at = now()
        WHERE id = ? AND tenant_id = ? AND organization_id = ?`,
      [account.id, topup.id, payment.id, scope.tenantId, scope.organizationId],
    )
    await emitBillingEvent('billing.payment.converted_to_topup', { ...scope, paymentId: payment.id, topupId: topup.id, billAccountId: account.id })
    // After the capture commit (UC-B3 / UC-B4), once per transition.
    await emitFundingEvents(captured.fundingEvents ?? [])
    return { ...(await paymentResult(em, scope, payment.id)), topupId: topup.id }
  },
}

registerCommand(importPaymentsCommand)
registerCommand(processPaymentImportCommand)
registerCommand(retryPaymentImportCommand)
registerCommand(createPaymentCommand)
registerCommand(assignPaymentCommand)
registerCommand(unassignPaymentCommand)
registerCommand(allocatePaymentCommand)
registerCommand(unallocateCommand)
registerCommand(ignorePaymentCommand)
registerCommand(restorePaymentCommand)
registerCommand(convertToTopupCommand)

export {
  importPaymentsCommand,
  processPaymentImportCommand,
  retryPaymentImportCommand,
  createPaymentCommand,
  assignPaymentCommand,
  unassignPaymentCommand,
  allocatePaymentCommand,
  unallocateCommand,
  ignorePaymentCommand,
  restorePaymentCommand,
  convertToTopupCommand,
}
