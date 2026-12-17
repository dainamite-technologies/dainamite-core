/**
 * `mercato billing schedule [--run]` (xd-249, decided 2026-12-01).
 */

import { BillingRun, BillingSettings } from '../../data/entities'
import { BILL_RUN_SCHEDULE_QUEUE, PURGE_IMPORT_FILES_QUEUE, RECONCILE_PREPAID_QUEUE, REAP_STALE_RUNS_QUEUE } from '../../lib/billingSchedules'
import { applyBillingSchedules, formatScheduleReport } from '../../lib/scheduleCli'
import cli, { resolveAllScopes } from '../../cli'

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
      // The live-scope guard (directory Organization): the organization and its tenant exist.
      return { id: where.organizationId ?? 'org' }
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

  it('registers the tenant rows once and a Bill Run row only for the organization that opted in', async () => {
    const register = jest.fn(async (_registration: unknown) => undefined)
    const em = createEm({ [ORG_A]: true })
    const reports = await applyBillingSchedules({ em: em as never, container: schedulerContainer(register), scopes, run: false })
    const regs = register.mock.calls.map(
      (call) => call[0] as { targetQueue: string; scopeType: string; organizationId?: string; isEnabled?: boolean; scheduleValue: string },
    )
    expect(regs.map((reg) => reg.targetQueue)).toEqual([REAP_STALE_RUNS_QUEUE, RECONCILE_PREPAID_QUEUE, PURGE_IMPORT_FILES_QUEUE, BILL_RUN_SCHEDULE_QUEUE])
    expect(regs[3]).toMatchObject({ organizationId: ORG_A, isEnabled: true, scheduleValue: '0 5 * * *' })
    expect(regs.filter((reg) => reg.scopeType === 'tenant')).toHaveLength(3)
    expect(reports[1].registration.skipped).toEqual(['bill-run'])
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

describe('resolveAllScopes (which organizations `mercato billing schedule` touches)', () => {
  function emReturning(rows: Array<{ id: string; tenant: { id: string } }>) {
    return { find: jest.fn(async (..._args: unknown[]) => rows) }
  }

  it('skips deleted organizations and the organizations of a deleted tenant (a tenant delete keeps them)', async () => {
    const em = emReturning([{ id: ORG_A, tenant: { id: TENANT } }])
    await expect(resolveAllScopes(em as never, {})).resolves.toEqual([{ organizationId: ORG_A, tenantId: TENANT }])
    expect(em.find.mock.calls[0][1]).toEqual({ isActive: true, deletedAt: null, tenant: { deletedAt: null } })
  })

  it('--tenant and --org narrow the scope and keep the deleted-tenant filter', async () => {
    const em = emReturning([])
    await resolveAllScopes(em as never, { tenant: TENANT, org: ORG_B })
    expect(em.find.mock.calls[0][1]).toEqual({ isActive: true, deletedAt: null, id: ORG_B, tenant: { id: TENANT, deletedAt: null } })
  })
})
