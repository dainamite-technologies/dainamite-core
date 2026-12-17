import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getBillingSettings, missingSellerFields } from './billingSettings'
import { postDraftsInBulk, singlePostIsIntercepted, type BulkPostFailure } from './bulkPostDrafts'
import type { CloseInvoiceDraft } from './prepaidPeriodClose'

const logger = createLogger('billing')

/** At most this many drafts per bulk post transaction (the run's post-drafts batch bound). */
export const CLOSE_INVOICE_POST_BATCH = 100

export type CloseInvoicePostResult = {
  posted: number
  failed: BulkPostFailure[]
  /** Set when the drafts were left for the run's "post drafts" action. */
  skippedReason: 'billing.settings.incomplete' | 'billing.invoice.post_intercepted' | 'billing.invoice.bulk_post_failed' | null
}

/**
 * Posts the prepaid close invoices of one committed Bill Run chunk (spec
 * 2026-12-10, UC-B1, A1). The close wrote them as drafts inside the chunk, so
 * the organization's number counter is never held by a chunk; here they go
 * through the existing bulk post (sorted account locks, one number claim per
 * issue date, the bill date as issue date) which also settles each from its
 * wallet debit.
 *
 * Never throws: the chunk is already committed. Drafts that cannot be posted
 * now (seller details missing, a module intercepting single posts, a failed
 * bulk transaction) stay drafts of the run; the run's "post drafts" action
 * posts and settles them later with the same rules.
 */
export async function postCloseInvoices(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  drafts: readonly CloseInvoiceDraft[],
): Promise<CloseInvoicePostResult> {
  const result: CloseInvoicePostResult = { posted: 0, failed: [], skippedReason: null }
  if (drafts.length === 0) return result
  try {
    const settings = await getBillingSettings(em, scope)
    if (missingSellerFields(settings).length > 0) {
      logger.warn('Prepaid close invoices left as drafts: seller details are missing', { ...scope, drafts: drafts.length })
      return { ...result, skippedReason: 'billing.settings.incomplete' }
    }
    if (singlePostIsIntercepted()) {
      logger.info('Prepaid close invoices left as drafts: a module intercepts invoice posts', { ...scope, drafts: drafts.length })
      return { ...result, skippedReason: 'billing.invoice.post_intercepted' }
    }
    // Bill date, then id: numbers of one account follow its bill dates, like the run's post-drafts order.
    const ordered = [...drafts].sort((a, b) => (a.billDate === b.billDate ? a.id.localeCompare(b.id) : a.billDate < b.billDate ? -1 : 1))
    for (let start = 0; start < ordered.length; start += CLOSE_INVOICE_POST_BATCH) {
      const batch = ordered.slice(start, start + CLOSE_INVOICE_POST_BATCH).map(({ id, number }) => ({ id, number }))
      const posted = await postDraftsInBulk(em, scope, batch, settings)
      if (!posted) {
        logger.warn('Prepaid close invoices left as drafts: the bulk post failed', { ...scope, drafts: batch.length })
        result.skippedReason = 'billing.invoice.bulk_post_failed'
        continue
      }
      result.posted += posted.posted
      result.failed.push(...posted.failed)
    }
  } catch (err) {
    logger.error('Prepaid close invoices could not be posted', { ...scope, drafts: drafts.length, err })
    result.skippedReason = 'billing.invoice.bulk_post_failed'
  }
  return result
}
