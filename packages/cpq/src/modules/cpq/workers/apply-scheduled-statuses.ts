import type { DefaultCpqInventoryService } from '../services/cpqInventoryService'

/**
 * Daily job (review #3, spec 2026-11-26 line status D6): makes subscription
 * status dates come true for one organization. Applies scheduled pause /
 * suspend / grace / terminate actions whose date has come and runs stopped
 * items again the day after their end date (`applyDueStatusChanges`).
 *
 * The scheduler enqueues one job per organization every day (registered in
 * `setup.ts`). Idempotent: rows already processed no longer match, and the
 * events it emits are replays for billing (the connector already holds the
 * dates from the original action).
 */
export const metadata = {
  queue: 'cpq-inventory-status-schedule',
  id: 'cpq:apply-scheduled-statuses',
  concurrency: 1,
}

export type ApplyScheduledStatusesPayload = {
  scope?: { tenantId?: string | null; organizationId?: string | null }
}

type HandlerContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: { payload?: ApplyScheduledStatusesPayload }, ctx: HandlerContext): Promise<void> {
  const tenantId = job.payload?.scope?.tenantId
  const organizationId = job.payload?.scope?.organizationId
  if (!tenantId || !organizationId) return
  const service = ctx.resolve<DefaultCpqInventoryService>('cpqInventoryService')
  const result = await service.applyDueStatusChanges({ tenantId, organizationId })
  if (result.items > 0) {
    console.info('[cpq] scheduled subscription status changes applied', { tenantId, organizationId, ...result })
  }
}
