/**
 * The billing schedule-sync worker: retries of the directory subscribers'
 * scheduler register / unregister, on billing's own queue.
 */

const register = jest.fn(async (_registration: Record<string, unknown>): Promise<void> => undefined)
const container = {
  hasRegistration: (name: string) => name === 'schedulerService',
  // `em`: the stale-retry check reads the tenant (live here).
  resolve: (name: string) =>
    name === 'em' ? { fork: () => ({ findOne: async () => ({ deletedAt: null }) }) } : { register, unregister: jest.fn() },
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

const queueEnqueue = jest.fn(async (..._args: unknown[]): Promise<void> => undefined)
jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: () => ({ enqueue: queueEnqueue, close: async () => undefined }),
}))

import handle, { metadata } from '../../workers/sync-directory-schedules'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { SCHEDULE_SYNC_QUEUE } from '../../lib/scheduleSync'

const TENANT = '11111111-1111-4111-8111-111111111111'

beforeEach(() => {
  register.mockReset()
  register.mockImplementation(async () => undefined)
  queueEnqueue.mockReset()
})

describe('billing:sync-schedules worker', () => {
  it('listens on the billing schedule-sync queue, one job at a time, not schedulerSafe', () => {
    expect(metadata).toEqual({ queue: SCHEDULE_SYNC_QUEUE, id: 'billing:sync-schedules', concurrency: 1 })
    expect(SCHEDULE_SYNC_QUEUE).toBe('billing-schedule-sync')
  })

  it('re-runs the registration through a request container (it needs hasRegistration)', async () => {
    const info = jest.spyOn(createLogger('billing'), 'info').mockImplementation(() => undefined)
    await handle({ id: 'j-1', payload: { action: 'register', source: 'tenant', payload: { id: TENANT, tenantId: null }, attempt: 2 }, createdAt: '' } as never)
    expect(register).toHaveBeenCalledTimes(3)
    expect(queueEnqueue).not.toHaveBeenCalled()
    info.mockRestore()
  })

  it('a failure re-enqueues the next attempt on the same queue and resolves (no queue-level retry)', async () => {
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    register.mockImplementation(async () => {
      throw new Error('connection reset')
    })
    await expect(
      handle({ id: 'j-2', payload: { action: 'register', source: 'tenant', payload: { id: TENANT, tenantId: null }, attempt: 1 }, createdAt: '' } as never),
    ).resolves.toBeUndefined()
    expect(queueEnqueue).toHaveBeenCalledWith(
      { action: 'register', source: 'tenant', payload: { id: TENANT, tenantId: null }, attempt: 2 },
      { delayMs: 300_000 },
    )
    warn.mockRestore()
  })
})
