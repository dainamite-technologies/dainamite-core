import { customerBillingAccountsUrl, customerTabTarget } from '../../lib/customerTab'

describe('customerTabTarget', () => {
  it('reads a person or company from the tab context', () => {
    expect(customerTabTarget({ resourceKind: 'customers.person', resourceId: 'p-1' })).toEqual({ id: 'p-1', kind: 'person' })
    expect(customerTabTarget({ resourceKind: 'customers.company', resourceId: ' c-1 ' })).toEqual({ id: 'c-1', kind: 'company' })
  })

  it('returns null for another record kind or a missing id', () => {
    expect(customerTabTarget({ resourceKind: 'sales.order', resourceId: 'o-1' })).toBeNull()
    expect(customerTabTarget({ resourceKind: 'customers.person', resourceId: '  ' })).toBeNull()
    expect(customerTabTarget({ resourceKind: 'customers.person' })).toBeNull()
    expect(customerTabTarget(null)).toBeNull()
    expect(customerTabTarget('customers.person')).toBeNull()
  })
})

describe('customerBillingAccountsUrl', () => {
  it('filters the accounts list by the customer id and kind', () => {
    const url = new URL(customerBillingAccountsUrl({ id: 'c-1', kind: 'company' }), 'http://local')
    expect(url.pathname).toBe('/api/billing/accounts')
    expect(url.searchParams.get('customerId')).toBe('c-1')
    expect(url.searchParams.get('customerKind')).toBe('company')
    expect(url.searchParams.get('sortField')).toBe('name')
  })
})
