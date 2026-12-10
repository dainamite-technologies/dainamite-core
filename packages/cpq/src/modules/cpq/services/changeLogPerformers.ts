import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { TenantScope } from './types'

export interface ChangeLogPerformer {
  performedByName: string | null
  performedByEmail: string | null
}

/**
 * Name and email of the user behind each change-log row (spec 2026-12-10 CPQ
 * dated fulfillment operations, UC-C5 rule 12), so the change history shows
 * who did it instead of an id. One batched read of `auth` users within the
 * tenant (same approach as the price adjustment authors); no ORM relation
 * crosses the module boundary. Rows without a user (system jobs, older rows)
 * and users of another tenant read as null.
 */
export async function withPerformers<T extends { performedByUserId?: string | null }>(
  em: EntityManager,
  rows: ReadonlyArray<T>,
  scope: TenantScope,
): Promise<Array<T & ChangeLogPerformer>> {
  const ids = [...new Set(rows.map((row) => row.performedByUserId).filter((id): id is string => typeof id === 'string' && id.length > 0))]
  const users = ids.length
    ? await findWithDecryption(em, User, { id: { $in: ids }, tenantId: scope.tenantId }, undefined, scope)
    : []
  const byId = new Map(users.map((user) => [user.id, user]))
  return rows.map((row) => {
    const user = row.performedByUserId ? byId.get(row.performedByUserId) : undefined
    return { ...row, performedByName: user?.name?.trim() || null, performedByEmail: user?.email ?? null }
  })
}
