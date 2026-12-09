import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { PAYMENT_IMPORT_QUEUE, parsePaymentImportJob } from '../lib/paymentImport'

/**
 * Processes one uploaded bank CSV (perf spec 2026-12-08, Phase 3b).
 *
 * `POST /api/billing/payments/import` stores the batch as `queued` and
 * enqueues one job here; the worker runs `billing.payments.import_process`
 * through the command bus, which drives the progress job and emits the
 * payment, allocation and import events. Resume-safe: a retry after a crash
 * or a failure continues the same batch (rows it already stored are kept).
 *
 * Runs under `mercato queue worker --all` (dev, `AUTO_SPAWN_WORKERS`) or,
 * with separate workers, `yarn mercato queue worker billing-payment-imports`.
 * Concurrency 1: imports of one deployment run one after another, and
 * every allocation still takes the per-account lock.
 */
export const metadata: WorkerMeta = {
  queue: PAYMENT_IMPORT_QUEUE,
  id: 'billing:process-payment-import',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob, _ctx: HandlerContext): Promise<void> {
  const payload = parsePaymentImportJob(job.payload)
  if (!payload) {
    console.warn('[billing/process-payment-import] job without import id / tenant / organization, skipped')
    return
  }
  const container = await createRequestContainer()
  const ctx: CommandRuntimeContext = {
    container,
    auth: {
      sub: payload.userId ?? undefined,
      tenantId: payload.tenantId,
      orgId: payload.organizationId,
      isSuperAdmin: false,
    } as CommandRuntimeContext['auth'],
    organizationScope: {
      selectedId: payload.organizationId,
      filterIds: [payload.organizationId],
      allowedIds: [payload.organizationId],
      tenantId: payload.tenantId,
    },
    selectedOrganizationId: payload.organizationId,
    organizationIds: [payload.organizationId],
  }
  const commandBus = container.resolve('commandBus') as CommandBus
  await commandBus.execute('billing.payments.import_process', {
    input: { importId: payload.importId, tenantId: payload.tenantId, organizationId: payload.organizationId },
    ctx,
  })
}
