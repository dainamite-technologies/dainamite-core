import type { EntityManager } from '@mikro-orm/postgresql'
import type { DueStatusChangesResult } from '../services/cpqInventoryService'
import type { TenantScope } from '../services/types'
import { assertProcessingDateAllowed, getCpqSettings, todayUtc } from './cpqSettings'

type StatusScheduleService = {
  applyDueStatusChanges(scope: TenantScope, asOfDate?: string): Promise<DueStatusChangesResult>
}

export type StatusScheduleRunResult = DueStatusChangesResult & { asOfDate: string }

/**
 * On-demand run of the daily status job as of a day (spec 2026-12-10,
 * UC-C10, rules 13 and CD2), shared by `POST /api/cpq/inventory/status-schedule/run`
 * and `mercato cpq status-schedule --run --as-of`.
 *
 * Without `asOfDate` it runs as of today (UTC), like the daily job. A day
 * after today is refused with the coded 422
 * `cpq.status_schedule.future_not_allowed` unless the organization's CPQ
 * settings allow future processing dates; nothing is applied then.
 */
export async function runStatusScheduleAsOf(
  em: EntityManager,
  service: StatusScheduleService,
  scope: TenantScope,
  asOfDate?: string | null,
  now: Date = new Date(),
): Promise<StatusScheduleRunResult> {
  const today = todayUtc(now)
  const date = asOfDate || today
  if (date > today) {
    const settings = await getCpqSettings(em, scope)
    assertProcessingDateAllowed(date, settings, today)
  }
  const result = await service.applyDueStatusChanges(scope, date)
  return { asOfDate: date, ...result }
}
