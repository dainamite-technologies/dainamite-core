/**
 * `customerId` / `customerKind` on `GET /api/billing/invoices` and
 * `/payments` (spec 2026-12-15 iteration 3, B4): every billing account of one
 * customer, scoped to the tenant and organization, with the parameters in the
 * order of their placeholders.
 */

const execute = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { fork: () => ({ execute }) }
      throw new Error(`unexpected ${name}`)
    },
  })),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'u-1', tenantId: 't-1', orgId: 'o-1' })),
}))
jest.mock('@open-mercato/shared/lib/auth/organizationScope', () => ({
  resolveActiveOrganizationId: jest.fn(() => 'o-1'),
  organizationScopeRequiredResponse: jest.fn(),
}))

import { GET as listInvoices } from '../../api/invoices/route'
import { GET as listPayments } from '../../api/payments/route'

/** The list queries: `search` first looks accounts up by name. */
const listCalls = () => execute.mock.calls.filter(([sql]) => !String(sql).startsWith('SELECT a.id'))

beforeEach(() => {
  execute.mockReset()
  execute.mockImplementation(async (sql: string) => (sql.startsWith('SELECT COUNT') ? [{ total: 0 }] : []))
})

const ROUTES = [
  ['invoices', listInvoices, 'i'],
  ['payments', listPayments, 'p'],
] as const

describe.each(ROUTES)('GET /api/billing/%s customer filter', (name, GET, alias) => {
  const call = (query: string) => GET(new Request(`http://localhost/api/billing/${name}?${query}`))

  it('narrows to the not deleted accounts of the customer, inside the caller scope', async () => {
    expect((await call('customerId=cust-1&customerKind=person')).status).toBe(200)
    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain(
      `${alias}.bill_account_id IN (SELECT ca.id FROM billing_accounts ca WHERE ca.tenant_id = ? AND ca.organization_id = ?` +
        ' AND ca.customer_id = ? AND ca.customer_kind = ? AND ca.deleted_at IS NULL)',
    )
    expect(params).toEqual(['t-1', 'o-1', 't-1', 'o-1', 'cust-1', 'person'])
  })

  it('takes the customer without a kind, and no clause without a customer', async () => {
    await call('customerId=cust-1')
    expect(execute.mock.calls[0][0]).not.toContain('ca.customer_kind')
    execute.mockClear()
    await call('page=1')
    expect(execute.mock.calls[0][0]).not.toContain('billing_accounts ca')
  })

  it('refuses a kind without a customer and an unknown kind (400), without a query', async () => {
    expect((await call('customerKind=person')).status).toBe(400)
    expect((await call('customerId=cust-1&customerKind=lead')).status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })

  it('binds one value per placeholder in both queries', async () => {
    await call('customerId=cust-1&customerKind=company&search=x')
    for (const [sql, params] of execute.mock.calls) expect((sql.match(/\?/g) ?? []).length).toBe(params.length)
  })
})

it('keeps the parameter order with overdue, due dates and search on invoices', async () => {
  await listInvoices(
    new Request('http://localhost/api/billing/invoices?customerId=cust-1&testRun=false&overdue=true&dueFrom=2026-12-01&search=INV'),
  )
  const today = new Date().toISOString().slice(0, 10)
  expect(listCalls()[0][1]).toEqual(['t-1', 'o-1', false, 't-1', 'o-1', 'cust-1', today, '2026-12-01', '%inv%', '%inv%', 'invoice'])
})

it('filters invoices on the email delivery state without shifting parameters', async () => {
  const res = await listInvoices(new Request('http://localhost/api/billing/invoices?delivery=failed&search=INV'))
  expect(res.status).toBe(200)
  const [countSql, countParams] = listCalls()[0]
  expect(countSql).toContain(`i.delivery_status = 'failed'`)
  expect(countParams).toEqual(['t-1', 'o-1', '%inv%', '%inv%', 'invoice'])
  const [itemsSql, itemsParams] = listCalls()[1]
  expect(itemsSql).toContain('AS delivery_status')
  expect((itemsSql.match(/\?/g) ?? []).length).toBe(itemsParams.length)
})

it('refuses an unknown delivery state (400)', async () => {
  expect((await listInvoices(new Request('http://localhost/api/billing/invoices?delivery=bounced'))).status).toBe(400)
})
