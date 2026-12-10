import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { BillingPayment } from '../data/entities'
import { toCents } from './allocation'

/**
 * Referenced (idempotent) payments, spec 2026-12-10 UC-B5.
 *
 * A payment recorded with a `method` and an `externalReference` gets the
 * deterministic `source_ref` `ref:<method>:<externalReference>`. The existing
 * unique index `billing_payments_source_ref_uq` (tenant, organization,
 * source_ref) then makes the entry idempotent: the same reference recorded
 * again returns the original payment, and the same reference with different
 * data is refused.
 */

export type ReferencedPaymentScope = { tenantId: string; organizationId: string }

export type ReferencedPaymentData = {
  amount: string
  currencyCode: string
  receivedAt: string
  billAccountId: string | null
}

export const PAYMENT_REFERENCE_CONFLICT = 'billing.payment.reference_conflict'

export function referencedSourceRef(method: string, externalReference: string): string {
  return `ref:${method}:${externalReference}`
}

export async function findReferencedPayment(
  em: EntityManager,
  scope: ReferencedPaymentScope,
  sourceRef: string,
): Promise<BillingPayment | null> {
  return em.findOne(BillingPayment, { ...scope, sourceRef, deletedAt: null } as never)
}

function isoDay(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)
}

/** True when a stored payment carries the same money, date and account as the new entry. */
export function isSameReferencedPayment(existing: BillingPayment, incoming: ReferencedPaymentData): boolean {
  return (
    toCents(existing.amount) === toCents(incoming.amount) &&
    existing.currencyCode === incoming.currencyCode &&
    isoDay(existing.receivedAt) === incoming.receivedAt &&
    (existing.billAccountId ?? null) === incoming.billAccountId
  )
}

export function referenceConflictError(): CrudHttpError {
  return new CrudHttpError(409, {
    error: 'This payment reference is already recorded with different data',
    code: PAYMENT_REFERENCE_CONFLICT,
  })
}
