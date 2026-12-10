import type { EntityManager } from '@mikro-orm/postgresql'
import { BillingTopup } from '../data/entities'
import { applyBalanceMovement } from './balanceLedger'
import { createTopupReceipt } from './topupReceipt'
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache, type CacheContainer } from './crudListCache'
import { withAccountLock } from './accountLock'
import { getPrepaidFundingMode } from './prepaidConfig'
import { refreshReservationById } from './reservation'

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
}

export type CaptureTopupResult = {
  status: 'captured' | 'already_captured'
  balanceAfter?: string
  transactionId?: string
  receiptInvoiceId?: string
  invoiceNumber?: string
  grossAmount?: string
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

  const fundingMode =
    params.fundingMode ?? (await getPrepaidFundingMode(em, { tenantId: account.tenantId, organizationId: account.organizationId }))
  const result =
    fundingMode === 'reserve'
      ? await withAccountLock(em, { tenantId: account.tenantId, billAccountId: account.id }, async (tem) => {
          const captured = await captureInTransaction(tem, params)
          if (captured.status === 'captured') {
            await refreshReservationById(tem, {
              tenantId: account.tenantId,
              organizationId: account.organizationId,
              billAccountId: account.id,
            })
          }
          return captured
        })
      : await captureInTransaction(em, params)
  if (result.status === 'captured') {
    await invalidateBillingListCache(
      container,
      [BILLING_CACHE_RESOURCES.topup, BILLING_CACHE_RESOURCES.transaction],
      [{ id: topup.id, tenantId: account.tenantId, organizationId: account.organizationId }],
      'topup.captured',
    )
  }
  return result
}

function captureInTransaction(em: EntityManager, params: CaptureTopupParams): Promise<CaptureTopupResult> {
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

    // 2. Fiscal VAT receipt (posted+paid).
    const receipt = await createTopupReceipt(tem as EntityManager, {
      account,
      topupId: topup.id,
      paymentId: topup.paymentId,
      amount: topup.amount,
      taxRate: params.taxRate,
    })

    // 3. Transition the top-up.
    const managed = await tem.findOne(BillingTopup, { id: topup.id })
    const target = managed ?? topup
    target.status = 'captured'
    target.transactionId = movement.transaction.id
    target.receiptInvoiceId = receipt.invoiceId
    target.updatedAt = new Date()
    await tem.flush()

    return {
      status: 'captured' as const,
      balanceAfter: movement.balanceAfter,
      transactionId: movement.transaction.id,
      receiptInvoiceId: receipt.invoiceId,
      invoiceNumber: receipt.invoiceNumber,
      grossAmount: receipt.grossAmount,
    }
  })
}
