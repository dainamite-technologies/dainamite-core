import type { BillingInvoice, BillingInvoiceLine } from '../data/entities'
import { emitBillingEvent, type BillingEventId } from '../events'

/**
 * The events of one posted document, fired AFTER the commit (Spec 0 / Spec D):
 * `billing.invoice.posted` (or the memo variant), then one
 * `billing.invoice.line_posted` per line. Shared by the single post command
 * and the bulk post of a run's drafts, so both emit the same payloads.
 */

function isoDate(date: Date | null | undefined): string | null {
  return date ? new Date(date).toISOString().slice(0, 10) : null
}

export function postedEventId(documentType: string): BillingEventId {
  return documentType === 'credit_memo'
    ? 'billing.credit_memo.posted'
    : documentType === 'debit_memo'
      ? 'billing.debit_memo.posted'
      : 'billing.invoice.posted'
}

export async function emitInvoicePostedEvents(invoice: BillingInvoice, lines: BillingInvoiceLine[]): Promise<void> {
  await emitBillingEvent(postedEventId(invoice.documentType), {
    correctsInvoiceId: invoice.correctsInvoiceId ?? null,
    invoiceId: invoice.id,
    invoiceNumber: invoice.number,
    documentType: invoice.documentType,
    tenantId: invoice.tenantId,
    organizationId: invoice.organizationId,
    grandTotalNet: invoice.subtotalNet,
    grandTotalGross: invoice.totalGross,
    currencyCode: invoice.currencyCode,
    billRunId: invoice.billRunId ?? null,
    billAccountId: invoice.billAccountId,
    billDate: isoDate(invoice.billDate),
    billPeriodStart: isoDate(invoice.periodStart),
    billPeriodEnd: isoDate(invoice.periodEnd),
    issueDate: isoDate(invoice.issueDate),
    dueDate: isoDate(invoice.dueDate),
    lineCount: lines.length,
  })
  for (const line of lines) {
    await emitBillingEvent('billing.invoice.line_posted', {
      invoiceId: invoice.id,
      invoiceLineId: line.id,
      billingItemId: line.billingItemId ?? null,
      billingType: line.billingType,
      description: line.description,
      unitPriceNet: line.unitPriceNet,
      quantity: line.quantity,
      totalNetAmount: line.netAmount,
      tenantId: invoice.tenantId,
      organizationId: invoice.organizationId,
    })
  }
}
