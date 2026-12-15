import { ACCOUNT_FINANCIALS_SQL } from '../../lib/accountFinancials'
import { NEEDS_ATTENTION_AMONG_SQL } from '../../lib/accountIssues'
import {
  CUSTOMER_BALANCES_SQL,
  CUSTOMER_INVOICE_COUNT_SQL,
  CUSTOMER_PAYMENT_COUNT_SQL,
  getCustomerBillingSummary,
} from '../../lib/customerSummary'

const scope = { tenantId: 't-1', organizationId: 'o-1' }
const options = { includeInvoices: true, includePayments: true, today: new Date('2026-12-15T10:00:00Z') }
const account = (id: string, currency_code: string, billing_mode: string, is_active = true) => ({ id, currency_code, billing_mode, is_active })

function emWith(accounts: unknown[], rows: Record<string, unknown[]> = {}) {
  const execute = jest.fn(async (sql: string, _params: unknown[]) => (sql.includes('FROM billing_accounts\n') ? accounts : (rows[sql] ?? [])))
  return { em: { execute } as never, execute }
}

describe('getCustomerBillingSummary (Walix iteration 3, B4)', () => {
  it('sums per currency, never across currencies', async () => {
    const { em, execute } = emWith(
      [account('a-1', 'USD', 'prepaid'), account('a-2', 'USD', 'prepaid', false), account('a-3', 'EUR', 'postpaid'), account('a-4', 'USD', 'postpaid')],
      {
        [ACCOUNT_FINANCIALS_SQL]: [
          { bill_account_id: 'a-3', balance_due: '0.1', overdue_amount: '0' },
          { bill_account_id: 'a-4', balance_due: '100.25', overdue_amount: '40' },
          { bill_account_id: 'a-1', balance_due: '0.5', overdue_amount: '0' },
        ],
        [CUSTOMER_BALANCES_SQL]: [
          { bill_account_id: 'a-1', balance: '0.1' },
          { bill_account_id: 'a-2', balance: '0.2' },
        ],
        [NEEDS_ATTENTION_AMONG_SQL]: [{ bill_account_id: 'a-4' }],
        [CUSTOMER_INVOICE_COUNT_SQL]: [{ total: 7 }],
        [CUSTOMER_PAYMENT_COUNT_SQL]: [{ total: 3 }],
      },
    )
    await expect(getCustomerBillingSummary(em, scope, { customerId: 'c-1', customerKind: 'company' }, options)).resolves.toEqual({
      accounts: { total: 4, active: 3, needs_attention: 1 },
      totals: [
        { currency_code: 'EUR', prepaid_balance: null, balance_due: '0.1000', overdue_amount: '0.0000' },
        { currency_code: 'USD', prepaid_balance: '0.3000', balance_due: '100.7500', overdue_amount: '40.0000' },
      ],
      invoice_count: 7,
      payment_count: 3,
    })
    const [accountsSql, accountsParams] = execute.mock.calls[0]
    expect(accountsSql).toContain('deleted_at IS NULL')
    expect(accountsSql).toContain('customer_kind = ?')
    expect(accountsParams).toEqual(['t-1', 'o-1', 'c-1', 'company'])
    // One query per figure, whatever the number of accounts.
    expect(execute).toHaveBeenCalledTimes(6)
    expect(CUSTOMER_INVOICE_COUNT_SQL).toContain('test_run = false')
  })

  it('a prepaid account that never moved has balance 0, not "no prepaid account"', async () => {
    const { em } = emWith([account('a-1', 'EUR', 'prepaid')])
    const summary = await getCustomerBillingSummary(em, scope, { customerId: 'c-1' }, options)
    expect(summary.totals).toEqual([{ currency_code: 'EUR', prepaid_balance: '0.0000', balance_due: '0.0000', overdue_amount: '0.0000' }])
  })

  it('reads no count the caller may not see, and no balance without a prepaid account', async () => {
    const { em, execute } = emWith([account('a-1', 'EUR', 'postpaid')])
    const summary = await getCustomerBillingSummary(em, scope, { customerId: 'c-1' }, { ...options, includeInvoices: false, includePayments: false })
    expect(summary).toMatchObject({ invoice_count: null, payment_count: null })
    const queries = execute.mock.calls.map(([sql]) => sql)
    for (const sql of [CUSTOMER_INVOICE_COUNT_SQL, CUSTOMER_PAYMENT_COUNT_SQL, CUSTOMER_BALANCES_SQL]) expect(queries).not.toContain(sql)
  })

  it('a customer without billing accounts: zeros and empty totals from one query', async () => {
    const { em, execute } = emWith([])
    await expect(getCustomerBillingSummary(em, scope, { customerId: 'c-1' }, { ...options, includePayments: false })).resolves.toEqual({
      accounts: { total: 0, active: 0, needs_attention: 0 },
      totals: [],
      invoice_count: 0,
      payment_count: null,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][1]).toEqual(['t-1', 'o-1', 'c-1'])
  })
})
