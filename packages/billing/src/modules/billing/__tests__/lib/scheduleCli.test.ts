/**
 * `mercato billing schedule [--run]` (xd-249, decided 2026-12-01).
 */

import { BillingRun, BillingSettings } from '../../data/entities'
import { BILL_RUN_SCHEDULE_QUEUE } from '../../lib/billingSchedules'
import { applyBillingSchedules, formatScheduleReport } from '../../lib/scheduleCli'
import cli from '../../cli'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

function createEm(enabledByOrg: Record<string, boolean>) {
  const em = {
    findOne: jest.fn(async (entity: unknown, where: { organizationId: string }) => {
      if (entity === BillingSettings) {
        return { id: `s-${where.organizationId}`, scheduledRunEnabled: enabledByOrg[where.organizationId] ?? false, scheduledRunTime: '05:00' }
      }
      if (entity === BillingRun) return null
      return null
    }),
    execute: jest.fn(),
    fork: jest.fn((): unknown => em),
  }
  return em
}

function schedulerContainer(register: jest.Mock | null) {
  return {
    hasRegistration: (name: string) => register !== null && name === 'schedulerService',
    resolve: () => ({ register }),
  }
}

const scopes = [
  { tenantId: TENANT, organizationId: ORG_A },
  { tenantId: TENANT, organizationId: ORG_B },
]

describe('mercato billing schedule', () => {
  it('is registered as a billing CLI command', () => {
    expect(cli.map((command) => command.command)).toContain('schedule')
  })

  it('registers the three schedules for every organization, keeping each opt-in setting', async () => {
    const register = jest.fn(async (_registration: unknown) => undefined)
    const em = createEm({ [ORG_A]: true })
    const reports = await applyBillingSchedules({ em: em as never, container: schedulerContainer(register), scopes, run: false })
    expect(register).toHaveBeenCalledTimes(6)
    const billRunRegs = register.mock.calls
      .map((call) => call[0] as { targetQueue: string; organizationId: string; isEnabled: boolean; scheduleValue: string })
      .filter((reg) => reg.targetQueue === BILL_RUN_SCHEDULE_QUEUE)
    expect(billRunRegs).toEqual([
      expect.objectContaining({ organizationId: ORG_A, isEnabled: true, scheduleValue: '0 5 * * *' }),
      expect.objectContaining({ organizationId: ORG_B, isEnabled: false }),
    ])
    expect(reports.map((r) => r.run)).toEqual([undefined, undefined])
    expect(formatScheduleReport(reports[0])).toContain('scheduled Bill Run ON at 05:00 UTC')
    expect(formatScheduleReport(reports[1])).toContain('scheduled Bill Run off')
  })

  it('--run runs the scheduled Bill Run now, only where the organization opted in', async () => {
    const register = jest.fn(async (_registration: unknown) => undefined)
    const em = createEm({ [ORG_A]: true })
    const runBillRun = jest.fn(async () => ({ billRun: { id: 'run-1', status: 'completed' }, outcomes: [] }))
    const reports = await applyBillingSchedules({
      em: em as never,
      container: schedulerContainer(register),
      scopes,
      run: true,
      deps: { runBillRun: runBillRun as never },
    })
    expect(runBillRun).toHaveBeenCalledTimes(1)
    expect((runBillRun.mock.calls[0] as unknown[])[2]).toMatchObject({ organizationId: ORG_A, triggeredBy: 'schedule' })
    expect(reports.map((r) => r.run?.status)).toEqual(['ran', 'disabled'])
    expect(formatScheduleReport(reports[0])).toContain('run now: ran')
  })

  it('says so when the scheduler module is not installed', async () => {
    const em = createEm({})
    const reports = await applyBillingSchedules({ em: em as never, container: schedulerContainer(null), scopes: [scopes[0]], run: false })
    expect(reports[0].registration.schedulerAvailable).toBe(false)
    expect(formatScheduleReport(reports[0])).toContain('scheduler module not installed')
  })
})
