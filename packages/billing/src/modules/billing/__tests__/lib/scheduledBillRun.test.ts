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
import {
  SCHEDULED_RUN_GIVE_UP_AFTER_MS,
  SCHEDULED_RUN_NOTIFY_FEATURE,
  SCHEDULED_RUN_REQUEUE_DELAY_MS,
  SCHEDULED_RUN_SKIPPED_NOTIFICATION,
  handleScheduledRunJob,
  readRetryState,
  resolveJobScope,
  resolveTenantJobScope,
  runScheduledBillRun,
  scheduledRunSkippedNotification,
} from '../../lib/scheduledBillRun'
import { notificationTypes } from '../../notifications'
import { TenantLockBusyError } from '../../lib/tenantLock'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const scope = { tenantId: TENANT, organizationId: ORG }
const NOW = new Date('2026-12-01T02:00:07Z')

type StoredRun = { id: string; triggeredBy: string; asOfDate: string; organizationId: string; status?: string }

type World = { committed: StoredRun[]; lockHeld: boolean }

function createWorld(): World {
  return { committed: [], lockHeld: false }
}

function createEm(world: World, opts: { enabled?: boolean; orgDeleted?: boolean } = {}) {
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
              run.organizationId === where?.organizationId &&
              !((where?.status as { $nin?: string[] } | undefined)?.$nin ?? []).includes(run.status ?? 'completed'),
          ) ?? null
        )
      }
      // The live-scope guard (directory Organization): the organization and its tenant exist.
      if (opts.orgDeleted) return null
      return { id: ORG }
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

  it('bills nothing when the organization or its tenant is deleted (a scheduler row left behind)', async () => {
    const world = createWorld()
    const run = fakeEngine(world)
    const em = createEm(world, { orgDeleted: true })
    await expect(runScheduledBillRun(em as never, {} as never, scope, { runBillRun: run as never })).resolves.toEqual({
      status: 'scope_deleted',
    })
    expect(run).not.toHaveBeenCalled()
    // The lookup requires a live organization of a live tenant.
    const orgLookup = em.findOne.mock.calls.find(([, where]) => (where as Record<string, unknown> | undefined)?.id === ORG)
    expect(orgLookup?.[1]).toEqual({ id: ORG, deletedAt: null, tenant: { id: TENANT, deletedAt: null } })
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

  it.each(['failed', 'running'])('a %s run of today does not block the retry (chunks it committed are already billed)', async (status) => {
    const world = createWorld()
    world.committed.push({ id: 'run-0', triggeredBy: 'schedule', asOfDate: '2026-12-01', organizationId: ORG, status })
    const em = createEm(world)
    const run = fakeEngine(world)
    const outcome = await runScheduledBillRun(em as never, {} as never, scope, { runBillRun: run as never, now: () => NOW })
    expect(outcome.status).toBe('ran')
    const where = em.findOne.mock.calls.find((call) => call[0] === BillingRun)?.[1] as Record<string, unknown>
    expect(where.status).toEqual({ $nin: ['failed', 'running'] })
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

describe('resolveTenantJobScope (tenant maintenance rows)', () => {
  it('accepts a tenant-only scope and keeps an organization when given', () => {
    expect(resolveTenantJobScope({ scope: { tenantId: TENANT, organizationId: null } })).toEqual({ tenantId: TENANT, organizationId: null })
    expect(resolveTenantJobScope({ scope: { tenantId: TENANT, organizationId: ORG } })).toEqual(scope)
    expect(resolveTenantJobScope({ scope: {} })).toBeNull()
  })
})

describe('handleScheduledRunJob: busy lock -> re-queue, then notify', () => {
  const busyWorld = () => {
    const world = createWorld()
    world.lockHeld = true
    return world
  }
  const ports = () => ({
    requeue: jest.fn(async (_payload: Record<string, unknown>, _delayMs: number) => undefined),
    notifications: { createForFeature: jest.fn(async (_input: Record<string, unknown>, _ctx: unknown) => undefined) },
  })
  const fastDeps = (world: World, now: Date) => ({
    runBillRun: fakeEngine(world) as never,
    sleep: async () => undefined,
    now: () => now,
  })

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  it('first busy attempt re-queues the job in 15 minutes, keeping its day and first attempt time', async () => {
    const world = busyWorld()
    const p = ports()
    const result = await handleScheduledRunJob(createEm(world) as never, {} as never, { scope }, p, fastDeps(world, NOW))
    expect(result).toEqual({ status: 'requeued', attempt: 2, delayMs: SCHEDULED_RUN_REQUEUE_DELAY_MS })
    expect(p.requeue).toHaveBeenCalledWith(
      { scope, retry: { firstAttemptAt: NOW.toISOString(), asOfDate: '2026-12-01', attempt: 2 } },
      15 * 60_000,
    )
    expect(p.notifications.createForFeature).not.toHaveBeenCalled()
    expect(world.committed).toHaveLength(0)
  })

  it('a re-queued job bills its original day, even after midnight', async () => {
    const world = createWorld()
    const run = fakeEngine(world)
    const later = new Date('2026-12-02T00:10:00Z')
    const payload = { scope, retry: { firstAttemptAt: '2026-12-01T22:00:00.000Z', asOfDate: '2026-12-01', attempt: 9 } }
    const result = await handleScheduledRunJob(createEm(world) as never, {} as never, payload, ports(), {
      runBillRun: run as never,
      now: () => later,
    })
    expect(result.status).toBe('ran')
    expect(((run.mock.calls[0] as unknown[])[2] as RunBillRunParams).asOfDate.toISOString()).toBe('2026-12-01T00:00:00.000Z')
  })

  it('a re-queued job still honours the once-per-day check under the lock', async () => {
    const world = createWorld()
    world.committed.push({ id: 'run-0', triggeredBy: 'schedule', asOfDate: '2026-12-01', organizationId: ORG })
    const payload = { scope, retry: { firstAttemptAt: NOW.toISOString(), asOfDate: '2026-12-01', attempt: 2 } }
    const result = await handleScheduledRunJob(createEm(world) as never, {} as never, payload, ports(), fastDeps(world, NOW))
    expect(result).toEqual({ status: 'already_ran', billRunId: 'run-0' })
  })

  it('keeps re-queueing until 4 hours after the first attempt, then notifies and logs instead', async () => {
    const first = NOW
    const p = ports()
    // 3h44 after the first attempt: one more 15-minute retry still fits.
    let world = busyWorld()
    let now = new Date(first.getTime() + SCHEDULED_RUN_GIVE_UP_AFTER_MS - SCHEDULED_RUN_REQUEUE_DELAY_MS - 60_000)
    let payload: Record<string, unknown> = { scope, retry: { firstAttemptAt: first.toISOString(), asOfDate: '2026-12-01', attempt: 15 } }
    expect((await handleScheduledRunJob(createEm(world) as never, {} as never, payload, p, fastDeps(world, now))).status).toBe('requeued')

    // 3h50: the next retry would land past the 4-hour window.
    world = busyWorld()
    now = new Date(first.getTime() + SCHEDULED_RUN_GIVE_UP_AFTER_MS - 10 * 60_000)
    payload = { scope, retry: { firstAttemptAt: first.toISOString(), asOfDate: '2026-12-01', attempt: 16 } }
    const result = await handleScheduledRunJob(createEm(world) as never, {} as never, payload, p, fastDeps(world, now))
    expect(result).toEqual({ status: 'gave_up', attempts: 16, asOfDate: '2026-12-01', notified: true })
    expect(p.requeue).toHaveBeenCalledTimes(1)
    expect(p.notifications.createForFeature).toHaveBeenCalledWith(scheduledRunSkippedNotification(scope, '2026-12-01'), {
      tenantId: TENANT,
      organizationId: ORG,
    })
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('scheduled Bill Run did not run'),
      expect.objectContaining({ ...scope, asOfDate: '2026-12-01', attempts: 16 }),
    )
  })

  it('a failed re-queue is reported right away instead of dropping the run silently', async () => {
    const world = busyWorld()
    const p = ports()
    p.requeue.mockRejectedValueOnce(new Error('redis down'))
    const result = await handleScheduledRunJob(createEm(world) as never, {} as never, { scope }, p, fastDeps(world, NOW))
    expect(result).toMatchObject({ status: 'gave_up', notified: true })
  })

  it('without a notification service it still logs and reports', async () => {
    const world = busyWorld()
    const payload = { scope, retry: { firstAttemptAt: '2026-11-30T20:00:00.000Z', asOfDate: '2026-12-01', attempt: 17 } }
    const result = await handleScheduledRunJob(createEm(world) as never, {} as never, payload, { requeue: jest.fn(), notifications: null }, fastDeps(world, NOW))
    expect(result).toMatchObject({ status: 'gave_up', notified: false })
    expect(console.error).toHaveBeenCalled()
  })

  it('no scope: nothing runs', async () => {
    const world = createWorld()
    const run = fakeEngine(world)
    await expect(handleScheduledRunJob(createEm(world) as never, {} as never, {}, ports(), { runBillRun: run as never })).resolves.toEqual({
      status: 'no_scope',
    })
    expect(run).not.toHaveBeenCalled()
  })
})

describe('readRetryState', () => {
  it('reads a valid state and ignores anything else', () => {
    expect(readRetryState({ retry: { firstAttemptAt: NOW.toISOString(), asOfDate: '2026-12-01', attempt: 2 } })).toEqual({
      firstAttemptAt: NOW.toISOString(),
      asOfDate: '2026-12-01',
      attempt: 2,
    })
    expect(readRetryState({ scope })).toBeNull()
    expect(readRetryState({ retry: { firstAttemptAt: 'x', asOfDate: '2026-12-01', attempt: 2 } })).toBeNull()
    expect(readRetryState({ retry: { firstAttemptAt: NOW.toISOString(), asOfDate: '1.12.2026', attempt: 2 } })).toBeNull()
    expect(readRetryState({ retry: { firstAttemptAt: NOW.toISOString(), asOfDate: '2026-12-01', attempt: 0 } })).toBeNull()
  })
})

describe('skipped-run notification', () => {
  it('goes to users who can trigger runs, is declared in notifications.ts and groups per organization and day', () => {
    const input = scheduledRunSkippedNotification(scope, '2026-12-01')
    expect(input).toMatchObject({
      requiredFeature: SCHEDULED_RUN_NOTIFY_FEATURE,
      // Only the skipped organization's users, never the whole tenant.
      restrictRecipientsToOrganization: true,
      type: SCHEDULED_RUN_SKIPPED_NOTIFICATION,
      titleKey: 'billing.notifications.scheduledRunSkipped.title',
      bodyKey: 'billing.notifications.scheduledRunSkipped.body',
      bodyVariables: { date: '2026-12-01' },
      sourceModule: 'billing',
      linkHref: '/backend/billing/runs',
      groupKey: `billing:scheduled_run_skipped:${ORG}:2026-12-01`,
    })
    expect(SCHEDULED_RUN_NOTIFY_FEATURE).toBe('billing.run.trigger')
    expect(notificationTypes.map((type) => type.type)).toContain(SCHEDULED_RUN_SKIPPED_NOTIFICATION)
  })
})
