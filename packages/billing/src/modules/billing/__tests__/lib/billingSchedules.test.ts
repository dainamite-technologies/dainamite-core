/**
 * xd-249 scheduled jobs (decided 2026-12-01): scheduler registrations per
 * organization.
 */

import {
  BILL_RUN_SCHEDULE_QUEUE,
  RECONCILE_PREPAID_QUEUE,
  REAP_STALE_RUNS_QUEUE,
  billRunScheduleRegistration,
  billingScheduleId,
  dailyCronAt,
  isSchedulerAvailable,
  maintenanceScheduleRegistrations,
  registerBillingSchedules,
  syncBillRunSchedule,
} from '../../lib/billingSchedules'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const scope = { tenantId: TENANT, organizationId: ORG }

function containerWith(register: jest.Mock | null) {
  return {
    hasRegistration: jest.fn((name: string) => register !== null && name === 'schedulerService'),
    resolve: jest.fn(() => ({ register })),
  }
}

describe('billingScheduleId', () => {
  it('is a stable UUID-shaped id per kind and organization', () => {
    const id = billingScheduleId('bill-run', ORG)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(billingScheduleId('bill-run', ORG)).toBe(id)
    expect(billingScheduleId('bill-run', ORG_B)).not.toBe(id)
    expect(billingScheduleId('reap-stale-runs', ORG)).not.toBe(id)
    expect(billingScheduleId('reconcile-prepaid', ORG)).not.toBe(billingScheduleId('reap-stale-runs', ORG))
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
  it('is a module-authored, organization-scoped daily queue job, off unless opted in', () => {
    const reg = billRunScheduleRegistration(scope, { scheduledRunEnabled: false, scheduledRunTime: '02:00' })
    expect(reg).toMatchObject({
      id: billingScheduleId('bill-run', ORG),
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
  })

  it('follows the opt-in flag and time', () => {
    const reg = billRunScheduleRegistration(scope, { scheduledRunEnabled: true, scheduledRunTime: '06:30' })
    expect(reg.isEnabled).toBe(true)
    expect(reg.scheduleValue).toBe('30 6 * * *')
  })

  it('falls back to 02:00 and off for a row without the new columns', () => {
    const reg = billRunScheduleRegistration(scope, {} as never)
    expect(reg.isEnabled).toBe(false)
    expect(reg.scheduleValue).toBe('0 2 * * *')
  })
})

describe('maintenanceScheduleRegistrations', () => {
  it('registers the reaper every 15 minutes and the reconciliation daily, both always on', () => {
    const [reaper, reconcile] = maintenanceScheduleRegistrations(scope)
    expect(reaper).toMatchObject({ targetQueue: REAP_STALE_RUNS_QUEUE, scheduleValue: '*/15 * * * *', isEnabled: true })
    expect(reconcile).toMatchObject({ targetQueue: RECONCILE_PREPAID_QUEUE, scheduleValue: '30 3 * * *', isEnabled: true })
    for (const reg of [reaper, reconcile]) {
      expect(reg).toMatchObject({ sourceType: 'module', sourceModule: 'billing', scopeType: 'organization', organizationId: ORG })
    }
  })
})

describe('registerBillingSchedules', () => {
  const settings = { scheduledRunEnabled: false, scheduledRunTime: '02:00' }

  it('does nothing without a container or a scheduler module', async () => {
    await expect(registerBillingSchedules(undefined, scope, settings)).resolves.toEqual({
      schedulerAvailable: false,
      registered: [],
      failed: [],
    })
    const container = containerWith(null)
    expect(isSchedulerAvailable(container)).toBe(false)
    await expect(registerBillingSchedules(container, scope, settings)).resolves.toMatchObject({ schedulerAvailable: false })
    expect(container.resolve).not.toHaveBeenCalled()
  })

  it('upserts all three schedules of the organization', async () => {
    const register = jest.fn(async (_registration: unknown) => undefined)
    const result = await registerBillingSchedules(containerWith(register), scope, settings)
    expect(result).toEqual({
      schedulerAvailable: true,
      registered: ['bill-run', 'reap-stale-runs', 'reconcile-prepaid'],
      failed: [],
    })
    expect(register.mock.calls.map((call) => (call[0] as { targetQueue: string }).targetQueue)).toEqual([
      BILL_RUN_SCHEDULE_QUEUE,
      REAP_STALE_RUNS_QUEUE,
      RECONCILE_PREPAID_QUEUE,
    ])
  })

  it('reports a failing entry and keeps registering the others', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const register = jest.fn(async (reg: { targetQueue: string }) => {
      if (reg.targetQueue === REAP_STALE_RUNS_QUEUE) throw new Error('limit reached')
    })
    const result = await registerBillingSchedules(containerWith(register), scope, settings)
    expect(result.registered).toEqual(['bill-run', 'reconcile-prepaid'])
    expect(result.failed).toEqual([{ kind: 'reap-stale-runs', error: 'limit reached' }])
    warn.mockRestore()
  })
})

describe('syncBillRunSchedule', () => {
  it('registers only the scheduled Bill Run entry', async () => {
    const register = jest.fn(async (_registration: unknown) => undefined)
    await expect(
      syncBillRunSchedule(containerWith(register), scope, { scheduledRunEnabled: true, scheduledRunTime: '04:15' }),
    ).resolves.toEqual({ schedulerAvailable: true })
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0][0]).toMatchObject({ targetQueue: BILL_RUN_SCHEDULE_QUEUE, isEnabled: true, scheduleValue: '15 4 * * *' })
  })

  it('reports a missing scheduler and propagates a scheduler refusal', async () => {
    await expect(
      syncBillRunSchedule(containerWith(null), scope, { scheduledRunEnabled: true, scheduledRunTime: '04:15' }),
    ).resolves.toEqual({ schedulerAvailable: false })
    const register = jest.fn(async () => {
      throw new Error('nope')
    })
    await expect(
      syncBillRunSchedule(containerWith(register), scope, { scheduledRunEnabled: true, scheduledRunTime: '04:15' }),
    ).rejects.toThrow('nope')
  })
})
