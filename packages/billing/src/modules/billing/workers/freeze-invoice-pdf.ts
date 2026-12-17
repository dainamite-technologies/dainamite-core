import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { FREEZE_INVOICE_PDF_QUEUE } from '../lib/billingSchedules'
import { handleFreezeInvoicePdfJob } from '../lib/pdf/freezeQueue'

/**
 * Freezes the PDF of a posted document (perf spec 2026-12-08, Phase 7).
 *
 * `billing.invoices.post` enqueues one job per posted invoice or memo after
 * the commit, so the post request no longer renders the PDF. Idempotent: a
 * document already frozen (by an earlier job, a download or the auto-send),
 * deleted, still a draft or a test document is skipped. A render or storage
 * error throws, so the queue retries; until then the first download renders
 * and freezes the PDF itself.
 *
 * Runs under `mercato queue worker --all` (dev, `AUTO_SPAWN_WORKERS`) or,
 * with separate workers, `yarn mercato queue worker billing-freeze-invoice-pdf`.
 * Not `schedulerSafe`: only the post command enqueues here.
 */
export const metadata: WorkerMeta = {
  queue: FREEZE_INVOICE_PDF_QUEUE,
  id: 'billing:freeze-invoice-pdf',
  concurrency: 2,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  const em = ctx.resolve<EntityManager>('em').fork()
  const outcome = await handleFreezeInvoicePdfJob(em, job.payload)
  if (outcome === 'invalid_job') {
    console.warn('[billing/freeze-invoice-pdf] job without tenant / organization / invoice id, skipped')
  }
}
