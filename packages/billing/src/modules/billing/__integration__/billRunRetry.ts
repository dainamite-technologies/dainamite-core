import type { APIRequestContext, APIResponse } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'

/**
 * POST /api/billing/runs, retried while another Bill Run holds the tenant
 * lock (409 `billing.run.lock_busy`, up to 15 s). The lock is tenant-wide by
 * design, so parallel workers that each start a scoped run can collide; any
 * other answer is returned as is.
 */
export async function postBillRun(
  request: APIRequestContext,
  options: { token: string; data: Record<string, unknown> },
): Promise<APIResponse> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const res = await apiRequest(request, 'POST', '/api/billing/runs', options)
    if (res.status() !== 409 || Date.now() > deadline) return res
    const body = (await res.json().catch(() => ({}))) as { code?: string }
    if (body.code !== 'billing.run.lock_busy') return res
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}
