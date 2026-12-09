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
  directoryRecordDeleted,
  handleDirectoryScheduleEvent,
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


/** Stale-retry lookups: the record is live (register retries) or deleted (unregister retries). */
const live = async () => false
const gone = async () => true

describe('retry schedule', () => {
  it('retries after 1, 5, 15 and 60 minutes', () => {
    expect(SCHEDULE_SYNC_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000, 3_600_000])
  })
})

describe('syncDirectorySchedulesOrQueueRetry (subscriber side)', () => {
  it('syncs inline and queues nothing when the scheduler accepts every row', async () => {
    await expect(syncDirectorySchedulesOrQueueRetry(container, 'register', 'tenant', { id: TENANT, tenantId: null }, enqueue)).resolves.toBe('synced')
    expect(register).toHaveBeenCalledTimes(3)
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
    const result = await handleScheduleSyncJob(container, job({ attempt: 3 }), enqueue, live)
    expect(result).toEqual({ status: 'synced', attempt: 3 })
    expect(register.mock.calls.map(([reg]) => reg.id)).toEqual([
      tenantScheduleId('reap-stale-runs', TENANT),
      tenantScheduleId('reconcile-prepaid', TENANT),
      tenantScheduleId('purge-import-files', TENANT),
    ])
    for (const [reg] of register.mock.calls) expect(reg).not.toHaveProperty('isEnabled')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('re-runs an unregister for an organization', async () => {
    await expect(
      handleScheduleSyncJob(container, job({ action: 'unregister', source: 'organization', payload: { id: ORG, tenantId: TENANT } }), enqueue, gone),
    ).resolves.toEqual({ status: 'synced', attempt: 1 })
    expect(unregister.mock.calls).toEqual([[billRunScheduleId(ORG)]])
  })

  it('re-queues itself with the growing delays while attempts remain', async () => {
    register.mockImplementation(async () => {
      throw new Error('connection reset')
    })
    const delays: number[] = []
    for (let attempt = 1; attempt < SCHEDULE_SYNC_RETRY_DELAYS_MS.length; attempt += 1) {
      const result = await handleScheduleSyncJob(container, job({ attempt }), enqueue, live)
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
    await expect(handleScheduleSyncJob(container, job({ attempt: last }), enqueue, live)).resolves.toEqual({ status: 'gave_up', attempts: last + 1 })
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
    await handleScheduleSyncJob(container, job({ action: 'unregister', source: 'organization', payload: { id: ORG, tenantId: TENANT }, attempt: last }), enqueue, gone)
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
    const result = await handleScheduleSyncJob(container, job({ action: 'unregister', attempt: 1 }), enqueue, gone)
    expect(result).toEqual({ status: 'gave_up', attempts: 2 })
    expect(String(error.mock.calls[0][1].error)).toMatch(/db down.*redis down/)
  })

  it('skips an invalid payload with a warning', async () => {
    await expect(handleScheduleSyncJob(container, { action: 'register' }, enqueue)).resolves.toEqual({ status: 'invalid' })
    expect(register).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
  })
})

describe('stale retries (the directory record changed since the event)', () => {
  const okContainer = () => ({
    hasRegistration: (name: string) => name === 'schedulerService',
    resolve: () => ({ register: jest.fn(async () => undefined), unregister: jest.fn(async () => undefined) }),
  })

  it('a register retry for a tenant deleted meanwhile does nothing and queues nothing', async () => {
    const container = okContainer()
    const enqueue = jest.fn(async () => undefined)
    const job = { action: 'register', source: 'tenant', payload: { id: 'tenant-1', tenantId: null }, attempt: 2 }
    await expect(handleScheduleSyncJob(container as never, job, enqueue, gone)).resolves.toEqual({ status: 'stale', attempt: 2 })
    expect((container.resolve() as { register: jest.Mock }).register).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('an unregister retry for an organization restored meanwhile keeps its rows', async () => {
    const unregister = jest.fn(async () => undefined)
    const container = { hasRegistration: () => true, resolve: () => ({ register: jest.fn(), unregister }) }
    const enqueue = jest.fn(async () => undefined)
    const job = { action: 'unregister', source: 'organization', payload: { id: 'org-1', tenantId: 'tenant-1' }, attempt: 1 }
    await expect(handleScheduleSyncJob(container as never, job, enqueue, live)).resolves.toEqual({ status: 'stale', attempt: 1 })
    expect(unregister).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('a failed state lookup counts as a failed attempt and is re-queued', async () => {
    const enqueue = jest.fn(async () => undefined)
    const job = { action: 'register', source: 'tenant', payload: { id: 'tenant-1', tenantId: null }, attempt: 1 }
    const lookupDown = async () => {
      throw new Error('db down')
    }
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    await expect(handleScheduleSyncJob(okContainer() as never, job, enqueue, lookupDown)).resolves.toMatchObject({ status: 'requeued', attempt: 2 })
    warn.mockRestore()
  })
})

describe('directoryRecordDeleted', () => {
  function containerWithRecords(records: { tenant: { deletedAt: Date | null } | null; organization?: { deletedAt: Date | null } | null }) {
    const findOne = jest.fn(async (_entity: unknown, where: { id: string }) =>
      where.id === 'tenant-1' ? records.tenant : records.organization ?? null,
    )
    return { hasRegistration: () => true, resolve: () => ({ fork: () => ({ findOne }) }) }
  }
  const tenantPayload = { id: 'tenant-1', tenantId: null }
  const orgPayload = { id: 'org-1', tenantId: 'tenant-1' }

  it('a live tenant / organization is not deleted', async () => {
    const container = containerWithRecords({ tenant: { deletedAt: null }, organization: { deletedAt: null } })
    await expect(directoryRecordDeleted(container as never, 'tenant', tenantPayload)).resolves.toBe(false)
    await expect(directoryRecordDeleted(container as never, 'organization', orgPayload)).resolves.toBe(false)
  })

  it('an organization counts as deleted when it, or its tenant, is deleted or gone', async () => {
    const deletedOrg = containerWithRecords({ tenant: { deletedAt: null }, organization: { deletedAt: new Date() } })
    const deletedTenant = containerWithRecords({ tenant: { deletedAt: new Date() }, organization: { deletedAt: null } })
    const gone = containerWithRecords({ tenant: null })
    await expect(directoryRecordDeleted(deletedOrg as never, 'organization', orgPayload)).resolves.toBe(true)
    await expect(directoryRecordDeleted(deletedTenant as never, 'organization', orgPayload)).resolves.toBe(true)
    await expect(directoryRecordDeleted(gone as never, 'tenant', tenantPayload)).resolves.toBe(true)
  })
})

describe('handleDirectoryScheduleEvent (subscriber entry point)', () => {
  it('a request container that cannot be built queues a retry instead of throwing', async () => {
    const enqueue = jest.fn(async () => undefined)
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    const createContainer = async () => {
      throw new Error('DI not ready')
    }
    await expect(
      handleDirectoryScheduleEvent('register', 'tenant', { id: 'tenant-1' }, createContainer as never, enqueue),
    ).resolves.toBe('retry_queued')
    expect(enqueue).toHaveBeenCalledWith(
      { action: 'register', source: 'tenant', payload: { id: 'tenant-1', tenantId: null }, attempt: 1 },
      SCHEDULE_SYNC_RETRY_DELAYS_MS[0],
    )
    warn.mockRestore()
  })
})

