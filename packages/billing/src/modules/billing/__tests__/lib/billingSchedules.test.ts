/**
 * xd-249 scheduled jobs (decided 2026-12-01): one scheduled Bill Run row per
 * opted-in organization, one reaper and one reconciliation row per tenant.
 */

import {
  BILL_RUN_SCHEDULE_QUEUE,
  RECONCILE_PREPAID_QUEUE,
  REAP_STALE_RUNS_QUEUE,
  billRunScheduleId,
  billRunScheduleRegistration,
  dailyCronAt,
  isSchedulerAvailable,
  registerBillingSchedules,
  registerTenantSchedules,
  syncBillRunSchedule,
  tenantScheduleId,
  tenantScheduleRegistrations,
} from '../../lib/billingSchedules'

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
  it('one tenant-scoped reaper (every 15 minutes) and reconciliation (daily) row, without an enabled flag', () => {
    const [reaper, reconcile] = tenantScheduleRegistrations(TENANT)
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
    for (const reg of [reaper, reconcile]) {
      // The scheduler's tenant scope: tenantId and NO organizationId.
      expect(reg).toMatchObject({ scopeType: 'tenant', tenantId: TENANT, sourceType: 'module', sourceModule: 'billing', targetPayload: { scope: { tenantId: TENANT } } })
      expect(reg).not.toHaveProperty('organizationId')
      // Omitted on purpose: the scheduler keeps the stored flag (operator choice), new rows start enabled.
      expect(reg).not.toHaveProperty('isEnabled')
    }
  })
})

describe('registerTenantSchedules', () => {
  it('upserts the two tenant rows', async () => {
    const register = okRegister()
    await expect(registerTenantSchedules(containerWith(register), TENANT)).resolves.toEqual({
      schedulerAvailable: true,
      registered: ['reap-stale-runs', 'reconcile-prepaid'],
      skipped: [],
      failed: [],
    })
    expect(register.mock.calls.map((call) => call[0].targetQueue)).toEqual([REAP_STALE_RUNS_QUEUE, RECONCILE_PREPAID_QUEUE])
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
    expect(result).toEqual({ schedulerAvailable: true, registered: ['reap-stale-runs', 'reconcile-prepaid'], skipped: ['bill-run'], failed: [] })
    expect(exists).toHaveBeenCalledWith(billRunScheduleId(ORG))
    expect(register).toHaveBeenCalledTimes(2)
  })

  it('opted in: tenant rows plus the enabled Bill Run row', async () => {
    const register = okRegister()
    const result = await registerBillingSchedules(containerWith(register), scope, ON)
    expect(result.registered).toEqual(['reap-stale-runs', 'reconcile-prepaid', 'bill-run'])
    expect(register.mock.calls[2][0]).toMatchObject({ targetQueue: BILL_RUN_SCHEDULE_QUEUE, isEnabled: true })
  })

  it('opted out with an existing row: the row is kept in sync (disabled)', async () => {
    const register = okRegister()
    const exists = jest.fn(async () => true)
    const result = await registerBillingSchedules(containerWith(register, exists), scope, OFF)
    expect(result.registered).toContain('bill-run')
    expect(register.mock.calls[2][0]).toMatchObject({ targetQueue: BILL_RUN_SCHEDULE_QUEUE, isEnabled: false })
  })

  it('tenantRows: false registers only the organization row', async () => {
    const register = okRegister()
    await registerBillingSchedules(containerWith(register), { tenantId: TENANT, organizationId: ORG_B }, ON, { tenantRows: false })
    expect(register.mock.calls.map((call) => call[0].targetQueue)).toEqual([BILL_RUN_SCHEDULE_QUEUE])
  })

  it('reports a failing entry and keeps registering the others', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const register = jest.fn(async (reg: Reg) => {
      if (reg.targetQueue === REAP_STALE_RUNS_QUEUE) throw new Error('limit reached')
    })
    const result = await registerBillingSchedules(containerWith(register), scope, ON)
    expect(result.registered).toEqual(['reconcile-prepaid', 'bill-run'])
    expect(result.failed).toEqual([{ kind: 'reap-stale-runs', error: 'limit reached' }])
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
