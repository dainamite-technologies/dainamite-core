/**
 * xd-249 scheduled jobs (decided 2026-12-01): one scheduled Bill Run row per
 * opted-in organization, one reaper and one reconciliation row per tenant.
 */

const mockCrudCache = { enabled: false }
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  isCrudCacheEnabled: () => mockCrudCache.enabled,
  invalidateCrudCache: jest.fn(async () => undefined),
}))

import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  BILL_RUN_SCHEDULE_QUEUE,
  RECONCILE_PREPAID_QUEUE,
  PURGE_IMPORT_FILES_QUEUE,
  REAP_STALE_RUNS_QUEUE,
  SCHEDULED_JOB_CACHE_RESOURCE,
  SCHEDULED_JOB_INDEX_ENTITY,
  billRunScheduleId,
  billRunScheduleRegistration,
  dailyCronAt,
  invalidateScheduledJobListCache,
  isSchedulerAvailable,
  refreshScheduledJobIndex,
  registerBillingSchedules,
  registerSchedulesForCreatedDirectoryRecord,
  unregisterSchedulesForDeletedDirectoryRecord,
  ScheduleSyncError,
  registerTenantSchedules,
  syncBillRunSchedule,
  tenantIdFromDirectoryEvent,
  tenantScheduleId,
  tenantScheduleRegistrations,
} from '../../lib/billingSchedules'

// createLogger caches one instance per namespace: the same logger billingSchedules.ts uses.
const billingLogger = createLogger('billing')

const TENANT = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '44444444-4444-4444-8444-444444444444'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const scope = { tenantId: TENANT, organizationId: ORG }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

type Reg = Record<string, unknown> & { targetQueue: string }

function containerWith(register: jest.Mock | null, exists?: jest.Mock) {
  return {
    hasRegistration: jest.fn((name: string) => register !== null && name === 'schedulerService'),
    resolve: jest.fn(() => ({ register, ...(exists ? { exists } : {}) })),
  }
}

function okRegister() {
  return jest.fn(async (_registration: Reg) => undefined)
}

const OFF = { scheduledRunEnabled: false, scheduledRunTime: '02:00' }
const ON = { scheduledRunEnabled: true, scheduledRunTime: '02:00' }

describe('schedule ids', () => {
  it('are stable and UUID-shaped: Bill Run per organization, maintenance per tenant', () => {
    expect(billRunScheduleId(ORG)).toMatch(UUID)
    expect(billRunScheduleId(ORG)).toBe(billRunScheduleId(ORG))
    expect(billRunScheduleId(ORG_B)).not.toBe(billRunScheduleId(ORG))
    expect(tenantScheduleId('reap-stale-runs', TENANT)).toMatch(UUID)
    expect(tenantScheduleId('reap-stale-runs', TENANT)).toBe(tenantScheduleId('reap-stale-runs', TENANT))
    expect(tenantScheduleId('reap-stale-runs', TENANT_B)).not.toBe(tenantScheduleId('reap-stale-runs', TENANT))
    expect(tenantScheduleId('reconcile-prepaid', TENANT)).not.toBe(tenantScheduleId('reap-stale-runs', TENANT))
  })
})

describe('dailyCronAt', () => {
  it('turns HH:MM into a daily cron expression', () => {
    expect(dailyCronAt('02:00')).toBe('0 2 * * *')
    expect(dailyCronAt('23:59')).toBe('59 23 * * *')
    expect(dailyCronAt('00:05')).toBe('5 0 * * *')
  })

  it('rejects malformed times', () => {
    expect(() => dailyCronAt('24:00')).toThrow()
    expect(() => dailyCronAt('2:00')).toThrow()
    expect(() => dailyCronAt('02:60')).toThrow()
  })
})

describe('billRunScheduleRegistration', () => {
  it('is a module-authored, organization-scoped daily queue job whose flag follows the setting', () => {
    expect(billRunScheduleRegistration(scope, OFF)).toMatchObject({
      id: billRunScheduleId(ORG),
      scopeType: 'organization',
      tenantId: TENANT,
      organizationId: ORG,
      scheduleType: 'cron',
      scheduleValue: '0 2 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: BILL_RUN_SCHEDULE_QUEUE,
      targetPayload: { scope },
      sourceType: 'module',
      sourceModule: 'billing',
      isEnabled: false,
    })
    const on = billRunScheduleRegistration(scope, { scheduledRunEnabled: true, scheduledRunTime: '06:30' })
    expect(on.isEnabled).toBe(true)
    expect(on.scheduleValue).toBe('30 6 * * *')
  })

  it('falls back to 02:00 and off for a row without the new columns', () => {
    const reg = billRunScheduleRegistration(scope, {} as never)
    expect(reg.isEnabled).toBe(false)
    expect(reg.scheduleValue).toBe('0 2 * * *')
  })
})

describe('tenantScheduleRegistrations', () => {
  it('one tenant-scoped reaper (every 15 minutes), reconciliation and import file purge (daily) row, without an enabled flag', () => {
    const [reaper, reconcile, purge, ...rest] = tenantScheduleRegistrations(TENANT)
    expect(rest).toEqual([])
    expect(reaper).toMatchObject({
      id: tenantScheduleId('reap-stale-runs', TENANT),
      targetQueue: REAP_STALE_RUNS_QUEUE,
      scheduleValue: '*/15 * * * *',
    })
    expect(reconcile).toMatchObject({
      id: tenantScheduleId('reconcile-prepaid', TENANT),
      targetQueue: RECONCILE_PREPAID_QUEUE,
      scheduleValue: '30 3 * * *',
    })
    expect(purge).toMatchObject({
      id: tenantScheduleId('purge-import-files', TENANT),
      targetQueue: PURGE_IMPORT_FILES_QUEUE,
      scheduleValue: '0 4 * * *',
    })
    for (const reg of [reaper, reconcile, purge]) {
      // The scheduler's tenant scope: tenantId and NO organizationId.
      expect(reg).toMatchObject({ scopeType: 'tenant', tenantId: TENANT, sourceType: 'module', sourceModule: 'billing', targetPayload: { scope: { tenantId: TENANT } } })
      expect(reg).not.toHaveProperty('organizationId')
      // Omitted on purpose: the scheduler keeps the stored flag (operator choice), new rows start enabled.
      expect(reg).not.toHaveProperty('isEnabled')
    }
  })
})

describe('registerTenantSchedules', () => {
  it('upserts the three tenant rows', async () => {
    const register = okRegister()
    await expect(registerTenantSchedules(containerWith(register), TENANT)).resolves.toEqual({
      schedulerAvailable: true,
      registered: ['reap-stale-runs', 'reconcile-prepaid', 'purge-import-files'],
      skipped: [],
      failed: [],
    })
    expect(register.mock.calls.map((call) => call[0].targetQueue)).toEqual([REAP_STALE_RUNS_QUEUE, RECONCILE_PREPAID_QUEUE, PURGE_IMPORT_FILES_QUEUE])
  })

  it('does nothing without the scheduler module', async () => {
    await expect(registerTenantSchedules(undefined, TENANT)).resolves.toMatchObject({ schedulerAvailable: false })
    const container = containerWith(null)
    expect(isSchedulerAvailable(container)).toBe(false)
    await expect(registerTenantSchedules(container, TENANT)).resolves.toMatchObject({ schedulerAvailable: false })
    expect(container.resolve).not.toHaveBeenCalled()
  })
})

describe('registerBillingSchedules', () => {
  it('opted out and no row yet: only the tenant rows, no Bill Run row', async () => {
    const register = okRegister()
    const exists = jest.fn(async () => false)
    const result = await registerBillingSchedules(containerWith(register, exists), scope, OFF)
    expect(result).toEqual({ schedulerAvailable: true, registered: ['reap-stale-runs', 'reconcile-prepaid', 'purge-import-files'], skipped: ['bill-run'], failed: [] })
    expect(exists).toHaveBeenCalledWith(billRunScheduleId(ORG))
    expect(register).toHaveBeenCalledTimes(3)
  })

  it('opted in: tenant rows plus the enabled Bill Run row', async () => {
    const register = okRegister()
    const result = await registerBillingSchedules(containerWith(register), scope, ON)
    expect(result.registered).toEqual(['reap-stale-runs', 'reconcile-prepaid', 'purge-import-files', 'bill-run'])
    expect(register.mock.calls[3][0]).toMatchObject({ targetQueue: BILL_RUN_SCHEDULE_QUEUE, isEnabled: true })
  })

  it('opted out with an existing row: the row is kept in sync (disabled)', async () => {
    const register = okRegister()
    const exists = jest.fn(async () => true)
    const result = await registerBillingSchedules(containerWith(register, exists), scope, OFF)
    expect(result.registered).toContain('bill-run')
    expect(register.mock.calls[3][0]).toMatchObject({ targetQueue: BILL_RUN_SCHEDULE_QUEUE, isEnabled: false })
  })

  it('tenantRows: false registers only the organization row', async () => {
    const register = okRegister()
    await registerBillingSchedules(containerWith(register), { tenantId: TENANT, organizationId: ORG_B }, ON, { tenantRows: false })
    expect(register.mock.calls.map((call) => call[0].targetQueue)).toEqual([BILL_RUN_SCHEDULE_QUEUE])
  })

  it('reports a failing entry and keeps registering the others', async () => {
    const warn = jest.spyOn(billingLogger, 'warn').mockImplementation(() => undefined)
    const register = jest.fn(async (reg: Reg) => {
      if (reg.targetQueue === REAP_STALE_RUNS_QUEUE) throw new Error('limit reached')
    })
    const result = await registerBillingSchedules(containerWith(register), scope, ON)
    expect(result.registered).toEqual(['reconcile-prepaid', 'purge-import-files', 'bill-run'])
    expect(result.failed).toEqual([{ kind: 'reap-stale-runs', error: 'limit reached' }])
    expect(warn).toHaveBeenCalledWith('Could not register a billing schedule', expect.objectContaining({ kind: 'reap-stale-runs' }))
    warn.mockRestore()
  })
})

describe('syncBillRunSchedule', () => {
  it('registers only the scheduled Bill Run entry', async () => {
    const register = okRegister()
    await expect(
      syncBillRunSchedule(containerWith(register), scope, { scheduledRunEnabled: true, scheduledRunTime: '04:15' }),
    ).resolves.toEqual({ schedulerAvailable: true })
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0][0]).toMatchObject({ targetQueue: BILL_RUN_SCHEDULE_QUEUE, isEnabled: true, scheduleValue: '15 4 * * *' })
  })

  it('turned off with no row: creates none', async () => {
    const register = okRegister()
    const exists = jest.fn(async () => false)
    await syncBillRunSchedule(containerWith(register, exists), scope, OFF)
    expect(register).not.toHaveBeenCalled()
  })

  it('turned off with a row: disables it', async () => {
    const register = okRegister()
    const exists = jest.fn(async () => true)
    await syncBillRunSchedule(containerWith(register, exists), scope, OFF)
    expect(register.mock.calls[0][0]).toMatchObject({ isEnabled: false })
  })

  it('reports a missing scheduler and propagates a scheduler refusal', async () => {
    await expect(syncBillRunSchedule(containerWith(null), scope, ON)).resolves.toEqual({ schedulerAvailable: false })
    const register = jest.fn(async () => {
      throw new Error('nope')
    })
    await expect(syncBillRunSchedule(containerWith(register), scope, ON)).rejects.toThrow('nope')
  })
})

describe('scheduler list index refresh (query_index.upsert_one after register)', () => {
  type Emit = jest.Mock<Promise<void>, [string, Record<string, unknown>]>
  const newEmit = (): Emit => jest.fn(async (_event: string, _payload: Record<string, unknown>) => undefined)

  function containerWithBus(register: jest.Mock, exists?: jest.Mock, emitEvent: Emit = newEmit()) {
    const scheduler = { register, ...(exists ? { exists } : {}) }
    const container = {
      hasRegistration: jest.fn((name: string) => name === 'schedulerService' || name === 'eventBus'),
      resolve: jest.fn((name: string) => (name === 'eventBus' ? { emitEvent } : scheduler)),
    }
    return { container, emitEvent }
  }

  it('emits one upsert per registered row, after the register, with the row scope', async () => {
    const order: string[] = []
    const register = jest.fn(async (reg: Reg) => {
      order.push(`register:${reg.targetQueue}`)
    })
    const exists = jest.fn(async () => true)
    const emitEvent: Emit = jest.fn(async (_event: string, payload: Record<string, unknown>) => {
      order.push(`index:${String(payload.recordId)}`)
    })
    const { container } = containerWithBus(register, exists, emitEvent)

    await registerBillingSchedules(container, scope, ON)

    expect(emitEvent.mock.calls).toEqual([
      ['query_index.upsert_one', { entityType: SCHEDULED_JOB_INDEX_ENTITY, recordId: tenantScheduleId('reap-stale-runs', TENANT), tenantId: TENANT, organizationId: null, crudAction: 'updated' }],
      ['query_index.upsert_one', { entityType: SCHEDULED_JOB_INDEX_ENTITY, recordId: tenantScheduleId('reconcile-prepaid', TENANT), tenantId: TENANT, organizationId: null, crudAction: 'updated' }],
      ['query_index.upsert_one', { entityType: SCHEDULED_JOB_INDEX_ENTITY, recordId: tenantScheduleId('purge-import-files', TENANT), tenantId: TENANT, organizationId: null, crudAction: 'updated' }],
      ['query_index.upsert_one', { entityType: SCHEDULED_JOB_INDEX_ENTITY, recordId: billRunScheduleId(ORG), tenantId: TENANT, organizationId: ORG, crudAction: 'updated' }],
    ])
    expect(order).toEqual([
      `register:${REAP_STALE_RUNS_QUEUE}`,
      `index:${tenantScheduleId('reap-stale-runs', TENANT)}`,
      `register:${RECONCILE_PREPAID_QUEUE}`,
      `index:${tenantScheduleId('reconcile-prepaid', TENANT)}`,
      `register:${PURGE_IMPORT_FILES_QUEUE}`,
      `index:${tenantScheduleId('purge-import-files', TENANT)}`,
      `register:${BILL_RUN_SCHEDULE_QUEUE}`,
      `index:${billRunScheduleId(ORG)}`,
    ])
  })

  it('marks a new row as created, and omits crudAction when the scheduler cannot tell', async () => {
    const created = containerWithBus(okRegister(), jest.fn(async () => false))
    await registerTenantSchedules(created.container, TENANT)
    expect(created.emitEvent.mock.calls.map((call) => call[1].crudAction)).toEqual(['created', 'created', 'created'])

    const unknown = containerWithBus(okRegister())
    await registerTenantSchedules(unknown.container, TENANT)
    expect(unknown.emitEvent.mock.calls[0][1]).not.toHaveProperty('crudAction')
  })

  it('syncBillRunSchedule refreshes the index for the Bill Run row, and not when no row is written', async () => {
    const on = containerWithBus(okRegister(), jest.fn(async () => false))
    await syncBillRunSchedule(on.container, scope, ON)
    expect(on.emitEvent).toHaveBeenCalledWith('query_index.upsert_one', expect.objectContaining({ recordId: billRunScheduleId(ORG), organizationId: ORG, crudAction: 'created' }))

    const off = containerWithBus(okRegister(), jest.fn(async () => false))
    await syncBillRunSchedule(off.container, scope, OFF)
    expect(off.emitEvent).not.toHaveBeenCalled()
  })

  it('no upsert for a row the scheduler refused', async () => {
    const warn = jest.spyOn(billingLogger, 'warn').mockImplementation(() => undefined)
    const register = jest.fn(async (reg: Reg) => {
      if (reg.targetQueue === REAP_STALE_RUNS_QUEUE) throw new Error('limit reached')
    })
    const { container, emitEvent } = containerWithBus(register)
    await registerTenantSchedules(container, TENANT)
    expect(emitEvent.mock.calls.map((call) => call[1].recordId)).toEqual([tenantScheduleId('reconcile-prepaid', TENANT), tenantScheduleId('purge-import-files', TENANT)])
    warn.mockRestore()
  })

  it('a failing index refresh is logged and never fails the registration', async () => {
    const warn = jest.spyOn(billingLogger, 'warn').mockImplementation(() => undefined)
    const emitEvent: Emit = jest.fn(async (_event: string, _payload: Record<string, unknown>) => {
      throw new Error('bus down')
    })
    const { container } = containerWithBus(okRegister(), undefined, emitEvent)
    await expect(registerTenantSchedules(container, TENANT)).resolves.toMatchObject({ registered: ['reap-stale-runs', 'reconcile-prepaid', 'purge-import-files'], failed: [] })
    await expect(refreshScheduledJobIndex(container, { id: 'x', tenantId: TENANT })).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('does nothing without an event bus in the container', async () => {
    const register = okRegister()
    await expect(registerTenantSchedules(containerWith(register), TENANT)).resolves.toMatchObject({ failed: [] })
    await expect(refreshScheduledJobIndex(undefined, { id: 'x', tenantId: TENANT })).resolves.toBeUndefined()
  })
})

describe('directory.tenant.created / directory.organization.created (UI-created tenants)', () => {
  it('reads the tenant id from each payload shape', () => {
    // directory.tenant.created: the tenant is `id`, `tenantId` is null.
    expect(tenantIdFromDirectoryEvent('tenant', { id: TENANT, tenantId: null } as never)).toBe(TENANT)
    expect(tenantIdFromDirectoryEvent('organization', { id: ORG, tenantId: TENANT })).toBe(TENANT)
    expect(tenantIdFromDirectoryEvent('organization', { id: ORG })).toBeNull()
    expect(tenantIdFromDirectoryEvent('tenant', null)).toBeNull()
    expect(tenantIdFromDirectoryEvent('tenant', { id: '  ' })).toBeNull()
  })

  it('registers only the three tenant rows, never an enabled flag and never a Bill Run row', async () => {
    const register = okRegister()
    const result = await registerSchedulesForCreatedDirectoryRecord(containerWith(register), 'tenant', { id: TENANT, tenantId: null } as never)
    expect(result).toMatchObject({ registered: ['reap-stale-runs', 'reconcile-prepaid', 'purge-import-files'], failed: [] })
    expect(register.mock.calls.map((call) => call[0].targetQueue)).toEqual([REAP_STALE_RUNS_QUEUE, RECONCILE_PREPAID_QUEUE, PURGE_IMPORT_FILES_QUEUE])
    for (const [registration] of register.mock.calls) {
      expect(registration).toMatchObject({ scopeType: 'tenant', tenantId: TENANT })
      expect(registration).not.toHaveProperty('isEnabled')
    }
  })

  it('an organization event registers its tenant rows (idempotent upsert, same ids)', async () => {
    const register = okRegister()
    await registerSchedulesForCreatedDirectoryRecord(containerWith(register), 'organization', { id: ORG, tenantId: TENANT })
    expect(register.mock.calls.map((call) => call[0].id)).toEqual([
      tenantScheduleId('reap-stale-runs', TENANT),
      tenantScheduleId('reconcile-prepaid', TENANT),
      tenantScheduleId('purge-import-files', TENANT),
    ])
  })

  it('attempts every row, then throws one aggregated error so the subscriber queues a billing retry', async () => {
    const warn = jest.spyOn(billingLogger, 'warn').mockImplementation(() => undefined)
    const register = jest.fn(async (reg: Reg) => {
      if (reg.targetQueue === REAP_STALE_RUNS_QUEUE) throw new Error('connection reset')
    })
    const attempt = registerSchedulesForCreatedDirectoryRecord(containerWith(register), 'tenant', { id: TENANT })
    await expect(attempt).rejects.toBeInstanceOf(ScheduleSyncError)
    await expect(attempt).rejects.toMatchObject({ failed: [{ kind: 'reap-stale-runs', error: 'connection reset' }] })
    // The reconciliation row was still registered before the throw.
    expect(register.mock.calls.map((call) => call[0].targetQueue)).toEqual([REAP_STALE_RUNS_QUEUE, RECONCILE_PREPAID_QUEUE, PURGE_IMPORT_FILES_QUEUE])
    warn.mockRestore()
  })

  it('setup / CLI path (registerTenantSchedules) keeps logging and never throws', async () => {
    const warn = jest.spyOn(billingLogger, 'warn').mockImplementation(() => undefined)
    const register = jest.fn(async () => {
      throw new Error('connection reset')
    })
    await expect(registerTenantSchedules(containerWith(register), TENANT)).resolves.toMatchObject({
      failed: [
        { kind: 'reap-stale-runs', error: 'connection reset' },
        { kind: 'reconcile-prepaid', error: 'connection reset' },
        { kind: 'purge-import-files', error: 'connection reset' },
      ],
    })
    warn.mockRestore()
  })

  it('skips a payload without a tenant and a container without the scheduler', async () => {
    const register = okRegister()
    await expect(registerSchedulesForCreatedDirectoryRecord(containerWith(register), 'organization', { id: ORG })).resolves.toBeNull()
    expect(register).not.toHaveBeenCalled()
    await expect(registerSchedulesForCreatedDirectoryRecord(containerWith(null), 'tenant', { id: TENANT })).resolves.toMatchObject({ schedulerAvailable: false })
  })
})

describe('scheduled-jobs list cache (CRUD API cache) after register', () => {
  const invalidate = invalidateCrudCache as jest.MockedFunction<typeof invalidateCrudCache>
  const orgsOf = (call: unknown[]) => (call[2] as { organizationId: string | null }).organizationId

  beforeEach(() => {
    invalidate.mockClear()
    mockCrudCache.enabled = true
  })
  afterAll(() => {
    mockCrudCache.enabled = false
  })

  function containerWithEm(register: jest.Mock, organizations: Array<{ id: string }>) {
    const find = jest.fn(async () => organizations)
    const scheduler = { register }
    return {
      container: {
        hasRegistration: jest.fn((name: string) => name === 'schedulerService'),
        resolve: jest.fn((name: string) => (name === 'em' ? { fork: () => ({ find }) } : scheduler)),
      },
      find,
    }
  }

  it('an organization row clears the list pages of its organization (and its record tag)', async () => {
    const container = containerWith(okRegister())
    await syncBillRunSchedule(container, scope, ON)
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith(
      container,
      SCHEDULED_JOB_CACHE_RESOURCE,
      { id: billRunScheduleId(ORG), organizationId: ORG, tenantId: TENANT },
      TENANT,
      expect.any(String),
    )
  })

  it('a tenant row clears the list pages of every organization of the tenant', async () => {
    const { container, find } = containerWithEm(okRegister(), [{ id: ORG }, { id: ORG_B }])
    await registerTenantSchedules(container, TENANT)
    expect(find).toHaveBeenCalledWith(expect.anything(), { tenant: TENANT, deletedAt: null }, { fields: ['id'] })
    expect(invalidate.mock.calls.map((call) => [(call[2] as { id: string }).id, orgsOf(call)])).toEqual([
      [tenantScheduleId('reap-stale-runs', TENANT), ORG],
      [tenantScheduleId('reap-stale-runs', TENANT), ORG_B],
      [tenantScheduleId('reconcile-prepaid', TENANT), ORG],
      [tenantScheduleId('reconcile-prepaid', TENANT), ORG_B],
      [tenantScheduleId('purge-import-files', TENANT), ORG],
      [tenantScheduleId('purge-import-files', TENANT), ORG_B],
    ])
  })

  it('falls back to the tenant-wide tags when the organizations cannot be read', async () => {
    const container = containerWith(okRegister())
    await invalidateScheduledJobListCache(container, { id: 'row-1', tenantId: TENANT }, async () => {
      throw new Error('db down')
    })
    expect(invalidate.mock.calls.map(orgsOf)).toEqual([null])
  })

  it('does nothing when the CRUD API cache is off, and never throws', async () => {
    mockCrudCache.enabled = false
    await registerTenantSchedules(containerWith(okRegister()), TENANT)
    expect(invalidate).not.toHaveBeenCalled()

    mockCrudCache.enabled = true
    const warn = jest.spyOn(billingLogger, 'warn').mockImplementation(() => undefined)
    invalidate.mockRejectedValueOnce(new Error('cache down'))
    await expect(
      invalidateScheduledJobListCache(containerWith(okRegister()), { id: 'row-1', tenantId: TENANT, organizationId: ORG }),
    ).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('directory.tenant.deleted / directory.organization.deleted (unregister)', () => {
  const invalidate = invalidateCrudCache as jest.MockedFunction<typeof invalidateCrudCache>
  type Emit = jest.Mock<Promise<void>, [string, Record<string, unknown>]>

  function containerWithUnregister(unregister: jest.Mock, emitEvent?: Emit) {
    const scheduler = { register: okRegister(), unregister }
    return {
      hasRegistration: jest.fn((name: string) => name === 'schedulerService' || (name === 'eventBus' && Boolean(emitEvent))),
      resolve: jest.fn((name: string) => (name === 'eventBus' ? { emitEvent } : scheduler)),
    }
  }
  const okUnregister = () => jest.fn(async (_id: string): Promise<void> => undefined)

  beforeEach(() => {
    invalidate.mockClear()
    mockCrudCache.enabled = true
  })
  afterAll(() => {
    mockCrudCache.enabled = false
  })

  const noOrganizations = async () => [] as string[]

  it('a deleted tenant loses its reaper and reconciliation rows, and they leave the index and list cache', async () => {
    const unregister = okUnregister()
    const emitEvent: Emit = jest.fn(async (_event: string, _payload: Record<string, unknown>) => undefined)
    const container = containerWithUnregister(unregister, emitEvent)
    const result = await unregisterSchedulesForDeletedDirectoryRecord(container, 'tenant', { id: TENANT, tenantId: null } as never, noOrganizations)
    expect(result).toEqual({ schedulerAvailable: true, removed: ['reap-stale-runs', 'reconcile-prepaid', 'purge-import-files'], failed: [] })
    expect(unregister.mock.calls.map((call) => call[0])).toEqual([
      tenantScheduleId('reap-stale-runs', TENANT),
      tenantScheduleId('reconcile-prepaid', TENANT),
      tenantScheduleId('purge-import-files', TENANT),
    ])
    expect(emitEvent.mock.calls).toEqual([
      ['query_index.delete_one', { entityType: SCHEDULED_JOB_INDEX_ENTITY, recordId: tenantScheduleId('reap-stale-runs', TENANT), tenantId: TENANT, organizationId: null }],
      ['query_index.delete_one', { entityType: SCHEDULED_JOB_INDEX_ENTITY, recordId: tenantScheduleId('reconcile-prepaid', TENANT), tenantId: TENANT, organizationId: null }],
      ['query_index.delete_one', { entityType: SCHEDULED_JOB_INDEX_ENTITY, recordId: tenantScheduleId('purge-import-files', TENANT), tenantId: TENANT, organizationId: null }],
    ])
    expect(invalidate).toHaveBeenCalled()
  })

  it("a deleted tenant also loses each organization's scheduled Bill Run row (a tenant delete does not delete its organizations)", async () => {
    const unregister = okUnregister()
    const ORG_2 = '33333333-3333-4333-8333-333333333333'
    const lookup = jest.fn(async (_container: unknown, _tenantId: string) => [ORG, ORG_2])
    const result = await unregisterSchedulesForDeletedDirectoryRecord(containerWithUnregister(unregister), 'tenant', { id: TENANT }, lookup)
    expect(lookup).toHaveBeenCalledWith(expect.anything(), TENANT)
    expect(result).toEqual({
      schedulerAvailable: true,
      removed: ['reap-stale-runs', 'reconcile-prepaid', 'purge-import-files', 'bill-run', 'bill-run'],
      failed: [],
    })
    expect(unregister.mock.calls.map((call) => call[0])).toEqual([
      tenantScheduleId('reap-stale-runs', TENANT),
      tenantScheduleId('reconcile-prepaid', TENANT),
      tenantScheduleId('purge-import-files', TENANT),
      billRunScheduleId(ORG),
      billRunScheduleId(ORG_2),
    ])
  })

  it('a failed organization lookup on tenant delete throws (the subscriber queues a billing retry) before removing anything', async () => {
    const unregister = okUnregister()
    const lookup = jest.fn(async () => {
      throw new Error('db down')
    })
    await expect(
      unregisterSchedulesForDeletedDirectoryRecord(containerWithUnregister(unregister), 'tenant', { id: TENANT }, lookup),
    ).rejects.toThrow('db down')
    expect(unregister).not.toHaveBeenCalled()
  })

  it("a deleted organization loses only its scheduled Bill Run row; the tenant rows stay", async () => {
    const unregister = okUnregister()
    const container = containerWithUnregister(unregister)
    const result = await unregisterSchedulesForDeletedDirectoryRecord(container, 'organization', { id: ORG, tenantId: TENANT })
    expect(result).toMatchObject({ removed: ['bill-run'] })
    expect(unregister.mock.calls).toEqual([[billRunScheduleId(ORG)]])
    expect(invalidate).toHaveBeenCalledWith(
      container,
      SCHEDULED_JOB_CACHE_RESOURCE,
      { id: billRunScheduleId(ORG), organizationId: ORG, tenantId: TENANT },
      TENANT,
      expect.any(String),
    )
  })

  it('attempts every row, then throws one aggregated error so the subscriber queues a billing retry; nothing is cleared for the failed row', async () => {
    const warn = jest.spyOn(billingLogger, 'warn').mockImplementation(() => undefined)
    const unregister = jest.fn(async (id: string) => {
      if (id === tenantScheduleId('reap-stale-runs', TENANT)) throw new Error('connection reset')
    })
    const attempt = unregisterSchedulesForDeletedDirectoryRecord(containerWithUnregister(unregister), 'tenant', { id: TENANT }, noOrganizations)
    await expect(attempt).rejects.toBeInstanceOf(ScheduleSyncError)
    await expect(attempt).rejects.toMatchObject({ failed: [{ kind: 'reap-stale-runs', error: 'connection reset' }] })
    expect(unregister).toHaveBeenCalledTimes(3)
    expect(invalidate.mock.calls.map((call) => (call[2] as { id: string }).id)).not.toContain(tenantScheduleId('reap-stale-runs', TENANT))
    warn.mockRestore()
  })

  it('skips payloads without the needed ids and a container without the scheduler', async () => {
    const unregister = okUnregister()
    await expect(unregisterSchedulesForDeletedDirectoryRecord(containerWithUnregister(unregister), 'organization', { id: ORG })).resolves.toBeNull()
    await expect(unregisterSchedulesForDeletedDirectoryRecord(containerWithUnregister(unregister), 'tenant', { id: '' })).resolves.toBeNull()
    expect(unregister).not.toHaveBeenCalled()
    await expect(unregisterSchedulesForDeletedDirectoryRecord(containerWith(null), 'tenant', { id: TENANT })).resolves.toEqual({
      schedulerAvailable: false,
      removed: [],
      failed: [],
    })
  })
})
