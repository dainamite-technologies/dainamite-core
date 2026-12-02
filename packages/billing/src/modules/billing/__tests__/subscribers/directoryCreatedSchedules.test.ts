/**
 * Tenants and organizations created in the admin UI never run `seedDefaults`;
 * these persistent subscribers register the tenant's billing maintenance rows.
 */

const register = jest.fn(async (_registration: Record<string, unknown>) => undefined)
const container = {
  hasRegistration: (name: string) => name === 'schedulerService',
  resolve: () => ({ register }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

import handleTenantCreated, { metadata as tenantMetadata } from '../../subscribers/directory-tenant-created-schedules'
import handleOrganizationCreated, { metadata as organizationMetadata } from '../../subscribers/directory-organization-created-schedules'
import { REAP_STALE_RUNS_QUEUE, RECONCILE_PREPAID_QUEUE, tenantScheduleId } from '../../lib/billingSchedules'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

beforeEach(() => register.mockClear())

describe('billing subscribers on directory create events', () => {
  it('listen persistently to the directory create events (retried, survive restarts)', () => {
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

  it('a payload without a tenant registers nothing and does not throw', async () => {
    await expect(handleOrganizationCreated({ id: ORG })).resolves.toBeUndefined()
    expect(register).not.toHaveBeenCalled()
  })
})
