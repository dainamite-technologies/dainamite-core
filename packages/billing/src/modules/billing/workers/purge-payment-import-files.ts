import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { PURGE_IMPORT_FILES_QUEUE } from '../lib/billingSchedules'
import { purgeFailedImportFiles } from '../lib/paymentImport'
import { resolveTenantJobScope } from '../lib/scheduledBillRun'

export const metadata: WorkerMeta = {
  queue: PURGE_IMPORT_FILES_QUEUE,
  id: 'billing:purge-payment-import-files',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

/**
 * Clears the stored CSV (payer names and bank accounts) of payment imports
 * that will not be processed any more: failed for longer than
 * `FAILED_IMPORT_FILE_RETENTION_DAYS` or deleted (perf spec 2026-12-08,
 * follow-up). Such an import can no longer be retried; the operator uploads
 * the file again.
 *
 * Scheduled daily, one row per tenant (`lib/billingSchedules.ts`): the job
 * covers every organization of its tenant (or one organization when the job
 * names it). A job without a scope purges every tenant. One UPDATE, idempotent.
 */
export default async function handle(job: QueuedJob, ctx: HandlerContext): Promise<void> {
  const em = ctx.resolve<EntityManager>('em').fork()
  const scope = resolveTenantJobScope(job.payload)
  const cleared = await purgeFailedImportFiles(em, {
    tenantId: scope?.tenantId ?? null,
    organizationId: scope?.organizationId ?? null,
  })
  if (cleared > 0) {
    createLogger('billing').info('[billing/purge-import-files] cleared failed import files', {
      cleared,
      tenantId: scope?.tenantId ?? null,
    })
  }
}
