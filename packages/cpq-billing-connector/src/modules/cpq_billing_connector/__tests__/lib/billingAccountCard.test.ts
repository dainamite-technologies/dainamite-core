import {
  accountRowOf,
  balanceStatusVariant,
  buildBillingAccountCard,
  formatAccountMoney,
  fundingStateVariant,
  needsFundingRead,
  toBillingDay,
} from '../../lib/billingAccountCard'

const account = { id: 'a1', name: 'Ana Gomez (items)' }

const postpaidRow = {
  id: 'a1',
  name: 'Ana Gomez',
  is_active: true,
  billing_mode: 'postpaid',
  currency_code: 'COP',
  next_bill_date: '2027-01-01',
  balance_due: '120000.00',
  overdue_amount: '40000.00',
}

const postpaidSummary = {
  currency_code: 'COP',
  open_amount: '125000.00',
  overdue_amount: '45000.00',
  overdue_count: 2,
  credit_amount: '0.00',
  billing_mode: 'postpaid',
  bill_cycle: 'monthly',
  next_bill_date: '2027-01-05',
  last_invoice: { id: 'inv 1', number: 'INV-0007', issue_date: '2026-12-01', total_gross: '79900.00' },
  prepaid: null,
}

describe('buildBillingAccountCard', () => {
  it('maps a postpaid account: balance due and overdue from the summary, name and state from the row', () => {
    const model = buildBillingAccountCard({ account, row: postpaidRow, summary: postpaidSummary })
    expect(model).toEqual({
      id: 'a1',
      name: 'Ana Gomez',
      href: '/backend/billing/accounts/a1',
      mode: 'postpaid',
      active: true,
      fundingState: null,
      currency: 'COP',
      balance: null,
      balanceDue: '125000.00',
      overdue: { amount: '45000.00', count: 2, late: true },
      shortfall: null,
      toReactivate: null,
      graceUntil: null,
      nextBillDate: '2027-01-05',
      lastInvoice: { id: 'inv 1', number: 'INV-0007', href: '/backend/billing/invoices/inv%201' },
      detailsLoaded: true,
    })
  })

  it('maps a prepaid account: balance with its status, no balance due, overdue only when late', () => {
    const model = buildBillingAccountCard({
      account,
      row: { ...postpaidRow, billing_mode: 'prepaid', overdue_amount: '0.00' },
      summary: {
        ...postpaidSummary,
        billing_mode: 'prepaid',
        overdue_amount: '0.00',
        overdue_count: 0,
        last_invoice: null,
        prepaid: { balance: '-5000.00', balance_status: 'exhausted', credit_limit: '0.00', last_statement: null },
      },
    })
    expect(model.mode).toBe('prepaid')
    expect(model.balance).toEqual({ amount: '-5000.00', status: 'exhausted' })
    expect(model.balanceDue).toBeNull()
    expect(model.overdue).toBeNull()
    expect(model.lastInvoice).toBeNull()

    const late = buildBillingAccountCard({
      account,
      row: null,
      summary: { ...postpaidSummary, billing_mode: 'prepaid', prepaid: { balance: '10.00', balance_status: 'ok' } },
    })
    expect(late.overdue).toEqual({ amount: '45000.00', count: 2, late: true })
  })

  it('shows a zero overdue on a postpaid account, not highlighted', () => {
    const model = buildBillingAccountCard({ account, row: null, summary: { ...postpaidSummary, overdue_amount: '0.00', overdue_count: 0 } })
    expect(model.overdue).toEqual({ amount: '0.00', count: 0, late: false })
  })

  it('reads the funding fields of newer billing: grace, shortfall above zero', () => {
    const model = buildBillingAccountCard({
      account,
      row: { ...postpaidRow, billing_mode: 'prepaid', funding_state: 'grace', grace_until: '2026-12-20T00:00:00.000Z', shortfall: '15000.00' },
      summary: null,
    })
    expect(model.fundingState).toBe('grace')
    expect(model.graceUntil).toBe('2026-12-20')
    expect(model.shortfall).toBe('15000.00')

    const funded = buildBillingAccountCard({ account, row: { ...postpaidRow, funding_state: 'funded', shortfall: '0.00' }, summary: null })
    expect(funded.fundingState).toBe('funded')
    expect(funded.shortfall).toBeNull()
  })

  it('a lapsed account shows what reactivates it, not the lower shortfall of its period', () => {
    const row = { ...postpaidRow, billing_mode: 'prepaid', funding_state: 'lapsed', shortfall: '59900.0000' }
    expect(needsFundingRead(row)).toBe(true)
    const model = buildBillingAccountCard({ account, row, summary: null, funding: { amountNeeded: '61832.2600' } })
    expect(model.toReactivate).toBe('61832.2600')
    expect(model.shortfall).toBeNull()

    const covered = buildBillingAccountCard({ account, row, summary: null, funding: { amountNeeded: '0.0000' } })
    expect([covered.toReactivate, covered.shortfall]).toEqual([null, null])

    const unread = buildBillingAccountCard({ account, row, summary: null, funding: null })
    expect(unread.toReactivate).toBeNull()
    expect(unread.shortfall).toBe('59900.0000')
  })

  it('reads the funding of lapsed accounts only', () => {
    const row = { ...postpaidRow, funding_state: 'grace', shortfall: '100.00' }
    expect(needsFundingRead(row)).toBe(false)
    expect(needsFundingRead(null)).toBe(false)
    expect(buildBillingAccountCard({ account, row, summary: null, funding: { amountNeeded: '200.00' } }).toReactivate).toBeNull()
  })

  it('leaves out funding state "not_started" and unknown values (older billing sends none)', () => {
    expect(buildBillingAccountCard({ account, row: { ...postpaidRow, funding_state: 'not_started' }, summary: null }).fundingState).toBeNull()
    expect(buildBillingAccountCard({ account, row: { ...postpaidRow, funding_state: 'weird' }, summary: null }).fundingState).toBeNull()
    expect(buildBillingAccountCard({ account, row: postpaidRow, summary: null }).fundingState).toBeNull()
  })

  it('keeps the row values when the summary read failed', () => {
    const model = buildBillingAccountCard({ account, row: postpaidRow, summary: null })
    expect(model.balanceDue).toBe('120000.00')
    expect(model.overdue).toEqual({ amount: '40000.00', count: null, late: true })
    expect(model.nextBillDate).toBe('2027-01-01')
    expect(model.active).toBe(true)
    expect(model.detailsLoaded).toBe(true)
  })

  it('keeps the summary values when the account read failed, with the name from the billing items', () => {
    const model = buildBillingAccountCard({ account, row: null, summary: postpaidSummary })
    expect(model.name).toBe('Ana Gomez (items)')
    expect(model.active).toBeNull()
    expect(model.mode).toBe('postpaid')
    expect(model.currency).toBe('COP')
    expect(model.balanceDue).toBe('125000.00')
  })

  it('marks the details as not loaded when both reads failed', () => {
    const model = buildBillingAccountCard({ account: { id: 'a2', name: null }, row: null, summary: null })
    expect(model.detailsLoaded).toBe(false)
    expect(model.name).toBeNull()
    expect(model.href).toBe('/backend/billing/accounts/a2')
    expect(model.mode).toBeNull()
    expect(model.overdue).toBeNull()
    expect(model.nextBillDate).toBeNull()
  })

  it('ignores malformed values', () => {
    const model = buildBillingAccountCard({
      account,
      row: { name: '  ', is_active: 'yes', billing_mode: 'other', balance_due: 'abc', next_bill_date: 'soon' },
      summary: { last_invoice: { id: 'x' }, overdue_count: 'many' },
    })
    expect(model.name).toBe('Ana Gomez (items)')
    expect(model.active).toBeNull()
    expect(model.mode).toBeNull()
    expect(model.balanceDue).toBeNull()
    expect(model.nextBillDate).toBeNull()
    expect(model.lastInvoice).toBeNull()
  })
})

describe('accountRowOf', () => {
  it('takes the first row of a list read', () => {
    expect(accountRowOf({ items: [{ id: 'a1' }, { id: 'a2' }] })).toEqual({ id: 'a1' })
    expect(accountRowOf({ items: [] })).toBeNull()
    expect(accountRowOf(null)).toBeNull()
    expect(accountRowOf({ items: ['x'] })).toBeNull()
  })
})

describe('toBillingDay', () => {
  it('cuts a timestamp to its day and rejects anything else', () => {
    expect(toBillingDay('2027-01-05')).toBe('2027-01-05')
    expect(toBillingDay('2027-01-05T10:00:00Z')).toBe('2027-01-05')
    expect(toBillingDay('')).toBeNull()
    expect(toBillingDay(null)).toBeNull()
    expect(toBillingDay('next week')).toBeNull()
  })
})

describe('tag variants', () => {
  it('highlights grace and marks lapsed as an error', () => {
    expect(fundingStateVariant('funded')).toBe('success')
    expect(fundingStateVariant('grace')).toBe('warning')
    expect(fundingStateVariant('lapsed')).toBe('error')
  })

  it('maps the prepaid balance status like billing does', () => {
    expect(balanceStatusVariant('ok')).toBe('success')
    expect(balanceStatusVariant('low')).toBe('warning')
    expect(balanceStatusVariant('exhausted')).toBe('error')
  })
})

describe('formatAccountMoney', () => {
  it('formats like the CPQ subscription page (en-US currency format, whatever the UI language)', () => {
    expect(formatAccountMoney('1234.5', 'USD')).toBe('$1,234.50')
    // The page shows MRC 79900 COP as `COP 79,900`; the card must not show `115.081 COP` next to it.
    const hostPage = (amount: number, currency: string) => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount)
    expect(formatAccountMoney('115081', 'COP')).toBe(hostPage(115081, 'COP'))
    expect(formatAccountMoney('115081', 'COP')).toMatch(/^COP\s115,081/)
  })

  it('falls back for empty, unparseable or unknown-currency values', () => {
    expect(formatAccountMoney(null, 'USD')).toBe('-')
    expect(formatAccountMoney('abc', 'USD')).toBe('abc')
    expect(formatAccountMoney('10', null)).toBe('10')
    expect(formatAccountMoney('10', 'NOT-A-CURRENCY')).toBe('10 NOT-A-CURRENCY')
  })
})
