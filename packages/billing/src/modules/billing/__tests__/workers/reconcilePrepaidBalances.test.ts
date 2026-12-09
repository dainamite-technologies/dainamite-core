/**
 * Prepaid balance reconciliation worker (SPEC-002 P5), scheduled daily per
 * organization since xd-249 (decided 2026-12-01). Since the perf spec
 * 2026-12-08 (Phase 8) it scans every balance by keyset on `id`, in pages of
 * 1,000, each page on a fresh fork.
 */

jest.mock('../../lib/balanceLedger', () => ({ reconcileAccountBalance: jest.fn() }))

import handle, { metadata, RECONCILE_PAGE_SIZE } from '../../workers/reconcile-prepaid-balances'
import { reconcileAccountBalance } from '../../lib/balanceLedger'
import { BillingAccountBalance } from '../../data/entities'
import { RECONCILE_PREPAID_QUEUE } from '../../lib/billingSchedules'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

type BalanceRow = { id: string; tenantId: string; organizationId: string; billAccountId: string }

const rows: BalanceRow[] = [
  { id: 'b-0001', tenantId: TENANT, organizationId: ORG, billAccountId: 'acc-1' },
  { id: 'b-0002', tenantId: TENANT, organizationId: ORG_B, billAccountId: 'acc-2' },
]

/** In-memory model of the keyset query: scope filters, `id > cursor`, order by id, limit. */
function createEm(data: BalanceRow[] = rows) {
  const find = jest.fn(
    async (_entity: unknown, where: Record<string, unknown>, options: { limit: number; orderBy: Record<string, string> }) => {
      const after = (where.id as { $gt?: string } | undefined)?.$gt
      return data
        .filter(
          (row) =>
            (!where.tenantId || row.tenantId === where.tenantId) &&
            (!where.organizationId || row.organizationId === where.organizationId) &&
            (!after || row.id > after),
        )
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, options.limit)
    },
  )
  const forks: Array<{ find: typeof find; options?: { clear?: boolean } }> = []
  const em = {
    find,
    fork: jest.fn((options?: { clear?: boolean }) => {
      const fork = { find, options }
      forks.push(fork)
      return fork
    }),
    forks,
  }
  return em
}

const reconcile = reconcileAccountBalance as jest.MockedFunction<typeof reconcileAccountBalance>

describe('reconcile-prepaid-balances worker', () => {
  beforeEach(() => {
    reconcile.mockReset()
    reconcile.mockResolvedValue({ reconciled: true } as never)
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  it('consumes the queue the scheduler entry targets', () => {
    expect(metadata.queue).toBe(RECONCILE_PREPAID_QUEUE)
  })

  it('narrows the scan to one organization when the job names it', async () => {
    const em = createEm()
    await handle({ payload: { scope: { tenantId: TENANT, organizationId: ORG } } } as never, { resolve: () => em } as never)
    expect(em.find).toHaveBeenCalledWith(
      BillingAccountBalance,
      { tenantId: TENANT, organizationId: ORG },
      expect.objectContaining({ limit: RECONCILE_PAGE_SIZE, orderBy: { id: 'ASC' } }),
    )
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile.mock.calls[0][1]).toEqual({ tenantId: TENANT, organizationId: ORG, billAccountId: 'acc-1' })
  })

  it('a tenant row checks every organization of its tenant', async () => {
    const em = createEm()
    await handle({ payload: { scope: { tenantId: TENANT, organizationId: null } } } as never, { resolve: () => em } as never)
    expect(em.find.mock.calls[0][1]).toEqual({ tenantId: TENANT })
    expect(reconcile).toHaveBeenCalledTimes(2)
  })

  it('without a scope scans every organization, as before', async () => {
    const em = createEm()
    await handle({ payload: {} } as never, { resolve: () => em } as never)
    expect(em.find.mock.calls[0][1]).toEqual({})
    expect(reconcile).toHaveBeenCalledTimes(2)
  })

  it('logs drift and never mutates', async () => {
    reconcile.mockResolvedValueOnce({ reconciled: false, cachedBalance: '10', sumOfAmounts: '9', latestBalanceAfter: '9' } as never)
    const em = createEm()
    await handle({ payload: { scope: { tenantId: TENANT, organizationId: ORG } } } as never, { resolve: () => em } as never)
    expect(console.warn).toHaveBeenCalledWith('[billing/reconcile] balance drift detected', expect.objectContaining({ billAccountId: 'acc-1' }))
    expect(em).not.toHaveProperty('flush')
  })

  it('pages by keyset on id over more than 1,000 balances, keeping the scope filters, until the end', async () => {
    expect(RECONCILE_PAGE_SIZE).toBe(1_000)
    const many: BalanceRow[] = []
    for (let i = 0; i < 2_500; i += 1) {
      many.push({ id: `b-${String(i).padStart(5, '0')}`, tenantId: TENANT, organizationId: ORG, billAccountId: `acc-${i}` })
    }
    // Another tenant's balances never enter the scan.
    many.push({ id: 'b-00001x', tenantId: 'other-tenant', organizationId: ORG, billAccountId: 'acc-other' })
    const em = createEm(many)
    await handle({ payload: { scope: { tenantId: TENANT, organizationId: ORG } } } as never, { resolve: () => em } as never)

    expect(em.find).toHaveBeenCalledTimes(3)
    expect(em.find.mock.calls.map(([, where]) => where)).toEqual([
      { tenantId: TENANT, organizationId: ORG },
      { tenantId: TENANT, organizationId: ORG, id: { $gt: 'b-00999' } },
      { tenantId: TENANT, organizationId: ORG, id: { $gt: 'b-01999' } },
    ])
    expect(reconcile).toHaveBeenCalledTimes(2_500)
    expect(new Set(reconcile.mock.calls.map(([, ref]) => ref.billAccountId)).size).toBe(2_500)
    expect(reconcile.mock.calls.some(([, ref]) => ref.billAccountId === 'acc-other')).toBe(false)
    // No cap warning any more: every balance is checked.
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('reads each page on a fresh fork, never on the job EntityManager', async () => {
    const em = createEm()
    await handle({ payload: {} } as never, { resolve: () => em } as never)
    // 1 page fork + 1 fork per reconciled account, all cleared.
    expect(em.fork).toHaveBeenCalledTimes(3)
    expect(em.forks.every((fork) => fork.options?.clear === true)).toBe(true)
  })

  it('stops at the first short page; a full last page costs one more, empty, query', async () => {
    const exact: BalanceRow[] = []
    for (let i = 0; i < 1_000; i += 1) {
      exact.push({ id: `b-${String(i).padStart(5, '0')}`, tenantId: TENANT, organizationId: ORG, billAccountId: `acc-${i}` })
    }
    const em = createEm(exact)
    await handle({ payload: {} } as never, { resolve: () => em } as never)
    expect(em.find).toHaveBeenCalledTimes(2)
    expect(reconcile).toHaveBeenCalledTimes(1_000)

    const short = createEm()
    await handle({ payload: {} } as never, { resolve: () => short } as never)
    expect(short.find).toHaveBeenCalledTimes(1)
  })
})
