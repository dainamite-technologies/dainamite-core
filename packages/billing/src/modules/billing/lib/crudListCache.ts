import type { AwilixContainer } from 'awilix'
import { invalidateCrudCache, isCrudCacheEnabled } from '@open-mercato/shared/lib/crud/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'

/**
 * Clears the CRUD API list cache (`ENABLE_CRUD_API_CACHE`) for billing rows
 * written outside their own `makeCrudRoute` handler.
 *
 * A cached list page is tagged `crud:<resource>:tenant:<t>:org:<o>:collection`
 * plus one record tag per row. Only two things clear those tags: the CRUD
 * route's own POST / PUT / DELETE, and a command whose `buildLog` returns a
 * `resourceKind` (the command bus invalidates after it). Billing's item and
 * account commands have no `buildLog`, so a write from the CPQ connector
 * (subscriber, system context), an action route (`change-price`) or the Bill
 * Run engine left `GET /api/billing/items` serving the old page until the TTL:
 * a renewal's end date never showed (TC-CPQ-ARC-014). Every such write calls
 * this after its commit. Best effort: a no-op when the cache is off, and a
 * cache failure is logged, never thrown (the write already committed).
 */

const logger = createLogger('billing')

/**
 * Resource keys of billing's cached lists, as `makeCrudRoute` derives them
 * (from the route's create command id, else from the entity class name).
 */
export const BILLING_CACHE_RESOURCES = {
  /** `/api/billing/items` and `/api/billing/items/status-periods` (`billing.items.*`). */
  item: 'billing.item',
  /** `/api/billing/accounts` (`billing.accounts.*`). */
  account: 'billing.account',
  /** `/api/billing/runs` (`billing.runs.trigger`). */
  run: 'billing.run',
  /** `/api/billing/run-outcomes` (entity `BillingRunOutcome`). */
  runOutcome: 'billing.run.outcome',
  /**
   * `/api/billing/transactions` (entity `BillingAccountTransaction`). Not
   * `billing.transaction`: that is the key of `POST /transactions/adjust`.
   */
  transaction: 'billing.account.transaction',
  /** `/api/billing/usage` (`billing.usage.create`). */
  usage: 'billing.usage',
  /** `/api/billing/statements` (entity `BillingStatement`). */
  statement: 'billing.statement',
  /** `/api/billing/topups` (`billing.topups.create`). */
  topup: 'billing.topup',
} as const

/**
 * Lists a Bill Run writes to: items (`billed_to_date`), accounts (next bill
 * date), the prepaid ledger, its run row and outcomes, usage
 * (`rated_in_bill_run_id`) and prepaid statements.
 */
export const BILL_RUN_CACHE_RESOURCES = [
  BILLING_CACHE_RESOURCES.item,
  BILLING_CACHE_RESOURCES.account,
  BILLING_CACHE_RESOURCES.run,
  BILLING_CACHE_RESOURCES.runOutcome,
  BILLING_CACHE_RESOURCES.transaction,
  BILLING_CACHE_RESOURCES.usage,
  BILLING_CACHE_RESOURCES.statement,
] as const

export type BillingCacheResource = (typeof BILLING_CACHE_RESOURCES)[keyof typeof BILLING_CACHE_RESOURCES]

/**
 * A written row, or (no `id`) a scope whose list pages must go: rows that did
 * not exist before (bulk inserts) are in no cached page's record tags, so the
 * collection tag of their organization is enough.
 */
export type CachedRowRef = {
  id?: string | null
  tenantId: string
  organizationId: string | null
}

/** Anything that resolves `cache` (a request container, a worker's `ctx`). */
export type CacheContainer = Pick<AwilixContainer, 'resolve'>

export async function invalidateBillingListCache(
  container: CacheContainer | null | undefined,
  resources: BillingCacheResource | readonly BillingCacheResource[],
  rows: CachedRowRef[],
  reason: string,
): Promise<void> {
  if (!container || rows.length === 0 || !isCrudCacheEnabled()) return
  const targets: readonly BillingCacheResource[] = typeof resources === 'string' ? [resources] : resources
  const seen = new Set<string>()
  for (const resource of targets) {
    for (const row of rows) {
      const key = `${resource}|${row.tenantId}|${row.organizationId ?? ''}|${row.id ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      try {
        await invalidateCrudCache(
          container as AwilixContainer,
          resource,
          { id: row.id ?? null, tenantId: row.tenantId, organizationId: row.organizationId },
          row.tenantId,
          `billing:${reason}`,
        )
      } catch (err) {
        logger.warn('Could not clear the cached billing list', { resource, id: row.id ?? null, reason, err })
      }
    }
  }
}
