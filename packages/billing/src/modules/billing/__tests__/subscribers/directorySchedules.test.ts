/**
 * Tenants and organizations created in the admin UI never run `seedDefaults`;
 * these persistent subscribers register the tenant's billing maintenance rows,
 * and remove billing's rows when a tenant or organization is deleted.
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

import handleTenantCreated, { metadata as tenantMetadata } from '../../subscribers/directory-tenant-created-schedules'
import handleOrganizationCreated, { metadata as organizationMetadata } from '../../subscribers/directory-organization-created-schedules'
import handleTenantDeleted, { metadata as tenantDeletedMetadata } from '../../subscribers/directory-tenant-deleted-schedules'
import handleOrganizationDeleted, { metadata as organizationDeletedMetadata } from '../../subscribers/directory-organization-deleted-schedules'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { REAP_STALE_RUNS_QUEUE, RECONCILE_PREPAID_QUEUE, billRunScheduleId, tenantScheduleId } from '../../lib/billingSchedules'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
  register.mockReset()
  register.mockImplementation(async () => undefined)
  unregister.mockReset()
  unregister.mockImplementation(async () => undefined)
})

describe('billing subscribers on directory create events', () => {
  it('listen persistently to the directory create events (queued, retried when the handler throws)', () => {
    expect(tenantMetadata).toEqual({ event: 'directory.tenant.created', persistent: true, id: 'billing-tenant-created-schedules' })
    expect(organizationMetadata).toEqual({
      event: 'directory.organization.created',
      persistent: true,
      id: 'billing-organization-created-schedules',
    })
  })

  it('a new tenant gets its reaper and reconciliation rows, enabled flag left to the scheduler', async () => {
    // The directory CRUD payload of a tenant: the tenant id is `id`, `tenantId` is null.
    await handleTenantCreated({ id: TENANT, tenantId: null })
    expect(register.mock.calls.map(([reg]) => [reg.id, reg.targetQueue])).toEqual([
      [tenantScheduleId('reap-stale-runs', TENANT), REAP_STALE_RUNS_QUEUE],
      [tenantScheduleId('reconcile-prepaid', TENANT), RECONCILE_PREPAID_QUEUE],
    ])
    for (const [reg] of register.mock.calls) expect(reg).not.toHaveProperty('isEnabled')
  })

  it('a new organization registers the rows of its tenant', async () => {
    await handleOrganizationCreated({ id: ORG, tenantId: TENANT })
    expect(register.mock.calls.map(([reg]) => reg.tenantId)).toEqual([TENANT, TENANT])
  })

  it('throws after a failed registration so the event bus retries it; the retry re-registers safely', async () => {
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    register.mockImplementationOnce(async () => {
      throw new Error('connection reset')
    })
    await expect(handleTenantCreated({ id: TENANT, tenantId: null })).rejects.toThrow(/reap-stale-runs \(connection reset\)/)
    expect(register).toHaveBeenCalledTimes(2)

    // Redelivery: same stable ids, no enabled flag, so an operator's pause would survive.
    await expect(handleTenantCreated({ id: TENANT, tenantId: null })).resolves.toBeUndefined()
    expect(register.mock.calls.slice(2).map(([reg]) => reg.id)).toEqual([
      tenantScheduleId('reap-stale-runs', TENANT),
      tenantScheduleId('reconcile-prepaid', TENANT),
    ])
    warn.mockRestore()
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

  it("a deleted tenant removes its two maintenance rows and its organizations' Bill Run rows", async () => {
    await handleTenantDeleted({ id: TENANT, tenantId: null })
    expect(unregister.mock.calls).toEqual([
      [tenantScheduleId('reap-stale-runs', TENANT)],
      [tenantScheduleId('reconcile-prepaid', TENANT)],
      [billRunScheduleId(ORG)],
    ])
  })

  it('a deleted organization removes only its Bill Run row', async () => {
    await handleOrganizationDeleted({ id: ORG, tenantId: TENANT })
    expect(unregister.mock.calls).toEqual([[billRunScheduleId(ORG)]])
  })

  it('a failed removal throws so the event bus retries it', async () => {
    const warn = jest.spyOn(createLogger('billing'), 'warn').mockImplementation(() => undefined)
    unregister.mockImplementationOnce(async () => {
      throw new Error('connection reset')
    })
    await expect(handleOrganizationDeleted({ id: ORG, tenantId: TENANT })).rejects.toThrow(/bill-run \(connection reset\)/)
    warn.mockRestore()
  })
})
