/**
 * xd-249 scheduled Bill Run (decided 2026-12-01): opt-in, once per day, real
 * run with `triggeredBy: 'schedule'` under the tenant lock.
 */

import { BillingRun, BillingSettings } from '../../data/entities'
import { resolveJobScope, runScheduledBillRun } from '../../lib/scheduledBillRun'
import { TenantLockBusyError } from '../../lib/tenantLock'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const scope = { tenantId: TENANT, organizationId: ORG }
const NOW = new Date('2026-12-01T02:00:07Z')

function createEm(opts: { enabled?: boolean; existingRun?: { id: string } | null }) {
  const settings = { id: 's-1', tenantId: TENANT, organizationId: ORG, scheduledRunEnabled: opts.enabled ?? true, scheduledRunTime: '02:00' }
  const em = {
    findOne: jest.fn(async (entity: unknown, _where?: unknown) => {
      if (entity === BillingSettings) return settings
      if (entity === BillingRun) return opts.existingRun ?? null
      return null
    }),
    execute: jest.fn(),
    fork: jest.fn((): unknown => em),
  }
  return em
}

function okRun() {
  return jest.fn(async () => ({ billRun: { id: 'run-1', status: 'completed' }, outcomes: [{}, {}] }))
}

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
    const em = createEm({ enabled: false })
    const run = okRun()
    await expect(runScheduledBillRun(em as never, {} as never, scope, { runBillRun: run as never })).resolves.toEqual({
      status: 'disabled',
    })
    expect(run).not.toHaveBeenCalled()
  })

  it('runs a real Bill Run with triggeredBy schedule as of today (UTC)', async () => {
    const em = createEm({ enabled: true })
    const run = okRun()
    const outcome = await runScheduledBillRun(em as never, {} as never, scope, { runBillRun: run as never, now: () => NOW })
    expect(outcome).toEqual({ status: 'ran', billRunId: 'run-1', runStatus: 'completed', outcomesCount: 2 })
    expect(run).toHaveBeenCalledTimes(1)
    const params = (run.mock.calls[0] as unknown[])[2] as Record<string, unknown>
    expect(params).toMatchObject({ tenantId: TENANT, organizationId: ORG, triggeredBy: 'schedule', mode: 'real' })
    expect(params.scopedAccountIds).toBeUndefined()
    expect((params.asOfDate as Date).toISOString()).toBe('2026-12-01T00:00:00.000Z')
  })

  it('is idempotent per day: an existing scheduled run for today skips the job', async () => {
    const em = createEm({ enabled: true, existingRun: { id: 'run-0' } })
    const run = okRun()
    const outcome = await runScheduledBillRun(em as never, {} as never, scope, { runBillRun: run as never, now: () => NOW })
    expect(outcome).toEqual({ status: 'already_ran', billRunId: 'run-0' })
    expect(run).not.toHaveBeenCalled()
    const where = em.findOne.mock.calls.find((call) => call[0] === BillingRun)?.[1] as Record<string, unknown>
    expect(where).toMatchObject({ tenantId: TENANT, organizationId: ORG, triggeredBy: 'schedule', asOfDate: '2026-12-01', deletedAt: null })
  })

  it('waits for a busy tenant lock and runs once it is free', async () => {
    const em = createEm({ enabled: true })
    const run = jest
      .fn()
      .mockRejectedValueOnce(new TenantLockBusyError(TENANT, 'billing-run'))
      .mockResolvedValueOnce({ billRun: { id: 'run-2', status: 'completed' }, outcomes: [] })
    const sleep = jest.fn(async () => undefined)
    const outcome = await runScheduledBillRun(em as never, {} as never, scope, {
      runBillRun: run as never,
      sleep,
      retryDelayMs: 10,
      now: () => NOW,
    })
    expect(outcome).toMatchObject({ status: 'ran', billRunId: 'run-2' })
    expect(run).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledWith(10)
  })

  it('gives up after the last attempt while the lock stays busy (never overlaps a running run)', async () => {
    const em = createEm({ enabled: true })
    const run = jest.fn(async () => {
      throw new TenantLockBusyError(TENANT, 'billing-run')
    })
    const sleep = jest.fn(async () => undefined)
    const outcome = await runScheduledBillRun(em as never, {} as never, scope, {
      runBillRun: run as never,
      sleep,
      maxAttempts: 3,
      now: () => NOW,
    })
    expect(outcome).toEqual({ status: 'lock_busy', attempts: 3 })
    expect(run).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('rethrows any other engine error', async () => {
    const em = createEm({ enabled: true })
    const run = jest.fn(async () => {
      throw new Error('db down')
    })
    await expect(
      runScheduledBillRun(em as never, {} as never, scope, { runBillRun: run as never, now: () => NOW }),
    ).rejects.toThrow('db down')
    expect(run).toHaveBeenCalledTimes(1)
  })
})
