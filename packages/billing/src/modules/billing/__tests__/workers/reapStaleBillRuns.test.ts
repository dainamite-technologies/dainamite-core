/**
 * xd-249 (decided 2026-12-01): a Bill Run is reaped only when it has been
 * running past the threshold AND its tenant lock is not held.
 */

jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})

import { invalidateBillingListCache } from '../../lib/crudListCache'
import handle, {
  REAPER_MESSAGE,
  STALE_THRESHOLD_MS,
  metadata,
  reapStaleBillRuns,
} from '../../workers/reap-stale-bill-runs'
import { REAP_STALE_RUNS_QUEUE } from '../../lib/billingSchedules'
import { buildLockKey } from '../../lib/tenantLock'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '44444444-4444-4444-8444-444444444444'
const ORG = '22222222-2222-4222-8222-222222222222'
const NOW = new Date('2026-12-01T10:00:00Z')

type Run = { id: string; tenantId: string; organizationId: string; status: string; startedAt: Date; summary: Record<string, unknown> | null; finishedAt?: Date; updatedAt?: Date }

function staleRun(id: string, tenantId = TENANT_A): Run {
  return {
    id,
    tenantId,
    organizationId: ORG,
    status: 'running',
    startedAt: new Date(NOW.getTime() - STALE_THRESHOLD_MS - 60_000),
    summary: { accounts_processed: 0 },
  }
}

function createEm(runs: Run[], lockedTenants: Set<string> = new Set()) {
  const lockKeysTried: string[] = []
  let currentLockTenant: string | null = null
  const em = {
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      const ids = (where.id as { $in?: string[] } | undefined)?.$in
      return runs.filter((run) => {
        if (ids && !ids.includes(run.id)) return false
        if (where.tenantId && run.tenantId !== where.tenantId) return false
        if (where.organizationId && run.organizationId !== where.organizationId) return false
        return run.status === 'running' && run.startedAt < (where.startedAt as { $lt: Date }).$lt
      })
    }),
    execute: jest.fn(async (_sql: string, params: unknown[]) => {
      const key = params[0] as string
      lockKeysTried.push(key)
      const tenant = [TENANT_A, TENANT_B].find((t) => buildLockKey(t, 'billing-run') === key) ?? null
      currentLockTenant = tenant
      return [{ acquired: !(tenant && lockedTenants.has(tenant)) }]
    }),
    transactional: jest.fn(async (fn: (tem: unknown) => Promise<unknown>): Promise<unknown> => fn(em)),
    fork: jest.fn((): unknown => em),
    flush: jest.fn(async () => undefined),
  }
  return { em, lockKeysTried, lockTenant: () => currentLockTenant }
}

describe('reap-stale-bill-runs worker', () => {
  it('consumes the queue the scheduler entry targets', () => {
    expect(metadata.queue).toBe(REAP_STALE_RUNS_QUEUE)
    expect(metadata.id?.startsWith('billing:')).toBe(true)
  })

  it('reaps a run past the threshold when no run holds the tenant lock', async () => {
    const run = staleRun('run-1')
    const { em, lockKeysTried } = createEm([run])
    const result = await reapStaleBillRuns(em as never, null, NOW)
    expect(result).toEqual({ tenantsChecked: 1, tenantsLocked: 0, reaped: 1 })
    expect(lockKeysTried).toEqual([buildLockKey(TENANT_A, 'billing-run')])
    expect(run.status).toBe('failed')
    expect(run.finishedAt).toEqual(NOW)
    expect(run.summary).toMatchObject({ accounts_processed: 0, reaper_message: REAPER_MESSAGE, reaped_at: NOW.toISOString() })
    expect(em.flush).toHaveBeenCalled()
  })

  it('never reaps a long run whose tenant lock is still held', async () => {
    const run = staleRun('run-1')
    const { em } = createEm([run], new Set([TENANT_A]))
    const result = await reapStaleBillRuns(em as never, null, NOW)
    expect(result).toEqual({ tenantsChecked: 1, tenantsLocked: 1, reaped: 0 })
    expect(run.status).toBe('running')
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('ignores runs younger than the threshold', async () => {
    const run = { ...staleRun('run-1'), startedAt: new Date(NOW.getTime() - 5 * 60_000) }
    const { em, lockKeysTried } = createEm([run])
    const result = await reapStaleBillRuns(em as never, null, NOW)
    expect(result).toEqual({ tenantsChecked: 0, tenantsLocked: 0, reaped: 0 })
    expect(lockKeysTried).toHaveLength(0)
    expect(run.status).toBe('running')
  })

  it('checks the lock per tenant: a busy tenant does not block another', async () => {
    const a = staleRun('run-a', TENANT_A)
    const b = staleRun('run-b', TENANT_B)
    const { em } = createEm([a, b], new Set([TENANT_B]))
    const result = await reapStaleBillRuns(em as never, null, NOW)
    expect(result).toEqual({ tenantsChecked: 2, tenantsLocked: 1, reaped: 1 })
    expect(a.status).toBe('failed')
    expect(b.status).toBe('running')
  })

  it('narrows the scan to the scheduled organization', async () => {
    const run = staleRun('run-1')
    const { em } = createEm([run])
    await reapStaleBillRuns(em as never, { tenantId: TENANT_A, organizationId: ORG }, NOW)
    expect(em.find.mock.calls[0][1]).toMatchObject({ tenantId: TENANT_A, organizationId: ORG, status: 'running', deletedAt: null })
  })

  it('handler: a tenant row covers every organization of its tenant', async () => {
    const { em } = createEm([])
    await handle({ payload: { scope: { tenantId: TENANT_A, organizationId: null }, tenantId: TENANT_A, organizationId: null } } as never, {
      resolve: () => em,
    } as never)
    const where = em.find.mock.calls[0][1] as Record<string, unknown>
    expect(where).toMatchObject({ tenantId: TENANT_A, status: 'running', deletedAt: null })
    expect(where).not.toHaveProperty('organizationId')
  })

  it('the re-read under the lock skips soft-deleted runs', async () => {
    const run = staleRun('run-1')
    const { em } = createEm([run])
    await reapStaleBillRuns(em as never, { tenantId: TENANT_A }, NOW)
    const reRead = em.find.mock.calls[1][1] as Record<string, unknown>
    expect(reRead).toMatchObject({ id: { $in: ['run-1'] }, status: 'running', deletedAt: null })
  })

  it('clears the cached Runs list for the reaped rows after the reap commits; a locked tenant clears nothing', async () => {
    const clear = invalidateBillingListCache as jest.MockedFunction<typeof invalidateBillingListCache>
    clear.mockClear()
    const container = { resolve: jest.fn() }
    const { em } = createEm([staleRun('run-a', TENANT_A), staleRun('run-b', TENANT_B)], new Set([TENANT_B]))
    await reapStaleBillRuns(em as never, null, NOW, container)
    expect(clear).toHaveBeenCalledTimes(1)
    expect(clear).toHaveBeenCalledWith(
      container,
      'billing.run',
      [{ id: 'run-a', tenantId: TENANT_A, organizationId: ORG }],
      'reap_stale_runs',
    )
    expect(em.transactional.mock.invocationCallOrder[0]).toBeLessThan(clear.mock.invocationCallOrder[0])
  })

  it('a crashed chunked run (committed as running) is reaped and keeps its progress and the counts of its committed chunks', async () => {
    const run = staleRun('run-1')
    run.summary = {
      accounts_processed: 1000,
      drafts_created: 480,
      accounts_failed: 2,
      progress: { done: 500, total: 1000 },
    }
    const { em } = createEm([run])
    const result = await reapStaleBillRuns(em as never, { tenantId: TENANT_A }, NOW)
    expect(result.reaped).toBe(1)
    expect(run.status).toBe('failed')
    expect(run.summary).toEqual({
      accounts_processed: 1000,
      drafts_created: 480,
      accounts_failed: 2,
      progress: { done: 500, total: 1000 },
      reaper_message: REAPER_MESSAGE,
      reaped_at: NOW.toISOString(),
    })
  })
})
