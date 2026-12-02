import type { AwilixContainer } from 'awilix'
import { invalidateCrudCache, isCrudCacheEnabled } from '@open-mercato/shared/lib/crud/cache'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'

/**
 * Clears the core Sales list caches (`ENABLE_CRUD_API_CACHE`) after CPQ
 * writes `SalesQuote` / `SalesOrder` rows and their lines.
 *
 * CPQ writes those core rows with its own EntityManager, not through the
 * `sales.quotes.*` / `sales.orders.*` commands, so nothing cleared the cached
 * pages of `GET /api/sales/quotes`, `/api/sales/orders` and their line lists
 * (all tagged `crud:sales.quote:…` / `crud:sales.order:…`): a CPQ quote, an
 * ARC quote or a converted order stayed missing or stale there until the TTL.
 * Call this after the write committed. Best effort: a no-op when the cache is
 * off, and a failure is logged, never thrown (the write already committed).
 */

/** Resource keys of the core sales lists (derived from `sales.quotes.*` / `sales.orders.*`). */
export const SALES_CACHE_RESOURCES = {
  quote: 'sales.quote',
  order: 'sales.order',
} as const

export type SalesCacheResource = (typeof SALES_CACHE_RESOURCES)[keyof typeof SALES_CACHE_RESOURCES]

/** A written document, or (no `id`) the organization whose list pages must go. */
export type SalesDocumentRef = {
  id?: string | null
  tenantId: string
  organizationId: string | null
}

type CacheContainer = Pick<AwilixContainer, 'resolve'>

export async function invalidateSalesListCache(
  resources: SalesCacheResource | SalesCacheResource[],
  refs: SalesDocumentRef[],
  reason: string,
  container?: CacheContainer | null,
): Promise<void> {
  if (refs.length === 0 || !isCrudCacheEnabled()) return
  const targets = Array.isArray(resources) ? resources : [resources]
  try {
    const resolved = (container ?? (await createRequestContainer())) as AwilixContainer
    const seen = new Set<string>()
    for (const resource of targets) {
      for (const ref of refs) {
        const key = `${resource}|${ref.tenantId}|${ref.organizationId ?? ''}|${ref.id ?? ''}`
        if (seen.has(key)) continue
        seen.add(key)
        await invalidateCrudCache(
          resolved,
          resource,
          { id: ref.id ?? null, tenantId: ref.tenantId, organizationId: ref.organizationId },
          ref.tenantId,
          `cpq:${reason}`,
        )
      }
    }
  } catch (err) {
    console.warn('[cpq] could not clear the cached sales lists', { resources: targets, reason, err })
  }
}
