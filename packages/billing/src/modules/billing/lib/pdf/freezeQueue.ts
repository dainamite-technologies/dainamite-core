import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { BillingInvoice } from '../../data/entities'
import { FREEZE_INVOICE_PDF_QUEUE } from '../billingSchedules'
import { freezeInvoicePdf, type TranslatorLoader } from './invoicePdf'

/**
 * PDF freeze off the post request (perf spec 2026-12-08, Phase 7).
 *
 * `billing.invoices.post` (invoices and memos) no longer renders the PDF
 * inline: after the commit it enqueues one job here, and
 * `workers/freeze-invoice-pdf.ts` renders and stores it. A download or the
 * auto-send that runs before the worker renders and freezes the PDF itself
 * (`getInvoicePdf`); `freezeInvoicePdf` claims the column conditionally, so
 * whichever comes second reuses the first one's file.
 */

const logger = createLogger('billing')

export type FreezeInvoicePdfJob = { tenantId: string; organizationId: string; invoiceId: string }

export type EnqueueInvoicePdfFreeze = (job: FreezeInvoicePdfJob) => Promise<void>

/** Enqueues on the billing PDF freeze queue (the runtime port). */
export const enqueueInvoicePdfFreeze: EnqueueInvoicePdfFreeze = async (job) => {
  const { createModuleQueue } = await import('@open-mercato/queue')
  const queue = createModuleQueue<FreezeInvoicePdfJob>(FREEZE_INVOICE_PDF_QUEUE)
  try {
    await queue.enqueue(job)
  } finally {
    await queue.close()
  }
}

/**
 * Post side: hand the freeze to the worker. Never throws; an enqueue failure
 * is logged and the PDF is rendered and frozen on first download / send.
 */
export async function queueInvoicePdfFreeze(
  job: FreezeInvoicePdfJob,
  enqueue: EnqueueInvoicePdfFreeze = enqueueInvoicePdfFreeze,
): Promise<boolean> {
  try {
    await enqueue(job)
    return true
  } catch (err) {
    logger.error('PDF freeze could not be queued; it will be rendered on first download', { invoiceId: job.invoiceId, err })
    return false
  }
}

/**
 * Bulk post (perf spec 2026-12-08 Phase 11): one queue, so one Redis
 * connection, for the whole batch instead of one per invoice. Never throws;
 * a job that could not be queued is logged and frozen on first download.
 * Returns how many jobs were queued.
 */
export async function queueInvoicePdfFreezes(jobs: FreezeInvoicePdfJob[]): Promise<number> {
  if (jobs.length === 0) return 0
  let queued = 0
  try {
    const { createModuleQueue } = await import('@open-mercato/queue')
    const queue = createModuleQueue<FreezeInvoicePdfJob>(FREEZE_INVOICE_PDF_QUEUE)
    try {
      for (const job of jobs) {
        try {
          await queue.enqueue(job)
          queued += 1
        } catch (err) {
          logger.error('PDF freeze could not be queued; it will be rendered on first download', { invoiceId: job.invoiceId, err })
        }
      }
    } finally {
      await queue.close()
    }
  } catch (err) {
    logger.error('PDF freeze queue unavailable; PDFs will be rendered on first download', { jobs: jobs.length, err })
  }
  return queued
}

export type FreezeInvoicePdfOutcome = 'frozen' | 'already_frozen' | 'not_found' | 'not_posted' | 'invalid_job'

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** Reads the job payload; null when it does not name an invoice and its scope. */
export function parseFreezeInvoicePdfJob(payload: unknown): FreezeInvoicePdfJob | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const tenantId = str(record.tenantId)
  const organizationId = str(record.organizationId)
  const invoiceId = str(record.invoiceId)
  return tenantId && organizationId && invoiceId ? { tenantId, organizationId, invoiceId } : null
}

/**
 * Worker side, idempotent: a job for a document already frozen, deleted, not
 * posted (draft) or a test document is a no-op. Render / storage errors
 * throw, so the queue retries the job.
 */
export async function handleFreezeInvoicePdfJob(
  em: EntityManager,
  payload: unknown,
  deps: { loadTranslator?: TranslatorLoader } = {},
): Promise<FreezeInvoicePdfOutcome> {
  const job = parseFreezeInvoicePdfJob(payload)
  if (!job) return 'invalid_job'
  const invoice = await em.findOne(BillingInvoice, {
    id: job.invoiceId,
    tenantId: job.tenantId,
    organizationId: job.organizationId,
    deletedAt: null,
  } as never)
  if (!invoice) return 'not_found'
  if (invoice.pdfAttachmentId) return 'already_frozen'
  if (invoice.status === 'draft' || invoice.testRun) return 'not_posted'
  await freezeInvoicePdf(em, invoice, deps)
  return 'frozen'
}
