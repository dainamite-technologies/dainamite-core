import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingAccount, BillingTopup } from '../data/entities'
import { applyBalanceMovement } from './balanceLedger'
import { createTopupReceipt } from './topupReceipt'
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache, type CacheContainer } from './crudListCache'
import { withAccountLock } from './accountLock'
import { getPrepaidCloseDocument, getPrepaidFundingMode } from './prepaidConfig'
import { refreshReservation, refreshReservationById } from './reservation'
import type { DomainEvent } from './balanceEvents'
import { creditDecisionDate, findFunding, fundingAfterPayment, fundingBeforePayment } from './fundingState'
import { todayIsoUtc } from './processingDate'

/**
 * Idempotent top-up capture (SPEC-002 P2).
 *
 * On `payment_gateways.payment.captured` for a top-up, in ONE DB transaction:
 *   - credit the balance (atomic) + append a `type='topup'` transaction with a
 *     deterministic `source_ref = topup-{paymentId}` (so a re-fired capture can
 *     never double-credit),
 *   - create the paid VAT receipt as a billing document (`document_type = 'receipt'`),
 *   - transition the BillingTopup → captured, backfilling `transaction_id` +
 *     `receipt_invoice_id`.
 *
 * Re-firing on an already-captured top-up is a no-op (the gateway delivers
 * webhooks at-least-once).
 *
 * Funded prepaid (spec 2026-12-10, A2): in `prepaidFundingMode = 'reserve'`
 * the capture runs under the account lock and refreshes the open
 * reservation after the credit (`reserved = min(requirement, balance)`).
 * This covers every credit path: gateway capture, convert-to-top-up and the
 * wallet payment. In `off` mode the capture is exactly as before.
 *
 * Funding state (spec 2026-12-10, UC-B3 / UC-B4): in `reserve` mode a capture
 * is a payment for the funding rules too. Under the same lock it applies the
 * due lapse first (rule 16), then, after the credit, restores an account in
 * grace (rule 14) or reactivates a lapsed one (rules 18 to 21), dated with
 * `params.funding.date` (never before the latest decision). The decisions'
 * events come back in `fundingEvents`: the caller emits them after the
 * commit. The wallet payment runs these hooks itself (`funding: false`).
 *
 * Invoice at close (spec 2026-12-10, BD7 / UC-B1): with
 * `prepaidCloseDocument = 'invoice'` the close invoice is the only fiscal
 * document, so the capture writes NO receipt: the payment and its ledger
 * transaction are the record (the same money is never on two fiscal
 * documents). With `statement` the receipt is written as before.
 */

export type CaptureTopupAccount = {
  id: string
  organizationId: string
  tenantId: string
  currencyCode: string
}

export type CaptureTopupParams = {
  topup: BillingTopup
  account: CaptureTopupAccount
  /** VAT percent applied to the receipt. */
  taxRate: number
  /** Provider transaction id for the transaction metadata, if known. */
  gatewayTransactionId?: string | null
  /** The organization's `prepaidFundingMode` when the caller already read the settings; read here otherwise. */
  fundingMode?: 'off' | 'reserve'
  /**
   * The organization's effective close document (`closeDocumentOf`) when the
   * caller already read the settings; read here otherwise. `invoice` = no receipt.
   */
  closeDocument?: 'statement' | 'invoice'
  /**
   * Spec 2026-12-10 UC-B3 / UC-B4 (`reserve` mode): the funding hooks of a
   * payment. `date` (YYYY-MM-DD) dates the decision (default today, UTC);
   * `false` skips them (the wallet payment decides itself, under its lock).
   */
  funding?: { date?: string } | false
}

export type CaptureTopupResult = {
  status: 'captured' | 'already_captured'
  balanceAfter?: string
  transactionId?: string
  receiptInvoiceId?: string
  invoiceNumber?: string
  grossAmount?: string
  /** Funding events of this capture (`reserve` mode): emit them after the commit. */
  fundingEvents?: DomainEvent[]
}

export async function captureTopup(
  em: EntityManager,
  params: CaptureTopupParams,
  /** Clears the cached Top-ups and Transactions lists after the commit (`lib/crudListCache.ts`). */
  container?: CacheContainer | null,
): Promise<CaptureTopupResult> {
  const { topup, account } = params

  if (topup.status === 'captured') {
    return { status: 'already_captured' }
  }

  const settingsScope = { tenantId: account.tenantId, organizationId: account.organizationId }
  const fundingMode = params.fundingMode ?? (await getPrepaidFundingMode(em, settingsScope))
  const closeDocument = params.closeDocument ?? (await getPrepaidCloseDocument(em, settingsScope))
  const withReceipt = closeDocument !== 'invoice'
  const result =
    fundingMode === 'reserve'
      ? await withAccountLock(em, { tenantId: account.tenantId, billAccountId: account.id }, async (tem) => {
          if (params.funding === false) {
            const captured = await captureInTransaction(tem, params, withReceipt)
            if (captured.status === 'captured') {
              await refreshReservationById(tem, {
                tenantId: account.tenantId,
                organizationId: account.organizationId,
                billAccountId: account.id,
              })
            }
            return captured
          }
          return captureAsPayment(tem, params, withReceipt)
        })
      : await captureInTransaction(em, params, withReceipt)
  if (result.status === 'captured') {
    await invalidateBillingListCache(
      container,
      [BILLING_CACHE_RESOURCES.topup, BILLING_CACHE_RESOURCES.transaction],
      [{ id: topup.id, tenantId: account.tenantId, organizationId: account.organizationId }],
      'topup.captured',
    )
    // `reserve` mode: the credit refreshed the reservation and may have
    // restored or reactivated the account; the account list shows and
    // filters both (spec 2026-12-15 B1).
    if (fundingMode === 'reserve') {
      await invalidateBillingListCache(
        container,
        BILLING_CACHE_RESOURCES.account,
        [{ id: account.id, tenantId: account.tenantId, organizationId: account.organizationId }],
        'topup.captured',
      )
    }
  }
  return result
}

/**
 * `reserve` mode, under the account lock: the capture with the funding hooks
 * of a payment (rules 16, 14 and 18 to 21), like the wallet payment.
 */
async function captureAsPayment(tem: EntityManager, params: CaptureTopupParams, withReceipt: boolean): Promise<CaptureTopupResult> {
  const { account } = params
  const managed = await tem.findOne(BillingAccount, {
    id: account.id,
    tenantId: account.tenantId,
    organizationId: account.organizationId,
  } as never)
  if (!managed || managed.billingMode !== 'prepaid') {
    return captureInTransaction(tem, params, withReceipt)
  }
  const scope = { tenantId: account.tenantId, organizationId: account.organizationId, billAccountId: account.id }
  const requested = params.funding ? params.funding.date : undefined
  const date = creditDecisionDate(await findFunding(tem, scope), requested ?? todayIsoUtc())
  const before = await fundingBeforePayment(tem, managed, date, { strict: false })
  const captured = await captureInTransaction(tem, params, withReceipt)
  if (captured.status !== 'captured') return { ...captured, fundingEvents: before.events }
  await refreshReservation(tem, managed)
  const after = await fundingAfterPayment(tem, managed, before.row, date)
  return { ...captured, fundingEvents: [...before.events, ...after.events] }
}

function captureInTransaction(em: EntityManager, params: CaptureTopupParams, withReceipt: boolean): Promise<CaptureTopupResult> {
  const { topup, account } = params
  return em.transactional(async (tem) => {
    // 1. Atomic credit + paired transaction (idempotent on source_ref).
    const movement = await applyBalanceMovement(tem as EntityManager, {
      organizationId: account.organizationId,
      tenantId: account.tenantId,
      billAccountId: account.id,
      currencyCode: account.currencyCode,
      type: 'topup',
      amount: topup.amount,
      description: `Top-up — ${topup.providerKey}`,
      topupId: topup.id,
      sourceRef: `topup-${topup.paymentId}`,
      metadata: {
        provider_key: topup.providerKey,
        payment_id: topup.paymentId,
        gateway_transaction_id: params.gatewayTransactionId ?? topup.gatewayTransactionId ?? null,
      },
    })

    // A deduplicated credit means a PRIOR capture already committed (the
    // gateway delivers `payment.captured` at-least-once, and the stale
    // `status` check above can race a concurrent capture). Do NOT issue a
    // second fiscal receipt — return the existing capture's links.
    if (movement.deduplicated) {
      const prior = await tem.findOne(BillingTopup, { id: topup.id })
      return {
        status: 'already_captured' as const,
        balanceAfter: movement.balanceAfter,
        transactionId: prior?.transactionId ?? movement.transaction.id,
        receiptInvoiceId: prior?.receiptInvoiceId ?? undefined,
      }
    }

    // 2. Fiscal VAT receipt (posted+paid), unless the close invoice is the
    //    fiscal document (UC-B1).
    const receipt = withReceipt
      ? await createTopupReceipt(tem as EntityManager, {
          account,
          topupId: topup.id,
          paymentId: topup.paymentId,
          amount: topup.amount,
          taxRate: params.taxRate,
        })
      : null

    // 3. Transition the top-up.
    const managed = await tem.findOne(BillingTopup, { id: topup.id })
    const target = managed ?? topup
    target.status = 'captured'
    target.transactionId = movement.transaction.id
    target.receiptInvoiceId = receipt?.invoiceId ?? null
    target.updatedAt = new Date()
    await tem.flush()

    return {
      status: 'captured' as const,
      balanceAfter: movement.balanceAfter,
      transactionId: movement.transaction.id,
      ...(receipt
        ? { receiptInvoiceId: receipt.invoiceId, invoiceNumber: receipt.invoiceNumber, grossAmount: receipt.grossAmount }
        : {}),
    }
  })
}
