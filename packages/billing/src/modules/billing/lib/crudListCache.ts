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
  /** `/api/billing/transactions` (entity `BillingAccountTransaction`). */
  transaction: 'billing.account.transaction',
} as const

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

export async function invalidateBillingListCache(
  container: AwilixContainer | null | undefined,
  resources: BillingCacheResource | BillingCacheResource[],
  rows: CachedRowRef[],
  reason: string,
): Promise<void> {
  if (!container || rows.length === 0 || !isCrudCacheEnabled()) return
  const targets = Array.isArray(resources) ? resources : [resources]
  const seen = new Set<string>()
  for (const resource of targets) {
    for (const row of rows) {
      const key = `${resource}|${row.tenantId}|${row.organizationId ?? ''}|${row.id ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      try {
        await invalidateCrudCache(
          container,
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
