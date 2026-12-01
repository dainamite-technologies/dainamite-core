/**
 * xd-249 scheduled Bill Run (decided 2026-12-01): opt-in, once per day, real
 * run with `triggeredBy: 'schedule'` under the tenant lock.
 *
 * The fake engine below models what matters for idempotency: one tenant lock,
 * the `precheck` hook running after the lock is taken, and a run becoming
 * visible to other sessions only when it commits (= releases the lock).
 */

import { BillingRun, BillingSettings } from '../../data/entities'
import { BillRunSkippedError, type RunBillRunParams } from '../../lib/billRunEngine'
import { resolveJobScope, runScheduledBillRun } from '../../lib/scheduledBillRun'
import { TenantLockBusyError } from '../../lib/tenantLock'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const scope = { tenantId: TENANT, organizationId: ORG }
const NOW = new Date('2026-12-01T02:00:07Z')

type StoredRun = { id: string; triggeredBy: string; asOfDate: string; organizationId: string }

type World = { committed: StoredRun[]; lockHeld: boolean }

function createWorld(): World {
  return { committed: [], lockHeld: false }
}

function createEm(world: World, opts: { enabled?: boolean } = {}) {
  const settings = { id: 's-1', tenantId: TENANT, organizationId: ORG, scheduledRunEnabled: opts.enabled ?? true, scheduledRunTime: '02:00' }
  const em = {
    findOne: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === BillingSettings) return settings
      if (entity === BillingRun) {
        return (
          world.committed.find(
            (run) =>
              run.triggeredBy === where?.triggeredBy &&
              run.asOfDate === where?.asOfDate &&
              run.organizationId === where?.organizationId,
          ) ?? null
        )
      }
      return null
    }),
    execute: jest.fn(),
    fork: jest.fn((): unknown => em),
  }
  return em
}

/** Fake `runBillRun`: tenant lock, precheck under the lock, commit on release. */
function fakeEngine(world: World, opts: { outcomes?: number } = {}) {
  return jest.fn(async (em: unknown, _container: unknown, params: RunBillRunParams) => {
    if (world.lockHeld) throw new TenantLockBusyError(params.tenantId, 'billing-run')
    world.lockHeld = true
    try {
      await params.precheck?.(em as never)
      await new Promise((resolve) => setImmediate(resolve)) // the run takes a while
      const run: StoredRun = {
        id: `run-${world.committed.length + 1}`,
        triggeredBy: params.triggeredBy,
        asOfDate: params.asOfDate.toISOString().slice(0, 10),
        organizationId: params.organizationId,
      }
      world.committed.push(run) // commit
      return { billRun: { id: run.id, status: 'completed' }, outcomes: Array.from({ length: opts.outcomes ?? 0 }, () => ({})) }
    } finally {
      world.lockHeld = false
    }
  })
}

const yieldSleep = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('resolveJobScope', () => {
  it('reads the trusted scope the scheduler injects', () => {
    expect(resolveJobScope({ scope, tenantId: TENANT, organizationId: ORG, _idempotencyKey: 'k' })).toEqual(scope)
    expect(resolveJobScope({ tenantId: TENANT, organizationId: ORG })).toEqual(scope)
  })

  it('returns null when the tenant or organization is missing', () => {
    expect(resolveJobScope(undefined)).toBeNull()
    expect(resolveJobScope({ scope: { tenantId: TENANT } })).toBeNull()
    expect(resolveJobScope({ tenantId: '', organizationId: ORG })).toBeNull()
  })
})

describe('runScheduledBillRun', () => {
  it('does nothing while the organization has not opted in', async () => {
    const world = createWorld()
    const run = fakeEngine(world)
    await expect(
      runScheduledBillRun(createEm(world, { enabled: false }) as never, {} as never, scope, { runBillRun: run as never }),
    ).resolves.toEqual({ status: 'disabled' })
    expect(run).not.toHaveBeenCalled()
  })

  it('runs a real Bill Run with triggeredBy schedule as of today (UTC), with the precheck', async () => {
    const world = createWorld()
    const run = fakeEngine(world, { outcomes: 2 })
    const outcome = await runScheduledBillRun(createEm(world) as never, {} as never, scope, { runBillRun: run as never, now: () => NOW })
    expect(outcome).toEqual({ status: 'ran', billRunId: 'run-1', runStatus: 'completed', outcomesCount: 2 })
    const params = (run.mock.calls[0] as unknown[])[2] as RunBillRunParams
    expect(params).toMatchObject({ tenantId: TENANT, organizationId: ORG, triggeredBy: 'schedule', mode: 'real' })
    expect(params.scopedAccountIds).toBeUndefined()
    expect(typeof params.precheck).toBe('function')
    expect(params.asOfDate.toISOString()).toBe('2026-12-01T00:00:00.000Z')
  })

  it('is idempotent per day: a scheduled run already committed for today skips the job', async () => {
    const world = createWorld()
    world.committed.push({ id: 'run-0', triggeredBy: 'schedule', asOfDate: '2026-12-01', organizationId: ORG })
    const em = createEm(world)
    const run = fakeEngine(world)
    const outcome = await runScheduledBillRun(em as never, {} as never, scope, { runBillRun: run as never, now: () => NOW })
    expect(outcome).toEqual({ status: 'already_ran', billRunId: 'run-0' })
    expect(world.committed).toHaveLength(1)
    const where = em.findOne.mock.calls.find((call) => call[0] === BillingRun)?.[1] as Record<string, unknown>
    expect(where).toMatchObject({ tenantId: TENANT, organizationId: ORG, triggeredBy: 'schedule', asOfDate: '2026-12-01', deletedAt: null })
  })

  it('a manual run or yesterday\'s scheduled run does not count as today\'s', async () => {
    const world = createWorld()
    world.committed.push({ id: 'run-m', triggeredBy: 'manual', asOfDate: '2026-12-01', organizationId: ORG })
    world.committed.push({ id: 'run-y', triggeredBy: 'schedule', asOfDate: '2026-11-30', organizationId: ORG })
    const outcome = await runScheduledBillRun(createEm(world) as never, {} as never, scope, {
      runBillRun: fakeEngine(world) as never,
      now: () => NOW,
    })
    expect(outcome.status).toBe('ran')
  })

  it('lock busy first, then the other run is visible: re-checks under the lock and runs nothing', async () => {
    const world = createWorld()
    world.lockHeld = true // a duplicate job's run is in flight, not yet visible
    const run = fakeEngine(world)
    const sleep = jest.fn(async () => {
      // The in-flight run commits and releases the lock while we wait.
      world.committed.push({ id: 'run-other', triggeredBy: 'schedule', asOfDate: '2026-12-01', organizationId: ORG })
      world.lockHeld = false
    })
    const outcome = await runScheduledBillRun(createEm(world) as never, {} as never, scope, {
      runBillRun: run as never,
      sleep,
      now: () => NOW,
    })
    expect(outcome).toEqual({ status: 'already_ran', billRunId: 'run-other' })
    expect(run).toHaveBeenCalledTimes(2)
    expect(world.committed.map((r) => r.id)).toEqual(['run-other'])
  })

  it('two concurrent invocations for the same day produce one run', async () => {
    const world = createWorld()
    const run = fakeEngine(world)
    const deps = { runBillRun: run as never, sleep: yieldSleep, now: () => NOW }
    const [a, b] = await Promise.all([
      runScheduledBillRun(createEm(world) as never, {} as never, scope, deps),
      runScheduledBillRun(createEm(world) as never, {} as never, scope, deps),
    ])
    expect([a.status, b.status].sort()).toEqual(['already_ran', 'ran'])
    expect(world.committed).toHaveLength(1)
  })

  it('gives up after the last attempt while the lock stays busy (never overlaps a running run)', async () => {
    const world = createWorld()
    world.lockHeld = true
    const run = fakeEngine(world)
    const sleep = jest.fn(async () => undefined)
    const outcome = await runScheduledBillRun(createEm(world) as never, {} as never, scope, {
      runBillRun: run as never,
      sleep,
      maxAttempts: 3,
      retryDelayMs: 10,
      now: () => NOW,
    })
    expect(outcome).toEqual({ status: 'lock_busy', attempts: 3 })
    expect(run).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledWith(10)
    expect(world.committed).toHaveLength(0)
  })

  it('rethrows any other engine error', async () => {
    const world = createWorld()
    const run = jest.fn(async () => {
      throw new Error('db down')
    })
    await expect(
      runScheduledBillRun(createEm(world) as never, {} as never, scope, { runBillRun: run as never, now: () => NOW }),
    ).rejects.toThrow('db down')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('treats a precheck skip with another reason as an error', async () => {
    const world = createWorld()
    const run = jest.fn(async () => {
      throw new BillRunSkippedError('something_else')
    })
    await expect(
      runScheduledBillRun(createEm(world) as never, {} as never, scope, { runBillRun: run as never, now: () => NOW }),
    ).rejects.toBeInstanceOf(BillRunSkippedError)
  })
})
