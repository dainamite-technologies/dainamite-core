/**
 * `?search=` of the CRUD lists (Walix iteration 5, B1): each route passes the
 * columns its list shows, next to its other filters. The CRUD factory is
 * mocked to capture `buildFilters`; conditions run through the platform's own
 * filter normalization where the combination matters.
 */
type Ctx = Record<string, unknown>
type Config = { list: { buildFilters: (query: Record<string, unknown>, ctx: Ctx) => Promise<Record<string, unknown>> } }
const mockConfigs: Config[] = []
jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((config: unknown) => {
    mockConfigs.push(config as Config)
    return { GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/i18n/server'),
  loadDictionary: jest.fn(async () => ({})),
}))

const ORG = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'

// Outcomes are searched inside one run or one account.
const RUN = '11111111-1111-4111-8111-111111111111'
const within = (route: string) => (route === 'run-outcomes' ? { billRunId: RUN } : {})

// A search branch repeats its first value (see `toBranch` in lib/listSearch.ts).
function filtersOf(route: string, query: Record<string, unknown>, accounts: string[] = [], texts: string[] = []) {
  mockConfigs.length = 0
  jest.isolateModules(() => {
    jest.requireActual(`../../api/${route}/route`)
  })
  const em = { execute: jest.fn(async (sql: string) =>
    sql.startsWith('SELECT DISTINCT') ? texts.map((value) => ({ value })) : accounts.map((id) => ({ id })),
  ) }
  const ctx = { container: { resolve: () => em }, auth: { tenantId: 't-1' }, organizationIds: [ORG] }
  return mockConfigs[0].list.buildFilters(query, ctx)
}

it.each([
  ['items', 'recurring', { type: { $in: ['recurring', 'recurring'] } }],
  ['topups', 'captured', { status: { $in: ['captured', 'captured'] } }],
  ['transactions', '500', { $and: [{ balance_after: { $gte: 499.5 } }, { balance_after: { $lt: 500.5 } }] }],
  ['statements', '500', { $and: [{ closing_balance: { $gt: -500.5 } }, { closing_balance: { $lte: -499.5 } }] }],
  ['runs', 'dry', { dry_run: { $in: [true, true] } }],
  ['usage', '12.5', { quantity: { $in: [12.5, 12.5] } }],
  ['usage', 'unrated', { rated_in_bill_run_id: { $exists: false } }],
  ['usage', 'rated', { rated_in_bill_run_id: { $exists: true } }],
  ['run-outcomes', 'skipped', { status: { $in: ['skipped_existing_draft', 'skipped_existing_statement', 'skipped_existing_draft'] } }],
])('%s: search "%s" reaches a visible column', async (route, search, condition) => {
  expect((await filtersOf(route, { ...within(route), search })).$or).toContainEqual(condition)
})

it.each(['items', 'topups', 'transactions', 'statements', 'usage', 'run-outcomes'])('%s: search finds the account name', async (route) => {
  expect((await filtersOf(route, { ...within(route), search: 'Carlos' }, [ACCOUNT])).$or).toContainEqual({ bill_account_id: { $in: [ACCOUNT, ACCOUNT] } })
})

it.each(['items', 'topups', 'transactions', 'statements', 'runs', 'usage', 'run-outcomes'])('%s: no search adds no condition', async (route) => {
  expect(await filtersOf(route, { search: ' ' })).toEqual({})
})

it('runs: finds a run by the name the list shows, and nothing for a word no column has', async () => {
  const day = { $and: [{ as_of_date: { $gte: '2026-12-16' } }, { as_of_date: { $lt: '2026-12-17' } }] }
  expect((await filtersOf('runs', { search: 'BILL_RUN_2026-12-16' })).$or).toContainEqual(day)
  expect(await filtersOf('runs', { search: 'zzz' })).toMatchObject({ $and: [{ id: { $eq: expect.any(String) } }] })
})

it('items: the charge timing matches recurring items only, as the list shows it', async () => {
  expect((await filtersOf('items', { search: 'in advance' })).$or).toContainEqual({
    $and: [{ type: { $in: ['recurring'] } }, { charge_timing: { $in: ['in_advance'] } }],
  })
})

it('items: search keeps the activeAt window', async () => {
  const activeAt = new Date('2026-12-16T00:00:00Z')
  const filters = await filtersOf('items', { activeAt, search: 'fiber' }, [], ['Home fiber'])
  expect(filters.bill_start_date).toEqual({ $lte: activeAt })
  // Both the end of the window and the search must still narrow the list.
  const text = JSON.stringify(filters)
  expect(text).toContain('Home fiber')
  expect(text).toContain(JSON.stringify({ bill_end_date: { $gte: activeAt } }))
})
