import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'

type TenantScope = { organizationId: string; tenantId: string }

/**
 * Display name of a CPQ record's customer, for read models (detail pages, AI
 * tools), so they never show the raw id.
 *
 * `customerId` is a `CustomerEntity` id, which is a person OR a company: one
 * read of the shared entity covers both kinds, where the kind-specific list
 * routes (`/api/customers/companies`, `/api/customers/people`) each miss the
 * other kind. Null when the id is empty, the customer is not found in the
 * scope, or it has no name.
 */
export async function resolveCustomerDisplayName(
  em: EntityManager,
  customerId: string | null | undefined,
  scope: TenantScope,
): Promise<string | null> {
  if (!customerId) return null
  try {
    const customer = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: customerId, organizationId: scope.organizationId, tenantId: scope.tenantId },
      undefined,
      scope,
    )
    const name = (customer as { displayName?: string | null } | null)?.displayName
    return typeof name === 'string' && name.trim().length > 0 ? name.trim() : null
  } catch {
    return null
  }
}
