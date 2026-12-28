import {
  ACCOUNT_FUNDING_SQL,
  ACCOUNT_LIST_JOINS,
  NEEDS_ATTENTION_ACCOUNT_IDS_SQL,
  NO_MATCH_ID,
  SHORTFALL_ACCOUNT_IDS_SQL,
  SUSPENDED_ACCOUNT_IDS_SQL,
  buildAccountListFilters,
  enrichAccountListRows,
  fetchAccountFunding,
  fetchNeedsAttentionAccountIds,
  fetchNeedsAttentionAmong,
  fetchShortfallAccountIds,
  fetchSuspendedAccountIds,
  intersectIds,
} from '../../lib/accountIssues'
import { billingAccountListQuerySchema } from '../../data/validators'

const scope = { tenantId: 't-1', organizationIds: ['o-1', 'o-2'] }
const TODAY = new Date('2026-12-15T10:00:00Z')

function emReturning(rows: unknown[] = []) {
  const execute = jest.fn(async () => rows)
  return { em: { execute } as never, execute }
}

describe('account issue id queries (spec 2026-12-15 B1)', () => {
  it('hasShortfall: open reservations holding less than the requirement, tenant and organizations bound', async () => {
    const { em, execute } = emReturning([{ bill_account_id: 'a-1' }])
    expect(await fetchShortfallAccountIds(em, scope)).toEqual(['a-1'])
    expect(execute).toHaveBeenCalledWith(SHORTFALL_ACCOUNT_IDS_SQL, ['t-1', '{o-1,o-2}'])
    expect(SHORTFALL_ACCOUNT_IDS_SQL).toContain("r.status = 'open' AND r.requirement > r.reserved")
    expect(SHORTFALL_ACCOUNT_IDS_SQL).toContain('r.tenant_id = ? AND r.organization_id = ANY(?::uuid[])')
  })

  it('suspended: a live item with a non-deleted suspended period covering today', async () => {
    const { em, execute } = emReturning([{ bill_account_id: 'a-2' }])
    expect(await fetchSuspendedAccountIds(em, scope, TODAY)).toEqual(['a-2'])
    expect(execute).toHaveBeenCalledWith(SUSPENDED_ACCOUNT_IDS_SQL, ['t-1', '{o-1,o-2}', '2026-12-15', '2026-12-15', '2026-12-15'])
    expect(SUSPENDED_ACCOUNT_IDS_SQL).toContain("p.status = 'suspended' AND p.deleted_at IS NULL")
    expect(SUSPENDED_ACCOUNT_IDS_SQL).toContain('p.from_date <= ?::date AND (p.to_date IS NULL OR p.to_date >= ?::date)')
    expect(SUSPENDED_ACCOUNT_IDS_SQL).toContain('i.deleted_at IS NULL AND i.is_active = true')
  })

  it('needsAttention: one UNION of shortfall, grace / lapsed, suspended and overdue, params in clause order', async () => {
    const { em, execute } = emReturning([{ bill_account_id: 'a-1' }, { bill_account_id: 'a-3' }])
    expect(await fetchNeedsAttentionAccountIds(em, scope, TODAY)).toEqual(['a-1', 'a-3'])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(NEEDS_ATTENTION_ACCOUNT_IDS_SQL, [
      't-1', '{o-1,o-2}', // shortfall
      't-1', '{o-1,o-2}', // funding grace / lapsed
      't-1', '{o-1,o-2}', '2026-12-15', '2026-12-15', '2026-12-15', // suspended
      't-1', '{o-1,o-2}', '2026-12-15', // overdue
    ])
    expect(NEEDS_ATTENTION_ACCOUNT_IDS_SQL.match(/\nUNION\n/g)).toHaveLength(3)
    expect(NEEDS_ATTENTION_ACCOUNT_IDS_SQL).toContain("f.state IN ('grace', 'lapsed')")
    expect(NEEDS_ATTENTION_ACCOUNT_IDS_SQL).toContain('i.test_run = false')
    // Every `?` has a bound value.
    expect(NEEDS_ATTENTION_ACCOUNT_IDS_SQL.match(/\?/g)).toHaveLength(12)
  })

  it('needs attention among given accounts: the same rule, narrowed in SQL (iteration 3, B4)', async () => {
    const { em, execute } = emReturning([{ bill_account_id: 'a-1' }])
    expect(await fetchNeedsAttentionAmong(em, scope, ['a-1', 'a-2'], TODAY)).toEqual(['a-1'])
    const [sql, params] = execute.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain(NEEDS_ATTENTION_ACCOUNT_IDS_SQL)
    expect(params).toHaveLength(13)
    expect(sql.match(/\?/g)).toHaveLength(13)
    expect(params[12]).toBe('{a-1,a-2}')
    expect(await fetchNeedsAttentionAmong(em, scope, [], TODAY)).toEqual([])
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('reads nothing without an organization scope (fail closed)', async () => {
    const { em, execute } = emReturning()
    const none = { tenantId: 't-1', organizationIds: [] }
    expect(await fetchShortfallAccountIds(em, none)).toEqual([])
    expect(await fetchSuspendedAccountIds(em, none)).toEqual([])
    expect(await fetchNeedsAttentionAccountIds(em, none)).toEqual([])
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('intersectIds', () => {
  it('ignores unset lists and returns null when none is set', () => {
    expect(intersectIds([])).toBeNull()
    expect(intersectIds([null, undefined])).toBeNull()
    expect(intersectIds([null, ['a', 'b']])).toEqual(['a', 'b'])
  })

  it('keeps ids present in every list, in the order of the first, without duplicates', () => {
    expect(intersectIds([['c', 'a', 'b', 'a'], ['a', 'b', 'x'], ['b', 'a']])).toEqual(['a', 'b'])
    expect(intersectIds([['a'], []])).toEqual([])
  })
})

describe('buildAccountListFilters', () => {
  const ctx = (overrides: Record<string, unknown> = {}) => ({
    em: {} as never,
    tenantId: 't-1',
    organizationIds: ['o-1'],
    today: TODAY,
    ...overrides,
  })
  const fetchers = (lists: Partial<Record<'overdue' | 'shortfall' | 'suspended' | 'needsAttention', string[]>>) => ({
    overdue: jest.fn(async () => lists.overdue ?? []),
    shortfall: jest.fn(async () => lists.shortfall ?? []),
    suspended: jest.fn(async () => lists.suspended ?? []),
    needsAttention: jest.fn(async () => lists.needsAttention ?? []),
  })

  it('keeps `?id=` alone as an equality (the detail page read)', async () => {
    const f = fetchers({})
    expect(await buildAccountListFilters({ id: 'a-1' }, ctx(), f)).toEqual({ id: { $eq: 'a-1' } })
    expect(f.overdue).not.toHaveBeenCalled()
  })

  it('intersects every id-list filter and `?id=`', async () => {
    const f = fetchers({ overdue: ['a-1', 'a-2', 'a-3'], shortfall: ['a-2', 'a-3'], suspended: ['a-3', 'a-2'], needsAttention: ['a-2', 'a-3'] })
    const filters = await buildAccountListFilters(
      { hasOverdue: true, hasShortfall: true, suspended: true, needsAttention: true },
      ctx(),
      f,
    )
    expect(filters).toEqual({ id: { $in: ['a-2', 'a-3'] } })
    expect(f.overdue).toHaveBeenCalledWith({}, { tenantId: 't-1', organizationIds: ['o-1'] }, TODAY)
    expect(f.shortfall).toHaveBeenCalledWith({}, { tenantId: 't-1', organizationIds: ['o-1'] })

    const withId = await buildAccountListFilters({ needsAttention: true, id: 'a-3' }, ctx(), f)
    expect(withId).toEqual({ id: { $in: ['a-3'] } })
  })

  it('narrows to no row when the intersection is empty or `?id=` is outside it', async () => {
    const f = fetchers({ shortfall: ['a-1'], suspended: ['a-2'] })
    expect(await buildAccountListFilters({ hasShortfall: true, suspended: true }, ctx(), f)).toEqual({ id: { $in: [NO_MATCH_ID] } })
    expect(await buildAccountListFilters({ hasShortfall: true, id: 'a-9' }, ctx(), f)).toEqual({ id: { $in: [NO_MATCH_ID] } })
  })

  it('matches nothing without a scope, and never queries', async () => {
    const f = fetchers({ needsAttention: ['a-1'] })
    expect(await buildAccountListFilters({ needsAttention: true }, ctx({ organizationIds: [] }), f)).toEqual({
      id: { $in: [NO_MATCH_ID] },
    })
    expect(await buildAccountListFilters({ needsAttention: true }, ctx({ tenantId: null }), f)).toEqual({
      id: { $in: [NO_MATCH_ID] },
    })
    expect(f.needsAttention).not.toHaveBeenCalled()
  })

  it('filters the funding state through the funding join (no id list)', async () => {
    const f = fetchers({})
    const query = billingAccountListQuerySchema.parse({ fundingState: 'grace, lapsed,grace' })
    expect(await buildAccountListFilters(query, ctx(), f)).toEqual({ 'funding.state': { $in: ['grace', 'lapsed'] } })
    expect(ACCOUNT_LIST_JOINS).toEqual([
      expect.objectContaining({ alias: 'funding', table: 'billing_account_funding', from: { field: 'id' }, to: { field: 'bill_account_id' } }),
    ])
  })

  it('keeps the existing column filters', async () => {
    const filters = await buildAccountListFilters(
      { customerKind: 'person', currencyCode: 'eur', billCycle: 'monthly', billingMode: 'prepaid', isActive: false, search: ' 50%_off ' },
      ctx({ em: { execute: async (sql: string) => (sql.includes('DISTINCT t.name') ? [{ value: '50%_off deal' }] : []) } }),
      fetchers({}),
    )
    expect(filters).toEqual({
      customer_kind: { $eq: 'person' },
      currency_code: { $eq: 'EUR' },
      bill_cycle: { $eq: 'monthly' },
      billing_mode: { $eq: 'prepaid' },
      is_active: { $eq: false },
      $or: expect.arrayContaining([{ name: { $in: ['50%_off deal', '50%_off deal'] } }]),
    })
  })
})

describe('billingAccountListQuerySchema attention filters', () => {
  it('accepts a comma-separated or array funding state and literal booleans', () => {
    expect(billingAccountListQuerySchema.parse({ fundingState: 'not_started,funded' }).fundingState).toEqual(['not_started', 'funded'])
    expect(billingAccountListQuerySchema.parse({ fundingState: ['lapsed'] }).fundingState).toEqual(['lapsed'])
    expect(billingAccountListQuerySchema.parse({ fundingState: '' }).fundingState).toBeUndefined()
    const parsed = billingAccountListQuerySchema.parse({ hasShortfall: 'true', suspended: 'false', needsAttention: 'yes' })
    expect(parsed.hasShortfall).toBe(true)
    expect(parsed.suspended).toBe(false)
    expect(parsed.needsAttention).toBeUndefined()
  })

  it('rejects an unknown funding state', () => {
    expect(() => billingAccountListQuerySchema.parse({ fundingState: 'grace,unfunded' })).toThrow()
  })
})

describe('fetchAccountFunding / enrichAccountListRows', () => {
  it('runs ONE query for the page with the parameters in placeholder order', async () => {
    const { em, execute } = emReturning([
      {
        bill_account_id: 'a-1',
        funding_state: 'grace',
        grace_until: '2026-12-20',
        unfunded_from: '2026-12-01',
        shortfall: '12.5',
        suspended_items: 2,
      },
    ])
    const result = await fetchAccountFunding(em, scope, ['a-1', 'a-2'], TODAY)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(ACCOUNT_FUNDING_SQL, [
      't-1', '2026-12-15', '2026-12-15', '2026-12-15',
      '{a-1,a-2}',
      't-1', '{o-1,o-2}',
      't-1', '{o-1,o-2}',
    ])
    expect(ACCOUNT_FUNDING_SQL.match(/\?/g)).toHaveLength(9)
    expect(result.get('a-1')).toEqual({
      funding_state: 'grace',
      grace_until: '2026-12-20',
      unfunded_from: '2026-12-01',
      shortfall: '12.5000',
      suspended_items: 2,
    })
  })

  it('skips the query for an empty page', async () => {
    const { em, execute } = emReturning()
    expect((await fetchAccountFunding(em, scope, [])).size).toBe(0)
    expect(execute).not.toHaveBeenCalled()
  })

  it('maps rows onto the page: nulls without a funding row or reservation, dates as days', async () => {
    const { em, execute } = emReturning([
      {
        bill_account_id: 'a-1',
        funding_state: 'funded',
        grace_until: null,
        unfunded_from: null,
        shortfall: '0',
        suspended_items: '0',
      },
      {
        bill_account_id: 'a-2',
        funding_state: null,
        grace_until: new Date('2026-12-31T00:00:00Z'),
        unfunded_from: null,
        shortfall: null,
        suspended_items: '1',
      },
    ])
    const items: Array<Record<string, unknown>> = [
      { id: 'a-1', tenant_id: 't-1', organization_id: 'o-1' },
      { id: 'a-2', tenant_id: 't-1', organization_id: 'o-2' },
      { id: 'a-3', tenant_id: 't-1', organization_id: 'o-1' },
    ]
    await enrichAccountListRows(items, em, TODAY)
    // The organizations of the page's rows, once each.
    expect((execute.mock.calls[0] as unknown[])[1]).toEqual([
      't-1', '2026-12-15', '2026-12-15', '2026-12-15', '{a-1,a-2,a-3}', 't-1', '{o-1,o-2}', 't-1', '{o-1,o-2}',
    ])
    expect(items[0]).toMatchObject({ funding_state: 'funded', shortfall: '0.0000', suspended_items: 0, grace_until: null })
    expect(items[1]).toMatchObject({ funding_state: null, shortfall: null, suspended_items: 1, grace_until: '2026-12-31' })
    expect(items[2]).toMatchObject({
      funding_state: null,
      grace_until: null,
      unfunded_from: null,
      shortfall: null,
      suspended_items: 0,
    })
  })

  it('does nothing for an empty page', async () => {
    const { em, execute } = emReturning()
    await enrichAccountListRows([], em)
    expect(execute).not.toHaveBeenCalled()
  })
})
