/** Columns of the accounts list that live in other tables (Walix iteration 5, B1). */
import type { EntityManager } from '@mikro-orm/postgresql'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ loadDictionary: jest.fn(async () => ({})) }))

import { buildAccountSearch } from '../../lib/accountSearch'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'

function scope(organizationIds: string[] = [ORG], tenantId: string | null = TENANT) {
  const execute = jest.fn<Promise<unknown[]>, unknown[]>(async (sql) =>
    String(sql).startsWith('SELECT DISTINCT') ? [] : [{ bill_account_id: ACCOUNT }],
  )
  return { execute, value: { em: { execute } as unknown as EntityManager, tenantId, organizationIds } }
}

/** Calls that read other tables than the list's own texts. */
function computedCalls(execute: jest.Mock): unknown[][] {
  return execute.mock.calls.filter(([sql]) => !String(sql).startsWith('SELECT DISTINCT'))
}

const found = { field: 'id', op: 'in', value: [ACCOUNT] }

it('is null without a term and reads nothing', async () => {
  const { value, execute } = scope()
  expect(await buildAccountSearch(' ', value, null)).toBeNull()
  expect(execute).not.toHaveBeenCalled()
})

it('finds accounts by the funding state in words', async () => {
  const { value, execute } = scope()
  expect(await buildAccountSearch('lapsed', value, null)).toContainEqual(found)
  const [sql, params] = computedCalls(execute)[0]
  expect(sql).toContain('billing_account_funding')
  expect(sql).not.toContain('UNION')
  expect(params).toEqual([TENANT, `{${ORG}}`, 'lapsed'])
})

it('finds accounts by the last day of grace and by the next bill date', async () => {
  const { value, execute } = scope()
  const conditions = await buildAccountSearch('2027-01-22', value, null)
  expect(conditions).toContainEqual(found)
  expect(conditions).toContainEqual({
    all: [{ field: 'next_bill_date', op: 'gte', value: '2027-01-22' }, { field: 'next_bill_date', op: 'lt', value: '2027-01-23' }],
  })
  expect(computedCalls(execute)[0][1]).toEqual([TENANT, `{${ORG}}`, '2027-01-22', '2027-01-23'])
})

it('finds accounts by the Billing column: state words, and the billed-through day in both period end modes', async () => {
  const today = new Date('2026-12-28T10:00:00Z')
  const active = { field: 'is_active', op: 'in', value: [true] }
  const ahead = { field: 'next_bill_date', op: 'gte', value: '2026-12-29' }
  const search = (term: string) => buildAccountSearch(term, scope().value, null, today)
  expect(await search('Due since')).toContainEqual({ all: [active, { field: 'next_bill_date', op: 'lt', value: '2026-12-29' }] })
  expect(await search('not billed')).toContainEqual({ all: [active, ahead, { field: 'last_bill_date', op: 'exists', value: false }] })
  expect(await search('Billed through')).toContainEqual({ all: [active, ahead, { field: 'last_bill_date', op: 'exists', value: true }] })
  expect(await search('Dec 20, 2026')).toContainEqual({
    all: [active, ahead, { field: 'last_bill_date', op: 'gte', value: '2026-12-19' }, { field: 'last_bill_date', op: 'lt', value: '2026-12-21' }],
  })
})

it('reads the other tables only for a term they can hold', async () => {
  const { value, execute } = scope()
  expect(await buildAccountSearch('Carlos', value, null)).not.toContainEqual(found)
  expect(computedCalls(execute)).toEqual([])
})

it.each([
  ['organization', scope([])],
  ['tenant', scope([ORG], null)],
])('reads no other table without a %s, customers included', async (_name, { value, execute }) => {
  const query = jest.fn(async () => ({ items: [{ id: 'customer-1' }] }))
  const conditions = await buildAccountSearch('500', value, { query })
  expect(conditions).not.toContainEqual(found)
  expect(computedCalls(execute)).toEqual([])
  expect(query).not.toHaveBeenCalled()
})
