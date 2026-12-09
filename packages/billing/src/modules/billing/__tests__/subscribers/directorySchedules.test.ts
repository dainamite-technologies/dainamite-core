/**
 * Tenants and organizations created in the admin UI never run `seedDefaults`;
 * these persistent subscribers register the tenant's billing maintenance rows,
 * and remove billing's rows when a tenant or organization is deleted. They
 * never throw for a scheduler failure (a throw would re-run every persistent
 * subscriber of the directory event): they queue a retry on billing's own
 * `billing-schedule-sync` queue instead.
 */

const register = jest.fn(async (_registration: Record<string, unknown>): Promise<void> => undefined)
const unregister = jest.fn(async (_scheduleId: string): Promise<void> => undefined)
const ORG_ID = '22222222-2222-4222-8222-222222222222'
// The tenant-delete path looks up the tenant's organizations (a tenant delete does not delete them).
const findOrganizations = jest.fn(async (..._args: unknown[]) => [{ id: ORG_ID }])
const em = { fork: () => ({ find: findOrganizations }) }
const container = {
  hasRegistration: (name: string) => name === 'schedulerService',
  resolve: (name: string) => (name === 'em' ? em : { register, unregister }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

// The billing retry queue (`lib/scheduleSync.ts` enqueues through createModuleQueue).
const queueEnqueue = jest.fn(async (..._args: unknown[]): Promise<void> => undefined)
const queueClose = jest.fn(async (): Promise<void> => undefined)
const createModuleQueue = jest.fn((_name: string) => ({ enqueue: queueEnqueue, close: queueClose }))
jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: (name: string) => createModuleQueue(name),
}))

import handleTenantCreated, { metadata as tenantMetadata } from '../../subscribers/directory-tenant-created-schedules'
import handleOrganizationCreated, { metadata as organizationMetadata } from '../../subscribers/directory-organization-created-schedules'
import handleTenantDeleted, { metadata as tenantDeletedMetadata } from '../../subscribers/directory-tenant-deleted-schedules'
import handleOrganizationDeleted, { metadata as organizationDeletedMetadata } from '../../subscribers/directory-organization-deleted-schedules'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { PURGE_IMPORT_FILES_QUEUE, REAP_STALE_RUNS_QUEUE, RECONCILE_PREPAID_QUEUE, billRunScheduleId, tenantScheduleId } from '../../lib/billingSchedules'
import { SCHEDULE_SYNC_QUEUE } from '../../lib/scheduleSync'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
  register.mockReset()
  register.mockImplementation(async () => undefined)
  unregister.mockReset()
  unregister.mockImplementation(async () => undefined)
  findOrganizations.mockReset()
  findOrganizations.mockImplementation(async () => [{ id: ORG_ID }])
  queueEnqueue.mockReset()
  queueEnqueue.mockImplementation(async () => undefined)
  queueClose.mockClear()
  createModuleQueue.mockClear()
})

describe('billing subscribers on directory create events', () => {
  it('listen persistently to the directory create events', () => {
    expect(tenantMetadata).toEqual({ event: 'directory.tenant.created', persistent: true, id: 'billing-tenant-created-schedules' })
    expect(organizationMetadata).toEqual({
      event: 'directory.organization.created',
      persistent: true,
      id: 'billing-organization-created-schedules',
    })
  })

  it('a new tenant gets its reaper, reconciliation and import file purge rows, enabled flag left to the scheduler', async () => {
    // The directory CRUD payload of a tenant: the tenant id is `id`, `tenantId` is null.
    await handleTenantCreated({ id: TENANT, tenantId: null })
    expect(register.mock.calls.map(([reg]) => [reg.id, reg.targetQueue])).toEqual([
      [tenantScheduleId('reap-stale-runs', TENANT), REAP_STALE_RUNS_QUEUE],
      [tenantScheduleId('reconcile-prepaid', TENANT), RECONCILE_PREPAID_QUEUE],
      [tenantScheduleId('purge-import-files', TENANT), PURGE_IMPORT_FILES_QUEUE],
    ])
    for (const [reg] of register.mock.calls) expect(reg).not.toHaveProperty('isEnabled')
  })

  it('a new organization registers the rows of its tenant', async () => {
    await handleOrganizationCreated({ id: ORG, tenantId: TENANT })
    expect(register.mock.calls.map(([reg]) => reg.tenantId)).toEqual([TENANT, TENANT, TENANT])
  })

  it('a failed registration does not throw (no event redelivery): every row is tried, then a retry is queued on the billing queue', async () => {
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    register.mockImplementationOnce(async () => {
      throw new Error('connection reset')
    })
    await expect(handleTenantCreated({ id: TENANT, tenantId: null })).resolves.toBeUndefined()
    expect(register).toHaveBeenCalledTimes(3)
    expect(createModuleQueue).toHaveBeenCalledWith(SCHEDULE_SYNC_QUEUE)
    expect(queueEnqueue).toHaveBeenCalledTimes(1)
    expect(queueEnqueue).toHaveBeenCalledWith(
      { action: 'register', source: 'tenant', payload: { id: TENANT, tenantId: null }, attempt: 1 },
      { delayMs: 60_000 },
    )
    expect(queueClose).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('a failed organization-created registration queues a retry with the tenant of the organization', async () => {
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    register.mockImplementation(async () => {
      throw new Error('422 active schedule limit')
    })
    await expect(handleOrganizationCreated({ id: ORG, tenantId: TENANT })).resolves.toBeUndefined()
    expect(queueEnqueue).toHaveBeenCalledWith(
      { action: 'register', source: 'organization', payload: { id: ORG, tenantId: TENANT }, attempt: 1 },
      { delayMs: 60_000 },
    )
    warn.mockRestore()
  })

  it('when even the retry cannot be queued it logs an error with the operator fix and still does not throw', async () => {
    const error = jest.spyOn(createLogger('billing'), 'error').mockImplementation(() => undefined)
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    register.mockImplementation(async () => {
      throw new Error('connection reset')
    })
    queueEnqueue.mockImplementation(async () => {
      throw new Error('redis down')
    })
    await expect(handleTenantCreated({ id: TENANT, tenantId: null })).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledTimes(1)
    const [message, fields] = error.mock.calls[0]
    expect(message).toMatch(/yarn mercato billing schedule/)
    expect(fields).toMatchObject({ tenantId: TENANT, enqueueError: 'redis down' })
    error.mockRestore()
    warn.mockRestore()
  })

  it('a successful registration queues nothing', async () => {
    await handleTenantCreated({ id: TENANT, tenantId: null })
    expect(queueEnqueue).not.toHaveBeenCalled()
  })

  it('a payload without a tenant registers nothing and does not throw', async () => {
    await expect(handleOrganizationCreated({ id: ORG })).resolves.toBeUndefined()
    expect(register).not.toHaveBeenCalled()
  })
})

describe('billing subscribers on directory delete events', () => {
  it('listen persistently to the directory delete events', () => {
    expect(tenantDeletedMetadata).toEqual({ event: 'directory.tenant.deleted', persistent: true, id: 'billing-tenant-deleted-schedules' })
    expect(organizationDeletedMetadata).toEqual({
      event: 'directory.organization.deleted',
      persistent: true,
      id: 'billing-organization-deleted-schedules',
    })
  })

  it("a deleted tenant removes its three maintenance rows and its organizations' Bill Run rows", async () => {
    await handleTenantDeleted({ id: TENANT, tenantId: null })
    expect(unregister.mock.calls).toEqual([
      [tenantScheduleId('reap-stale-runs', TENANT)],
      [tenantScheduleId('reconcile-prepaid', TENANT)],
      [tenantScheduleId('purge-import-files', TENANT)],
      [billRunScheduleId(ORG)],
    ])
  })

  it('a deleted organization removes only its Bill Run row', async () => {
    await handleOrganizationDeleted({ id: ORG, tenantId: TENANT })
    expect(unregister.mock.calls).toEqual([[billRunScheduleId(ORG)]])
  })

  it('a failed removal does not throw: it queues an unregister retry on the billing queue', async () => {
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    unregister.mockImplementationOnce(async () => {
      throw new Error('connection reset')
    })
    await expect(handleOrganizationDeleted({ id: ORG, tenantId: TENANT })).resolves.toBeUndefined()
    expect(queueEnqueue).toHaveBeenCalledWith(
      { action: 'unregister', source: 'organization', payload: { id: ORG, tenantId: TENANT }, attempt: 1 },
      { delayMs: 60_000 },
    )
    warn.mockRestore()
  })

  it("a failed organization lookup on tenant delete does not throw: it queues a retry before removing anything", async () => {
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    findOrganizations.mockImplementationOnce(async () => {
      throw new Error('db down')
    })
    await expect(handleTenantDeleted({ id: TENANT, tenantId: null })).resolves.toBeUndefined()
    expect(unregister).not.toHaveBeenCalled()
    expect(queueEnqueue).toHaveBeenCalledWith(
      { action: 'unregister', source: 'tenant', payload: { id: TENANT, tenantId: null }, attempt: 1 },
      { delayMs: 60_000 },
    )
    warn.mockRestore()
  })
})
