/** Customers are found by the engine's token index: a term without a token must match none, not all. */
import { findCustomerIdsByName } from '../../lib/customerSearch'

const scope = { tenantId: 'tenant-1', organizationIds: ['org-1'] }

it.each(['03', '$5', 'a'])('"%s" asks nothing and matches no customer', async (term) => {
  const query = jest.fn(async () => ({ items: [{ id: 'every-customer' }] }))
  expect(await findCustomerIdsByName({ query }, term, scope)).toEqual([])
  expect(query).not.toHaveBeenCalled()
})

it('looks a name up in the caller scope', async () => {
  const query = jest.fn(async () => ({ items: [{ id: 'c-1' }] }))
  expect(await findCustomerIdsByName({ query }, 'Carlos', scope)).toEqual(['c-1'])
  expect(query).toHaveBeenCalledWith('customers:customer_entity', expect.objectContaining(scope))
})
