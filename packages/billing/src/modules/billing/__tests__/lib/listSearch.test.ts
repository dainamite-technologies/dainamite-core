import type { EntityManager } from '@mikro-orm/postgresql'
import { normalizeFilters } from '@open-mercato/shared/lib/query/join-utils'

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
      { field: 'description', op: 'words', value: 'Carlos' },
      { field: 'bill_account_id', op: 'in', value: [ACCOUNT] },
    ])
    expect(execute.mock.calls[0][1]).toEqual([TENANT, `{${ORG}}`, '%carlos%'])
  })

  it('does not match the name of the account the list is narrowed to: every row carries it', async () => {
    const { value } = scope([{ id: ACCOUNT }])
    expect(await buildListSearch('Carlos', COLUMNS, { ...value, billAccountId: ACCOUNT })).toEqual([
      { field: 'description', op: 'words', value: 'Carlos' },
    ])
  })

  it('reads no account without an organization scope', async () => {
    const { value, execute } = scope([{ id: ACCOUNT }], [])
    await buildListSearch('Carlos', COLUMNS, value)
    expect(execute).not.toHaveBeenCalled()
  })

  it('matches text of a query-engine list by its stored values, not by the token index', async () => {
    const { value, execute } = scope()
    execute.mockImplementation(async (sql) => (String(sql).startsWith('SELECT DISTINCT') ? [{ value: 'Internet 300' }] : []))
    const conditions = await buildListSearch('t 3', { table: 'billing_items', text: ['description'] }, value)
    expect(conditions).toEqual([{ field: 'description', op: 'in', value: ['Internet 300'] }])
    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain('FROM billing_items t')
    expect(params).toEqual([TENANT, `{${ORG}}`, '%t%', '%3%'])
  })

  it('ignores accents and word order, and reads one account when the list shows one', async () => {
    const { value, execute } = scope()
    await buildListSearch('Pérez  Łódź', { table: 'billing_items', text: ['description'], account: 'bill_account_id' }, { ...value, billAccountId: ACCOUNT })
    const [sql, params] = execute.mock.calls.find(([text]) => String(text).startsWith('SELECT DISTINCT')) as [string, unknown[]]
    expect(params).toEqual([TENANT, `{${ORG}}`, ACCOUNT, '%perez%', '%lodz%'])
    expect(sql.match(/\?/g)).toHaveLength(params.length)
    const [, accented, plain] = /translate\([^,]+, '([^']+)', '([^']+)'\)/.exec(sql) as RegExpExecArray
    expect(accented).toHaveLength(plain.length)
    expect(plain[accented.indexOf('é')]).toBe('e')
    expect(plain[accented.indexOf('Ł')]).toBe('l')
  })

  it('leaves letters without a plain form alone, and reads at most ten words', async () => {
    const { value, execute } = scope()
    const columns: SearchColumns = { table: 'billing_items', text: ['description'] }
    const wordsOf = async (term: string) => {
      execute.mockClear()
      await buildListSearch(term, columns, value)
      return (execute.mock.calls[0][1] as unknown[]).slice(2)
    }
    expect(await wordsOf('Nguyễn Сергей')).toEqual(['%nguyễn%', '%сергей%'])
    expect(await wordsOf('\u0301')).toEqual(['%\u0301%'])
    expect(await wordsOf('a '.repeat(50))).toHaveLength(10)
  })

  it('selects nothing for a short term no text holds, and reads no text without a tenant', async () => {
    const columns: SearchColumns = { table: 'billing_items', text: ['description'] }
    expect(await buildListSearch('03', columns, scope().value)).toEqual([])
    const { value, execute } = scope()
    expect(await buildListSearch('03', columns, { ...value, tenantId: null })).toEqual([])
    expect(execute).not.toHaveBeenCalled()
  })

  it('searches the tenant when the caller sees all organizations', async () => {
    const { value, execute } = scope([], [])
    await buildListSearch('fiber', { table: 'billing_items', text: ['description'] }, value)
    expect(execute.mock.calls[0][1]).toEqual([TENANT, '%fiber%'])
  })

  it('matches a label in any UI language', async () => {
    const active = { field: 'is_active', op: 'in', value: [true] }
    expect(await buildListSearch('active', COLUMNS, scope().value)).toContainEqual(active)
    expect(await buildListSearch('aktyw', COLUMNS, scope().value)).toContainEqual(active)
  })

  it('matches amounts with either sign, and a day in dates and periods', async () => {
    const byAmount = await buildListSearch('79,900.00', COLUMNS, scope().value)
    expect(byAmount).toContainEqual({ all: [{ field: 'amount', op: 'gte', value: 79899.995 }, { field: 'amount', op: 'lt', value: 79900.005 }] })
    expect(byAmount).toContainEqual({ all: [{ field: 'amount', op: 'gt', value: -79900.005 }, { field: 'amount', op: 'lte', value: -79899.995 }] })
    const byDay = await buildListSearch('2027-01-16', COLUMNS, scope().value)
    expect(byDay).toContainEqual({ all: [{ field: 'start', op: 'gte', value: '2027-01-16' }, { field: 'start', op: 'lt', value: '2027-01-17' }] })
    // Shown as "Dec 16 - Jan 16", stored with the end on Jan 15.
    expect(byDay).toContainEqual({ all: [{ field: 'period_start', op: 'lt', value: '2027-01-17' }, { field: 'period_end', op: 'gte', value: '2027-01-15' }] })
  })
})

describe('rendering', () => {
  it('joins with OR and keeps the other filters', () => {
    expect(searchFilter(null)).toEqual({})
    expect(searchFilter([{ field: 'a', op: 'exists', value: true }, { all: [{ field: 'b', op: 'gte', value: '1' }] }])).toEqual({
      $or: [{ a: { $exists: true } }, { $and: [{ b: { $gte: '1' } }] }],
    })
    expect(searchSql([{ field: 'i.a', op: 'exists', value: false }, { all: [{ field: 'i.b', op: 'gte', value: '1' }, { field: 'i.b', op: 'lt', value: '2' }] }, { field: 'i.c', op: 'in', value: [1, 2] }])).toEqual({
      sql: '(i.a IS NULL OR (i.b >= ? AND i.b < ?) OR i.c IN (?, ?))',
      params: ['1', '2', 1, 2],
    })
  })

  it('matches every word of a text in SQL, without accents, and refuses it on a query-engine list', () => {
    const { sql, params } = searchSql([{ field: 'p.payer_name', op: 'words', value: 'Pérez 50%' }])
    expect(sql.match(/lower\(translate\(p\.payer_name, /g)).toHaveLength(2)
    expect(sql).toContain(' AND ')
    expect(params).toEqual(['%perez%', '%50\\%%'])
    expect(() => searchFilter([{ field: 'name', op: 'words', value: 'x' }])).toThrow('table')
  })

  it('keeps the match when a list filter holds the same values', () => {
    const search = searchFilter([{ field: 'amount', op: 'in', value: [206] }, { field: 'id', op: 'in', value: [ACCOUNT] }])
    const filters = normalizeFilters({ $and: [{ id: { $in: [ACCOUNT] } }], ...search })
    expect(new Set(filters.map((filter) => filter.orGroup).filter(Boolean)).size).toBe(2)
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
    const { value, execute } = scope()
    execute.mockImplementation(async (sql) => (String(sql).includes('DISTINCT t.name') ? [{ value: 'Valderrama Home' }] : []))
    expect(await buildAccountSearch('Valderrama', value, { query })).toContainEqual({ field: 'name', op: 'in', value: ['Valderrama Home'] })
    warn.mockRestore()
  })

  it('binds the computed money columns in the order of the SQL', async () => {
    const { value, execute } = scope()
    await buildAccountSearch('500', value, null, new Date('2026-12-28T00:00:00Z'))
    const [sql, params] = execute.mock.calls.find(([text]) => String(text).includes('UNION')) as unknown as [string, unknown[]]
    expect((sql.match(/\?/g) ?? []).length).toBe(params.length)
    const range = [499.5, 500.5, -500.5, -499.5]
    expect(params).toEqual([TENANT, `{${ORG}}`, ...range, '2026-12-28', TENANT, `{${ORG}}`, ...range, ...range])
  })
})
