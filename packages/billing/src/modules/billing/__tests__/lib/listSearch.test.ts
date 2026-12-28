import type { EntityManager } from '@mikro-orm/postgresql'

const dictionaries: Record<string, Record<string, string>> = {
  en: { 'x.active': 'Active', 'x.inactive': 'Inactive' },
  pl: { 'x.active': 'Aktywny', 'x.inactive': 'Nieaktywny' },
}
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async (locale: string) => dictionaries[locale] ?? {}),
}))

import { NO_MATCH_ID, buildListSearch, searchFilter, searchSql, type SearchColumns } from '../../lib/listSearch'
import { buildAccountSearch } from '../../lib/accountSearch'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'

const COLUMNS: SearchColumns = {
  text: ['description'],
  ids: ['id'],
  account: 'bill_account_id',
  amounts: ['amount'],
  days: ['start'],
  periods: [{ start: 'period_start', end: 'period_end' }],
  labels: [{ field: 'is_active', options: [[true, 'x.active', 'Active'], [false, 'x.inactive', 'Inactive']] }],
}

function scope(rows: Array<{ id: string }> = [], organizationIds: string[] = [ORG]) {
  const execute = jest.fn(async (..._args: unknown[]) => rows as unknown[])
  return { execute, value: { em: { execute } as unknown as EntityManager, tenantId: TENANT, organizationIds } }
}

describe('buildListSearch', () => {
  it('is null without a term', async () => {
    expect(await buildListSearch('  ', COLUMNS, scope().value)).toBeNull()
    expect(await buildListSearch(undefined, COLUMNS, scope().value)).toBeNull()
  })

  it('finds rows by the account name, inside the caller scope', async () => {
    const { value, execute } = scope([{ id: ACCOUNT }])
    expect(await buildListSearch('Carlos', COLUMNS, value)).toEqual([
      { field: 'description', op: 'ilike', value: '%Carlos%' },
      { field: 'bill_account_id', op: 'in', value: [ACCOUNT] },
    ])
    expect(execute.mock.calls[0][1]).toEqual([TENANT, `{${ORG}}`, '%Carlos%'])
  })

  it('reads no account without an organization scope', async () => {
    const { value, execute } = scope([{ id: ACCOUNT }], [])
    await buildListSearch('Carlos', COLUMNS, value)
    expect(execute).not.toHaveBeenCalled()
  })

  it('matches a label in any UI language', async () => {
    const active = { field: 'is_active', op: 'in', value: [true] }
    expect(await buildListSearch('active', COLUMNS, scope().value)).toContainEqual(active)
    expect(await buildListSearch('aktyw', COLUMNS, scope().value)).toContainEqual(active)
  })

  it('matches amounts with either sign, and a day in dates and periods', async () => {
    expect(await buildListSearch('79,900.00', COLUMNS, scope().value)).toContainEqual({ field: 'amount', op: 'in', value: [79900, -79900] })
    const byDay = await buildListSearch('2027-01-16', COLUMNS, scope().value)
    expect(byDay).toContainEqual({ all: [{ field: 'start', op: 'gte', value: '2027-01-16' }, { field: 'start', op: 'lt', value: '2027-01-17' }] })
    // Shown as "Dec 16 - Jan 16", stored with the end on Jan 15.
    expect(byDay).toContainEqual({ all: [{ field: 'period_start', op: 'lt', value: '2027-01-17' }, { field: 'period_end', op: 'gte', value: '2027-01-15' }] })
  })
})

describe('rendering', () => {
  it('joins with OR and keeps the other filters', () => {
    expect(searchFilter(null)).toEqual({})
    expect(searchFilter([{ field: 'a', op: 'ilike', value: '%x%' }, { all: [{ field: 'b', op: 'gte', value: '1' }] }])).toEqual({
      $or: [{ a: { $ilike: '%x%' } }, { $and: [{ b: { $gte: '1' } }] }],
    })
    expect(searchSql([{ field: 'i.a', op: 'ilike', value: '%x%' }, { all: [{ field: 'i.b', op: 'gte', value: '1' }, { field: 'i.b', op: 'lt', value: '2' }] }, { field: 'i.c', op: 'in', value: [1, 2] }])).toEqual({
      sql: '(i.a ILIKE ? OR (i.b >= ? AND i.b < ?) OR i.c IN (?, ?))',
      params: ['%x%', '1', '2', 1, 2],
    })
  })

  it('selects nothing when the term fits no column', () => {
    expect(searchFilter([])).toEqual({ $and: [{ id: { $eq: NO_MATCH_ID } }] })
    expect(searchSql([])).toEqual({ sql: 'false', params: [] })
  })
})

describe('buildAccountSearch', () => {
  it('finds accounts by the customer name, which only the query engine can read', async () => {
    const query = jest.fn(async () => ({ items: [{ id: 'customer-1' }] }))
    expect(await buildAccountSearch('Valderrama', scope().value, { query })).toContainEqual({ field: 'customer_id', op: 'in', value: ['customer-1'] })
    expect(query).toHaveBeenCalledWith('customers:customer_entity', expect.objectContaining({ tenantId: TENANT, organizationIds: [ORG] }))
  })

  it('still searches the other columns when the customers module fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const query = jest.fn(async () => { throw new Error('no customers') })
    expect(await buildAccountSearch('Valderrama', scope().value, { query })).toContainEqual({ field: 'name', op: 'ilike', value: '%Valderrama%' })
    warn.mockRestore()
  })

  it('binds the computed money columns in the order of the SQL', async () => {
    const { value, execute } = scope()
    await buildAccountSearch('500', value, null, new Date('2026-12-28T00:00:00Z'))
    const [sql, params] = execute.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain('UNION')
    expect((sql.match(/\?/g) ?? []).length).toBe(params.length)
    expect(params).toEqual([TENANT, `{${ORG}}`, 500, -500, TENANT, `{${ORG}}`, 500, -500, '2026-12-28', 500, -500])
  })
})
