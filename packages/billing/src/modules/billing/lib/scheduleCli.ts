import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getBillingSettings } from './billingSettings'
import { registerBillingSchedules, type RegisterSchedulesResult, type SchedulerContainer } from './billingSchedules'
import { runScheduledBillRun, type ScheduledRunDeps, type ScheduledRunOutcome } from './scheduledBillRun'

/**
 * `mercato billing schedule [--run] [--tenant <id>] [--org <id>]` (xd-249,
 * decided 2026-12-01). Organizations created before the scheduled jobs
 * existed have no scheduler rows: this registers the three billing schedules
 * for every matching active organization (idempotent upsert, the scheduled
 * Bill Run keeps the organization's opt-in setting). With `--run` it also runs
 * the scheduled Bill Run right away, with the same guards as the job (only
 * when the organization opted in, at most once per day).
 */

export type ScheduleCliScope = { tenantId: string; organizationId: string }

export type ScheduleCliReport = ScheduleCliScope & {
  scheduledRunEnabled: boolean
  scheduledRunTime: string
  registration: RegisterSchedulesResult
  run?: ScheduledRunOutcome
}

export async function applyBillingSchedules(params: {
  em: EntityManager
  container: SchedulerContainer
  scopes: ScheduleCliScope[]
  run: boolean
  deps?: ScheduledRunDeps
}): Promise<ScheduleCliReport[]> {
  const reports: ScheduleCliReport[] = []
  for (const scope of params.scopes) {
    const em = params.em.fork()
    const settings = await getBillingSettings(em, scope)
    const registration = await registerBillingSchedules(params.container, scope, settings)
    const report: ScheduleCliReport = {
      ...scope,
      scheduledRunEnabled: settings.scheduledRunEnabled === true,
      scheduledRunTime: settings.scheduledRunTime,
      registration,
    }
    if (params.run) {
      report.run = await runScheduledBillRun(em, params.container as unknown as AwilixContainer, scope, params.deps)
    }
    reports.push(report)
  }
  return reports
}

export function formatScheduleReport(report: ScheduleCliReport): string {
  const head = `[billing schedule] tenant=${report.tenantId} org=${report.organizationId}`
  const registration = report.registration.schedulerAvailable
    ? `registered ${report.registration.registered.join(', ') || 'nothing'}` +
      (report.registration.failed.length
        ? `; failed ${report.registration.failed.map((f) => `${f.kind} (${f.error})`).join(', ')}`
        : '')
    : 'scheduler module not installed, nothing registered'
  const bill = report.scheduledRunEnabled
    ? `scheduled Bill Run ON at ${report.scheduledRunTime} UTC`
    : 'scheduled Bill Run off (enable it on the billing settings page)'
  const run = report.run ? `; run now: ${report.run.status}` : ''
  return `${head} ${registration}; ${bill}${run}`
}
