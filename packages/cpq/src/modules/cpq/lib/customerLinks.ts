/**
 * Links from CPQ read models to the customer's own page.
 *
 * A CPQ `customerId` is a customers-module `CustomerEntity` id, a person or a
 * company. The customers module serves each kind on its own detail route; the
 * `-v2` routes are the ones its own lists link to and the ones that host the
 * `detail:customers.person:tabs` / `detail:customers.company:tabs` spots.
 */
export type CustomerKind = 'person' | 'company'

const CUSTOMER_DETAIL_PATHS: Record<CustomerKind, string> = {
  person: '/backend/customers/people-v2',
  company: '/backend/customers/companies-v2',
}

/** The customer's detail page, or null when the kind is unknown. */
export function customerDetailHref(kind: string | null | undefined, customerId: string | null | undefined): string | null {
  if (!customerId) return null
  if (kind !== 'person' && kind !== 'company') return null
  return `${CUSTOMER_DETAIL_PATHS[kind]}/${encodeURIComponent(customerId)}`
}
