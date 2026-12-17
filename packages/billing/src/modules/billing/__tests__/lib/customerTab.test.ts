import { customerBillingAccountsUrl, customerBillingSummaryUrl, customerTabTarget, visibleCustomerTabs } from '../../lib/customerTab'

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
    expect(url.searchParams.get('page')).toBe('1')
  })
})

describe('customerBillingSummaryUrl', () => {
  it('carries the customer id and kind', () => {
    expect(customerBillingSummaryUrl({ id: 'p 1', kind: 'person' })).toBe('/api/billing/customers/p%201/summary?customerKind=person')
  })
})

describe('visibleCustomerTabs (iteration 3, B4)', () => {
  const counts = { invoice_count: 2, payment_count: 0 }

  it('shows every sub-tab the role may read, also when the summary failed', () => {
    expect(visibleCustomerTabs({ invoices: 'granted', payments: 'granted' }, counts)).toEqual(['accounts', 'invoices', 'payments'])
    expect(visibleCustomerTabs({ invoices: 'granted', payments: 'granted' }, null)).toEqual(['accounts', 'invoices', 'payments'])
  })

  it('hides a sub-tab without its feature and while access is loading', () => {
    expect(visibleCustomerTabs({ invoices: 'granted', payments: 'denied' }, counts)).toEqual(['accounts', 'invoices'])
    expect(visibleCustomerTabs({ invoices: 'pending', payments: 'pending' }, counts)).toEqual(['accounts'])
  })

  it('without the feature list, follows what the server counted', () => {
    const access = { invoices: 'unknown', payments: 'unknown' } as const
    expect(visibleCustomerTabs(access, { invoice_count: null, payment_count: 0 })).toEqual(['accounts', 'payments'])
    expect(visibleCustomerTabs(access, null)).toEqual(['accounts'])
  })
})
