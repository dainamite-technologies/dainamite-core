import { tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { likePattern } from './searchTerm'
import { SEARCH_ID_LIMIT, type SearchScope } from './listSearch'

/** The part of the platform query engine this lookup needs. */
export type CustomerQueryEngine = {
  query: (entity: string, options: Record<string, unknown>) => Promise<{ items: unknown[] }>
}

/**
 * Ids of customers (people and companies) whose name contains the term.
 *
 * The customer name is encrypted at rest, so SQL cannot match it: the query
 * engine searches its token index instead. The customers module is a soft
 * dependency: without it, or when the lookup fails, no customer matches and
 * the rest of the search still works.
 */
export async function findCustomerIdsByName(
  queryEngine: CustomerQueryEngine | null,
  term: string,
  scope: Pick<SearchScope, 'tenantId' | 'organizationIds'>,
): Promise<string[]> {
  if (!queryEngine || !scope.tenantId || scope.organizationIds.length === 0) return []
  // The engine drops a name filter it cannot tokenize ("03", "$5") and would answer every customer.
  if (tokenizeText(term).hashes.length === 0) return []
  try {
    const result = await queryEngine.query('customers:customer_entity', {
      fields: ['id'],
      filters: { display_name: { $ilike: likePattern(term) } },
      tenantId: scope.tenantId,
      organizationIds: [...scope.organizationIds],
      page: { page: 1, pageSize: SEARCH_ID_LIMIT },
    })
    return (result.items as Array<{ id?: unknown }>).map((row) => row.id).filter((id): id is string => typeof id === 'string')
  } catch (err) {
    console.warn('[billing] could not search customers by name', { err })
    return []
  }
}
