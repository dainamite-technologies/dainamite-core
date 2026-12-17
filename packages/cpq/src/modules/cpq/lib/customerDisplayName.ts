import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import type { CustomerKind } from './customerLinks'

type TenantScope = { organizationId: string; tenantId: string }

/** A CPQ record's customer as read models show it: its name and its kind (for the link). */
export type CustomerRef = { name: string | null; kind: CustomerKind | null }

function toRef(customer: unknown): CustomerRef {
  const row = customer as { displayName?: string | null; kind?: string | null } | null
  const name = typeof row?.displayName === 'string' && row.displayName.trim().length > 0 ? row.displayName.trim() : null
  const kind = row?.kind === 'person' || row?.kind === 'company' ? row.kind : null
  return { name, kind }
}

/**
 * Name and kind of a CPQ record's customer, for read models (detail pages,
 * AI tools), so they never show the raw id and can link to the right page.
 *
 * `customerId` is a `CustomerEntity` id, which is a person OR a company: one
 * read of the shared entity covers both kinds, where the kind-specific list
 * routes (`/api/customers/companies`, `/api/customers/people`) each miss the
 * other kind. Null when the id is empty or the customer is not found in the
 * scope.
 */
export async function resolveCustomerRef(
  em: EntityManager,
  customerId: string | null | undefined,
  scope: TenantScope,
): Promise<CustomerRef | null> {
  if (!customerId) return null
  try {
    const customer = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: customerId, organizationId: scope.organizationId, tenantId: scope.tenantId },
      undefined,
      scope,
    )
    return customer ? toRef(customer) : null
  } catch (err) {
    console.warn('[cpq] could not read a customer name', { customerId, err })
    return null
  }
}

/**
 * Bulk variant for list read models: one query for every distinct id of the
 * page. Ids that are not found are missing from the map.
 */
export async function resolveCustomerRefs(
  em: EntityManager,
  customerIds: ReadonlyArray<string | null | undefined>,
  scope: TenantScope,
): Promise<Map<string, CustomerRef>> {
  const ids = Array.from(new Set(customerIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
  const refs = new Map<string, CustomerRef>()
  if (ids.length === 0) return refs
  try {
    const customers = await findWithDecryption(
      em,
      CustomerEntity,
      { id: { $in: ids }, organizationId: scope.organizationId, tenantId: scope.tenantId },
      undefined,
      scope,
    )
    for (const customer of customers as Array<{ id: string }>) refs.set(customer.id, toRef(customer))
  } catch (err) {
    // Names are a convenience: a failed lookup leaves the list without them, but is logged.
    console.warn('[cpq] could not read customer names for a list', { count: ids.length, err })
  }
  return refs
}

/** Display name only; null when the customer is missing or has no name. */
export async function resolveCustomerDisplayName(
  em: EntityManager,
  customerId: string | null | undefined,
  scope: TenantScope,
): Promise<string | null> {
  return (await resolveCustomerRef(em, customerId, scope))?.name ?? null
}
