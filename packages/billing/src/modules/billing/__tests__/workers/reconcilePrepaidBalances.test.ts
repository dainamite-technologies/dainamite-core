/**
 * Prepaid balance reconciliation worker (SPEC-002 P5), scheduled daily per
 * organization since xd-249 (decided 2026-12-01).
 */

jest.mock('../../lib/balanceLedger', () => ({ reconcileAccountBalance: jest.fn() }))

import handle, { metadata } from '../../workers/reconcile-prepaid-balances'
import { reconcileAccountBalance } from '../../lib/balanceLedger'
import { BillingAccountBalance } from '../../data/entities'
import { RECONCILE_PREPAID_QUEUE } from '../../lib/billingSchedules'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const rows = [
  { tenantId: TENANT, organizationId: ORG, billAccountId: 'acc-1' },
  { tenantId: TENANT, organizationId: ORG_B, billAccountId: 'acc-2' },
]

function createEm() {
  const em = {
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) =>
      rows.filter(
        (row) =>
          (!where.tenantId || row.tenantId === where.tenantId) &&
          (!where.organizationId || row.organizationId === where.organizationId),
      ),
    ),
    fork: jest.fn((): unknown => em),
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
      expect.objectContaining({ limit: 10_000 }),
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
})
