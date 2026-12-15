import type { EntityManager } from '@mikro-orm/postgresql'
import { CpqQuoteConfiguration } from '../data/entities'
import type { TenantScope } from './types'

/**
 * Internal quotes (spec 2026-12-15 Walix iteration 2, C1): which of the given
 * quote ids belong to an internal quote. Orders, subscriptions, assets and
 * change-log rows keep `sourceQuoteId` = `CpqQuoteConfiguration.id`; their
 * read models answer `sourceQuoteInternal` so the pages hide the source-quote
 * link of a quote the operator never sees.
 *
 * One batched read within the tenant and organization. A missing quote (or
 * one of another tenant) reads as not internal. A soft-deleted quote keeps
 * its flag: an internal quote stays internal.
 */
export async function findInternalQuoteIds(
  em: EntityManager,
  quoteIds: ReadonlyArray<string | null | undefined>,
  scope: TenantScope,
): Promise<Set<string>> {
  const ids = [...new Set(quoteIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
  if (ids.length === 0) return new Set()
  const rows = await em.find(
    CpqQuoteConfiguration,
    { id: { $in: ids }, organizationId: scope.organizationId, tenantId: scope.tenantId, isInternal: true },
    { fields: ['id'] as never },
  )
  return new Set(rows.map((row) => row.id))
}

/** Adds `sourceQuoteInternal` to each row from its `sourceQuoteId` (one batched read). */
export async function withSourceQuoteInternal<T extends { sourceQuoteId?: string | null }>(
  em: EntityManager,
  rows: ReadonlyArray<T>,
  scope: TenantScope,
): Promise<Array<T & { sourceQuoteInternal: boolean }>> {
  const internal = await findInternalQuoteIds(em, rows.map((row) => row.sourceQuoteId), scope)
  return rows.map((row) => ({ ...row, sourceQuoteInternal: Boolean(row.sourceQuoteId && internal.has(row.sourceQuoteId)) }))
}
