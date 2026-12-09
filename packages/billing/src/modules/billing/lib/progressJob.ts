/**
 * Optional bridge to the framework progress module (`progressService` in DI).
 *
 * Billing does not list `progress` in `metadata.requires`, so it never deep
 * imports the module: it resolves the service by name and degrades to "no
 * progress job" when the module is absent. The type below is the subset of
 * `ProgressService` (`@open-mercato/core/modules/progress/lib/progressService`)
 * billing calls.
 */

export type BillingProgressContext = { tenantId: string; organizationId: string; userId?: string | null }

export type BillingProgressService = {
  createJob(
    input: { jobType: string; name: string; description?: string; totalCount?: number; cancellable?: boolean; meta?: Record<string, unknown> },
    ctx: BillingProgressContext,
  ): Promise<{ id: string }>
  startJob(jobId: string, ctx: BillingProgressContext): Promise<unknown>
  updateProgress(jobId: string, input: { processedCount?: number; totalCount?: number }, ctx: BillingProgressContext): Promise<unknown>
  completeJob(jobId: string, input: { resultSummary?: Record<string, unknown> } | undefined, ctx: BillingProgressContext): Promise<unknown>
  failJob(jobId: string, input: { errorMessage: string }, ctx: BillingProgressContext): Promise<unknown>
}

export function resolveProgressService(container: { resolve: (name: string) => unknown }): BillingProgressService | null {
  try {
    return (container.resolve('progressService') as BillingProgressService | undefined) ?? null
  } catch {
    return null
  }
}
