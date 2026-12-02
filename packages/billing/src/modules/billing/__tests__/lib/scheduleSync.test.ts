/**
 * Billing owns the retries of its directory schedule sync: the subscribers
 * never throw (a throw re-runs every persistent subscriber of the directory
 * event), the `billing-schedule-sync` worker retries with growing delays and
 * gives up with a logged error.
 */

import { createLogger } from '@open-mercato/shared/lib/logger'
import { billRunScheduleId, tenantScheduleId } from '../../lib/billingSchedules'
import {
  SCHEDULE_SYNC_RETRY_DELAYS_MS,
  handleScheduleSyncJob,
  readScheduleSyncJob,
  syncDirectorySchedulesOrQueueRetry,
  type ScheduleSyncJob,
} from '../../lib/scheduleSync'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

const register = jest.fn(async (_registration: Record<string, unknown>): Promise<void> => undefined)
const unregister = jest.fn(async (_scheduleId: string): Promise<void> => undefined)
const findOrganizations = jest.fn(async (..._args: unknown[]) => [{ id: ORG }])
const container = {
  hasRegistration: (name: string) => name === 'schedulerService',
  resolve: (name: string) => (name === 'em' ? { fork: () => ({ find: findOrganizations }) } : { register, unregister }),
}
const enqueue = jest.fn(async (_job: ScheduleSyncJob, _delayMs: number): Promise<void> => undefined)

const logger = createLogger('billing')
let warn: jest.SpyInstance
let error: jest.SpyInstance
let info: jest.SpyInstance

beforeEach(() => {
  register.mockReset()
  register.mockImplementation(async () => undefined)
  unregister.mockReset()
  unregister.mockImplementation(async () => undefined)
  findOrganizations.mockReset()
  findOrganizations.mockImplementation(async () => [{ id: ORG }])
  enqueue.mockReset()
  enqueue.mockImplementation(async () => undefined)
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  error = jest.spyOn(logger, 'error').mockImplementation(() => undefined)
  info = jest.spyOn(logger, 'info').mockImplementation(() => undefined)
})

afterEach(() => {
  warn.mockRestore()
  error.mockRestore()
  info.mockRestore()
})

function job(overrides: Partial<ScheduleSyncJob> = {}): ScheduleSyncJob {
  return { action: 'register', source: 'tenant', payload: { id: TENANT, tenantId: null }, attempt: 1, ...overrides }
}

describe('retry schedule', () => {
  it('retries after 1, 5, 15 and 60 minutes', () => {
    expect(SCHEDULE_SYNC_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000, 3_600_000])
  })
})

describe('syncDirectorySchedulesOrQueueRetry (subscriber side)', () => {
  it('syncs inline and queues nothing when the scheduler accepts every row', async () => {
    await expect(syncDirectorySchedulesOrQueueRetry(container, 'register', 'tenant', { id: TENANT, tenantId: null }, enqueue)).resolves.toBe('synced')
    expect(register).toHaveBeenCalledTimes(2)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('a permanent scheduler refusal (422 limit) is not thrown: attempt 1 is queued after the first delay', async () => {
    register.mockImplementation(async () => {
      throw Object.assign(new Error('Active schedule limit reached'), { status: 422 })
    })
    await expect(syncDirectorySchedulesOrQueueRetry(container, 'register', 'organization', { id: ORG, tenantId: TENANT }, enqueue)).resolves.toBe('retry_queued')
    expect(enqueue).toHaveBeenCalledWith(
      { action: 'register', source: 'organization', payload: { id: ORG, tenantId: TENANT }, attempt: 1 },
      60_000,
    )
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/retry queued/), expect.objectContaining({ tenantId: TENANT, organizationId: ORG }))
  })

  it('a failed enqueue is logged as an error, never thrown', async () => {
    unregister.mockImplementation(async () => {
      throw new Error('connection reset')
    })
    enqueue.mockImplementation(async () => {
      throw new Error('redis down')
    })
    await expect(syncDirectorySchedulesOrQueueRetry(container, 'unregister', 'organization', { id: ORG, tenantId: TENANT }, enqueue)).resolves.toBe('retry_enqueue_failed')
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0][1]).toMatchObject({ organizationId: ORG, enqueueError: 'redis down' })
  })
})

describe('readScheduleSyncJob', () => {
  it('accepts a well-formed job and rejects anything else', () => {
    expect(readScheduleSyncJob(job())).toEqual(job())
    expect(readScheduleSyncJob({ ...job(), action: 'delete' })).toBeNull()
    expect(readScheduleSyncJob({ ...job(), source: 'user' })).toBeNull()
    expect(readScheduleSyncJob({ ...job(), attempt: 0 })).toBeNull()
    expect(readScheduleSyncJob({ ...job(), payload: { id: '' } })).toBeNull()
    // An organization job needs its tenant.
    expect(readScheduleSyncJob(job({ source: 'organization', payload: { id: ORG, tenantId: null } }))).toBeNull()
    expect(readScheduleSyncJob(null)).toBeNull()
  })
})

describe('handleScheduleSyncJob (worker side)', () => {
  it('succeeds on a later attempt: re-registers the same stable rows and queues nothing', async () => {
    const result = await handleScheduleSyncJob(container, job({ attempt: 3 }), enqueue)
    expect(result).toEqual({ status: 'synced', attempt: 3 })
    expect(register.mock.calls.map(([reg]) => reg.id)).toEqual([
      tenantScheduleId('reap-stale-runs', TENANT),
      tenantScheduleId('reconcile-prepaid', TENANT),
    ])
    for (const [reg] of register.mock.calls) expect(reg).not.toHaveProperty('isEnabled')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('re-runs an unregister for an organization', async () => {
    await expect(
      handleScheduleSyncJob(container, job({ action: 'unregister', source: 'organization', payload: { id: ORG, tenantId: TENANT } }), enqueue),
    ).resolves.toEqual({ status: 'synced', attempt: 1 })
    expect(unregister.mock.calls).toEqual([[billRunScheduleId(ORG)]])
  })

  it('re-queues itself with the growing delays while attempts remain', async () => {
    register.mockImplementation(async () => {
      throw new Error('connection reset')
    })
    const delays: number[] = []
    for (let attempt = 1; attempt < SCHEDULE_SYNC_RETRY_DELAYS_MS.length; attempt += 1) {
      const result = await handleScheduleSyncJob(container, job({ attempt }), enqueue)
      expect(result).toEqual({ status: 'requeued', attempt: attempt + 1, delayMs: SCHEDULE_SYNC_RETRY_DELAYS_MS[attempt] })
      delays.push(enqueue.mock.calls[attempt - 1][1])
      expect(enqueue.mock.calls[attempt - 1][0]).toEqual(job({ attempt: attempt + 1 }))
    }
    expect(delays).toEqual([300_000, 900_000, 3_600_000])
    expect(error).not.toHaveBeenCalled()
  })

  it('gives up after the last attempt with a logged error naming the tenant and the CLI fix, without throwing', async () => {
    register.mockImplementation(async () => {
      throw new Error('Active schedule limit reached')
    })
    const last = SCHEDULE_SYNC_RETRY_DELAYS_MS.length
    await expect(handleScheduleSyncJob(container, job({ attempt: last }), enqueue)).resolves.toEqual({ status: 'gave_up', attempts: last + 1 })
    expect(enqueue).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledTimes(1)
    const [message, fields] = error.mock.calls[0]
    expect(message).toMatch(/yarn mercato billing schedule/)
    expect(fields).toMatchObject({ action: 'register', source: 'tenant', tenantId: TENANT })
    expect(String(fields.error)).toMatch(/Active schedule limit reached/)
  })

  it('an unregister that gives up points the operator at the scheduled jobs page', async () => {
    unregister.mockImplementation(async () => {
      throw new Error('connection reset')
    })
    const last = SCHEDULE_SYNC_RETRY_DELAYS_MS.length
    await handleScheduleSyncJob(container, job({ action: 'unregister', source: 'organization', payload: { id: ORG, tenantId: TENANT }, attempt: last }), enqueue)
    expect(error.mock.calls[0][0]).toMatch(/\/backend\/scheduler/)
    expect(error.mock.calls[0][1]).toMatchObject({ tenantId: TENANT, organizationId: ORG })
  })

  it('gives up (logged, not thrown) when the next retry cannot be queued', async () => {
    findOrganizations.mockImplementation(async () => {
      throw new Error('db down')
    })
    enqueue.mockImplementation(async () => {
      throw new Error('redis down')
    })
    const result = await handleScheduleSyncJob(container, job({ action: 'unregister', attempt: 1 }), enqueue)
    expect(result).toEqual({ status: 'gave_up', attempts: 2 })
    expect(String(error.mock.calls[0][1].error)).toMatch(/db down.*redis down/)
  })

  it('skips an invalid payload with a warning', async () => {
    await expect(handleScheduleSyncJob(container, { action: 'register' }, enqueue)).resolves.toEqual({ status: 'invalid' })
    expect(register).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
  })
})
