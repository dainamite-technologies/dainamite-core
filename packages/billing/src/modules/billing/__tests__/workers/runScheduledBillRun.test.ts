/**
 * xd-249 scheduled Bill Run worker (decided 2026-12-01).
 */

import { metadata, handleScheduledBillRun } from '../../workers/run-scheduled-bill-run'
import { metadata as reconcileMetadata } from '../../workers/reconcile-prepaid-balances'
import { metadata as purgeMetadata } from '../../workers/purge-payment-import-files'
import { metadata as reaperMetadata } from '../../workers/reap-stale-bill-runs'
import {
  billRunScheduleRegistration,
  tenantScheduleRegistrations,
} from '../../lib/billingSchedules'
import { BillingRun, BillingSettings } from '../../data/entities'
import type { RunBillRunParams } from '../../lib/billRunEngine'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const scope = { tenantId: TENANT, organizationId: ORG }

function createEm(enabled: boolean, existingRun: { id: string } | null = null) {
  const em = {
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === BillingSettings) return { id: 's-1', scheduledRunEnabled: enabled, scheduledRunTime: '02:00' }
      if (entity === BillingRun) return existingRun
      // The live-scope guard (directory Organization): the organization and its tenant exist.
      return { id: ORG }
    }),
    execute: jest.fn(),
    fork: jest.fn((): unknown => em),
  }
  return em
}

describe('scheduler entries target billing workers', () => {
  it('every registered queue has a billing worker, so the scheduler accepts the module-authored rows', () => {
    const queues = [
      billRunScheduleRegistration(scope, { scheduledRunEnabled: false, scheduledRunTime: '02:00' }).targetQueue,
      ...tenantScheduleRegistrations(TENANT).map((reg) => reg.targetQueue),
    ]
    const workers = [metadata, reaperMetadata, reconcileMetadata, purgeMetadata]
    expect(workers.map((w) => w.queue).sort()).toEqual([...queues].sort())
    // The scheduler trusts a module row only when `sourceModule` owns the
    // queue, i.e. the worker id is prefixed with the module id.
    for (const worker of workers) expect(worker.id?.split(':')[0]).toBe('billing')
  })

  it('the scheduled-run worker is not opted into user-authored schedules', () => {
    expect((metadata as { schedulerSafe?: boolean }).schedulerSafe).toBeUndefined()
  })
})

function ports() {
  return { requeue: jest.fn(async () => undefined), notifications: { createForFeature: jest.fn(async () => undefined) } }
}

describe('handleScheduledBillRun', () => {
  beforeEach(() => {
    jest.spyOn(console, 'info').mockImplementation(() => undefined)
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  it('runs a real scheduled Bill Run for the job organization', async () => {
    const em = createEm(true)
    const runBillRun = jest.fn(async () => ({ billRun: { id: 'run-1', status: 'completed' }, outcomes: [] }))
    await handleScheduledBillRun({ payload: { scope } }, { resolve: (() => em) as never }, { runBillRun: runBillRun as never }, ports())
    expect(runBillRun).toHaveBeenCalledTimes(1)
    expect((runBillRun.mock.calls[0] as unknown[])[2]).toMatchObject({ ...scope, triggeredBy: 'schedule', mode: 'real' })
  })

  it('respects the opt-in setting', async () => {
    const em = createEm(false)
    const runBillRun = jest.fn()
    await handleScheduledBillRun({ payload: { scope } }, { resolve: (() => em) as never }, { runBillRun: runBillRun as never }, ports())
    expect(runBillRun).not.toHaveBeenCalled()
  })

  it('is idempotent: a second job on the same day aborts in the precheck under the lock', async () => {
    const em = createEm(true, { id: 'run-1' })
    const created: string[] = []
    const runBillRun = jest.fn(async (tem: unknown, _c: unknown, params: RunBillRunParams) => {
      await params.precheck?.(tem as never) // the engine calls it right after taking the lock
      created.push('run-2')
      return { billRun: { id: 'run-2', status: 'completed' }, outcomes: [] }
    })
    await handleScheduledBillRun({ payload: { scope } }, { resolve: (() => em) as never }, { runBillRun: runBillRun as never }, ports())
    expect(runBillRun).toHaveBeenCalledTimes(1)
    expect(created).toEqual([])
  })

  it('skips a job without a scope', async () => {
    const resolve = jest.fn()
    await handleScheduledBillRun({ payload: {} }, { resolve: resolve as never })
    expect(resolve).not.toHaveBeenCalled()
  })
})
