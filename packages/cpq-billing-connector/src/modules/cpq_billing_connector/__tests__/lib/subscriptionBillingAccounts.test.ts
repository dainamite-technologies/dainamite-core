import { billingAccountHref, billingAccountsOfItems } from '../../lib/subscriptionBillingAccounts'

describe('billingAccountsOfItems', () => {
  it('lists each billing account once, in item order, with its name', () => {
    expect(
      billingAccountsOfItems([
        { id: 'i1', bill_account_id: 'a1', bill_account_name: ' Ana Gomez ' },
        { id: 'i2', bill_account_id: 'a1', bill_account_name: 'Ana Gomez' },
        { id: 'i3', bill_account_id: 'a2', bill_account_name: null },
      ]),
    ).toEqual([
      { id: 'a1', name: 'Ana Gomez' },
      { id: 'a2', name: null },
    ])
  })

  it('is empty for a missing or malformed list', () => {
    expect(billingAccountsOfItems(undefined)).toEqual([])
    expect(billingAccountsOfItems([null, 'x', { bill_account_id: 7 }])).toEqual([])
  })
})

describe('billingAccountHref', () => {
  it('links to the billing account page', () => {
    expect(billingAccountHref('a 1')).toBe('/backend/billing/accounts/a%201')
  })
})
