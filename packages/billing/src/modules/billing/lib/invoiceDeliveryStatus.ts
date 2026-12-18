/**
 * Email delivery state of a billing document, read from the
 * `billing_invoices.delivery_status` column: the rollup of the append-only
 * `metadata.deliveries` log, written by `appendDelivery` (Spec B):
 *
 *   - `sent`: at least one attempt was accepted by the email provider
 *     (a later failed resend does not undo it, the customer has the document);
 *   - `failed`: every attempt failed (the reason is in the log);
 *   - `not_sent`: a posted, real document with no attempt yet;
 *   - `null`: not applicable, drafts, test-run documents and top-up receipts
 *     are never emailed (auto-send skips receipts, the detail has no Send).
 *
 * `sent` means "accepted by the provider", not "delivered to the inbox":
 * bounces arrive later and are not tracked yet.
 *
 * Pure SQL fragments without placeholders, so they can be spliced into the
 * hand-written list query without shifting its parameter order. The filter
 * is served by `billing_invoices_delivery_idx`.
 */

export const INVOICE_DELIVERY_STATES = ['not_sent', 'sent', 'failed'] as const
export type InvoiceDeliveryState = (typeof INVOICE_DELIVERY_STATES)[number]

function applicableSql(alias: string): string {
  return `(${alias}.status <> 'draft' AND NOT ${alias}.test_run AND ${alias}.document_type <> 'receipt')`
}

/** `delivery_status` column: `'not_sent' | 'sent' | 'failed' | NULL`. */
export function deliveryStatusSql(alias: string): string {
  return `CASE WHEN NOT ${applicableSql(alias)} THEN NULL ELSE COALESCE(${alias}.delivery_status, 'not_sent') END`
}

/** WHERE clause for `?delivery=<state>`; drafts, test documents and receipts never match. */
export function deliveryFilterSql(alias: string, state: InvoiceDeliveryState): string {
  const applicable = applicableSql(alias)
  switch (state) {
    case 'sent':
      return `(${applicable} AND ${alias}.delivery_status = 'sent')`
    case 'failed':
      return `(${applicable} AND ${alias}.delivery_status = 'failed')`
    case 'not_sent':
      return `(${applicable} AND ${alias}.delivery_status IS NULL)`
  }
}
