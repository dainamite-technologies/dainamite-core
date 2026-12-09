import type { InvoiceStatus } from '../data/validators'
import { humanizeCode, type LabelTranslate } from './runStatusLabel'

/**
 * Translated label for an invoice status (invoice lists, invoice detail
 * header). Literal i18n keys per value, so the dictionary checker sees them;
 * an unexpected value is shown humanised, never as the raw code.
 */
export function invoiceStatusLabel(status: InvoiceStatus | string, t: LabelTranslate): string {
  switch (status) {
    case 'draft':
      return t('billing.invoices.status.draft', 'Draft')
    case 'posted':
      return t('billing.invoices.status.posted', 'Posted')
    case 'partially_paid':
      return t('billing.invoices.status.partially_paid', 'Partially paid')
    case 'paid':
      return t('billing.invoices.status.paid', 'Paid')
    case 'credited':
      return t('billing.invoices.status.credited', 'Credited')
    default:
      return humanizeCode(status)
  }
}
