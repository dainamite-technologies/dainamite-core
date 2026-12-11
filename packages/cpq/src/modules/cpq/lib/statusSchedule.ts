/**
 * D6 (spec 2026-11-26 line status), review fixes #2 / #3: status actions are
 * effective-dated.
 *
 *   - An action dated today or earlier changes the status now.
 *   - An action dated after today is **scheduled**: the row keeps its status
 *     and the change waits in `metadata.scheduledStatuses` (date order) until
 *     the daily job (`workers/apply-scheduled-statuses.ts`) applies it on its
 *     date. Billing is told at once (the event carries the future dates), so
 *     it plans the period itself.
 *   - A pause / suspension / grace with an end date ends on its own: the daily
 *     job sets the row back to `active` the day after `statusToDate`.
 *   - A resume cancels every scheduled stop dated on or after it (CPQ and
 *     billing: the event lists them in `cancelledScheduled`) and ends the stop
 *     in force on its date the day before. With `keepLaterStops` (opt-in,
 *     Walix L4) it ends only the stop in force on its date and keeps the stops
 *     scheduled after it; a stop starting on the resume date is still
 *     cancelled. A stop in force that starts on or after the resume date never
 *     runs, so the resume ends it now (it used to get an end date before its
 *     start).
 *   - Every action may carry a structured `reasonCode` beside the free-text
 *     `reason` (Walix L3), e.g. `prepaid.insufficient_funds`, so an
 *     integration finds its own stops without matching text. The code of the
 *     period in force is kept in `metadata.statusReasonCode`, a scheduled
 *     change keeps its own.
 *   - Another action is checked against the status the row will have on its
 *     date (current status plus the earlier scheduled changes). It replaces
 *     the scheduled stops dated on or after it; a later scheduled terminate
 *     stays (pause in March, terminate in April both hold).
 *
 * No schema change: the status columns describe the current period, the
 * scheduled changes live in the row's jsonb `metadata`.
 *
 * Pure (no ORM, no DI): the service applies the plans, the page and the AI
 * tool read the same shapes.
 */
import type { InventorySubscriptionStatus } from '../services/types'
import {
  SUBSCRIPTION_STATUS_ACTION_FROM,
  SUBSCRIPTION_STATUS_ACTION_TARGET,
  type StatusChargeBehavior,
  type SubscriptionStatusAction,
} from './subscriptionStatusActions'

export const SCHEDULED_STATUS_METADATA_KEY = 'scheduledStatuses'
/** The first scheduled date, kept next to the list so the daily job can query it. */
export const NEXT_SCHEDULED_STATUS_DATE_KEY = 'nextScheduledStatusDate'
/** The structured reason code of the status period in force (`reason` is its text). */
export const STATUS_REASON_CODE_METADATA_KEY = 'statusReasonCode'

/**
 * A reason code: a short machine token, namespaced by its owner, e.g.
 * `prepaid.insufficient_funds`, `walix:funding_grace`. Letters, digits and
 * `_ . : -`, starting with a letter or digit, at most 64 characters.
 */
export const STATUS_REASON_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

export type ScheduledStatusAction = Exclude<SubscriptionStatusAction, 'resume'>

export interface ScheduledStatusChange {
  action: ScheduledStatusAction
  status: InventorySubscriptionStatus
  /** `YYYY-MM-DD`, after the day it was scheduled. */
  fromDate: string
  toDate: string | null
  chargeBehavior: StatusChargeBehavior | null
  reason: string | null
  /** Structured reason code; absent when the action had none. */
  reasonCode?: string | null
}

/** A scheduled stop that was cancelled; billing removes its period. */
export interface CancelledScheduledStatus {
  status: InventorySubscriptionStatus
  fromDate: string
  /** The cancelled stop's reason code, when it had one (whose stop it was). */
  reasonCode?: string
}

export const STOP_STATUSES: readonly InventorySubscriptionStatus[] = ['paused', 'suspended', 'grace']

export function isStopStatus(status: string | null | undefined): boolean {
  return STOP_STATUSES.includes(status as InventorySubscriptionStatus)
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const SCHEDULED_ACTIONS: readonly string[] = ['pause', 'suspend', 'grace', 'terminate']

/** `YYYY-MM-DD` of a date column value (string or Date). */
export function isoDay(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10)
  if (typeof value === 'string' && ISO_DAY.test(value.slice(0, 10))) return value.slice(0, 10)
  return null
}

export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function readOne(raw: unknown): ScheduledStatusChange | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const action = record.action
  const fromDate = isoDay(record.fromDate)
  if (typeof action !== 'string' || !SCHEDULED_ACTIONS.includes(action) || !fromDate) return null
  const scheduledAction = action as ScheduledStatusAction
  const chargeBehavior = record.chargeBehavior === 'charge' || record.chargeBehavior === 'no_charge' ? record.chargeBehavior : null
  return {
    action: scheduledAction,
    status: SUBSCRIPTION_STATUS_ACTION_TARGET[scheduledAction],
    fromDate,
    toDate: isoDay(record.toDate),
    chargeBehavior,
    reason: typeof record.reason === 'string' && record.reason.length > 0 ? record.reason : null,
    ...(isReasonCode(record.reasonCode) ? { reasonCode: record.reasonCode } : {}),
  }
}

export function isReasonCode(value: unknown): value is string {
  return typeof value === 'string' && STATUS_REASON_CODE_PATTERN.test(value)
}

/** The reason code of the status period in force, stored in the row's `metadata`; null when none. */
export function readStatusReasonCode(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') return null
  const code = (metadata as Record<string, unknown>)[STATUS_REASON_CODE_METADATA_KEY]
  return isReasonCode(code) ? code : null
}

/** A copy of `metadata` with the reason code of the period in force set (removed when null); null when nothing is left. */
export function withStatusReasonCode(
  metadata: Record<string, unknown> | null | undefined,
  code: string | null | undefined,
): Record<string, unknown> | null {
  const next: Record<string, unknown> = { ...(metadata ?? {}) }
  if (code) next[STATUS_REASON_CODE_METADATA_KEY] = code
  else delete next[STATUS_REASON_CODE_METADATA_KEY]
  return Object.keys(next).length > 0 ? next : null
}

function cancelledEntry(change: Pick<ScheduledStatusChange, 'status' | 'fromDate' | 'reasonCode'>): CancelledScheduledStatus {
  return { status: change.status, fromDate: change.fromDate, ...(change.reasonCode ? { reasonCode: change.reasonCode } : {}) }
}

/** The scheduled changes stored on a row, in date order (malformed entries are ignored). */
export function readScheduledStatuses(metadata: unknown): ScheduledStatusChange[] {
  if (!metadata || typeof metadata !== 'object') return []
  const raw = (metadata as Record<string, unknown>)[SCHEDULED_STATUS_METADATA_KEY]
  if (!Array.isArray(raw)) return []
  return raw.map(readOne).filter((entry): entry is ScheduledStatusChange => entry !== null).sort((a, b) => a.fromDate.localeCompare(b.fromDate))
}

/** A copy of `metadata` with the scheduled changes set (removed when empty); null when nothing is left. */
export function withScheduledStatuses(
  metadata: Record<string, unknown> | null | undefined,
  changes: ScheduledStatusChange[],
): Record<string, unknown> | null {
  const next: Record<string, unknown> = { ...(metadata ?? {}) }
  const sorted = [...changes].sort((a, b) => a.fromDate.localeCompare(b.fromDate))
  if (sorted.length > 0) {
    next[SCHEDULED_STATUS_METADATA_KEY] = sorted.map((change) => ({ ...change }))
    next[NEXT_SCHEDULED_STATUS_DATE_KEY] = sorted[0].fromDate
  } else {
    delete next[SCHEDULED_STATUS_METADATA_KEY]
    delete next[NEXT_SCHEDULED_STATUS_DATE_KEY]
  }
  return Object.keys(next).length > 0 ? next : null
}

export interface StatusRowState {
  status: string
  statusFromDate: string | null
  statusToDate: string | null
  statusChargeBehavior: StatusChargeBehavior | null
  statusReason: string | null
  /** Structured reason code of the period in force (`metadata.statusReasonCode`). */
  statusReasonCode?: string | null
  /** Date order. */
  scheduled: ScheduledStatusChange[]
}

export interface StatusActionRequest {
  action: SubscriptionStatusAction
  fromDate: string
  /** Stop actions only. */
  toDate: string | null
  /** Stop actions only (already defaulted). */
  chargeBehavior: StatusChargeBehavior | null
  reason: string | null
  /** Structured reason code beside `reason` (any action). */
  reasonCode?: string | null
  /**
   * Resume only, opt-in: end only the stop in force on `fromDate` and keep
   * the stops scheduled after it. Default (false): cancel every scheduled
   * stop dated on or after `fromDate`.
   */
  keepLaterStops?: boolean
}

export type StatusActionErrorCode =
  | 'action_not_allowed'
  | 'nothing_to_resume'
  | 'subscription_not_running'

/** How the plan takes effect: now, scheduled for later, or only on dates (end / cancel a stop). */
export type StatusPlanEffect = 'now' | 'scheduled' | 'dates_only'

export type StatusRowPlan =
  | {
      ok: false
      code: StatusActionErrorCode
      /** The row's status on the action date. */
      status: string
      scheduled: ScheduledStatusChange | null
    }
  | {
      ok: true
      next: StatusRowState
      effect: StatusPlanEffect
      /** Status before → after the action takes effect. */
      fromStatus: string
      toStatus: InventorySubscriptionStatus
      cancelled: CancelledScheduledStatus[]
    }

/**
 * The current status on `day`: a stop whose end date lies before `day` has
 * ended (the daily job may not have run yet).
 */
export function statusOn(row: Pick<StatusRowState, 'status' | 'statusToDate'>, day: string): string {
  if (isStopStatus(row.status) && row.statusToDate && row.statusToDate < day) return 'active'
  return row.status
}

/** The status on `day` with the scheduled changes dated on or before it. */
export function projectedStatusOn(row: StatusRowState, day: string): string {
  let status = statusOn(row, day)
  for (const change of row.scheduled) {
    if (change.fromDate > day) break
    status = isStopStatus(change.status) && change.toDate && change.toDate < day ? 'active' : change.status
  }
  return status
}

function activeFrom(row: StatusRowState, fromDate: string, reason: string | null, reasonCode: string | null = null): StatusRowState {
  return { ...row, status: 'active', statusFromDate: fromDate, statusToDate: null, statusChargeBehavior: null, statusReason: reason, statusReasonCode: reasonCode }
}

function planResume(row: StatusRowState, req: StatusActionRequest, today: string): StatusRowPlan {
  const next: StatusRowState = { ...row, scheduled: [] }
  const cancelled: CancelledScheduledStatus[] = []
  const end = addDays(req.fromDate, -1)
  let changed = false
  let effect: StatusPlanEffect = 'dates_only'
  for (const change of row.scheduled) {
    if (req.keepLaterStops && change.fromDate > req.fromDate) {
      // L4 opt-in: a stop scheduled after the resume date stays. (One
      // starting ON it is cancelled below: billing's resume removes a period
      // that starts on the resume date.)
      next.scheduled.push(change)
      continue
    }
    if (change.action !== 'terminate' && change.fromDate >= req.fromDate) {
      // Resumed before the stop starts: the scheduled stop never happens.
      cancelled.push(cancelledEntry(change))
      changed = true
      continue
    }
    if (change.action !== 'terminate' && (change.toDate === null || change.toDate > end)) {
      // A scheduled stop running on the resume date ends the day before.
      next.scheduled.push({ ...change, toDate: end })
      changed = true
      continue
    }
    next.scheduled.push(change)
  }
  const current = statusOn(row, req.fromDate)
  // The current stop runs on the resume date unless a scheduled change starts in between.
  const currentStillInForce = isStopStatus(current) && !row.scheduled.some((change) => change.fromDate < req.fromDate)
  if (currentStillInForce) {
    // A stop that starts on or after the resume date has no day before it to
    // run on (e.g. applied by a run for a later processing date): the resume
    // ends it now. Ending it "the day before" would put its end before its
    // start ("Grace from 11 Jan until 10 Jan").
    const neverRuns = !!row.statusFromDate && row.statusFromDate >= req.fromDate
    if (req.fromDate <= today || neverRuns) {
      // A stop recorded with a start after the resume date (data written
      // before effective dating, or by a later processing date) is cancelled
      // in billing too.
      if (row.statusFromDate && row.statusFromDate > req.fromDate) {
        cancelled.push(cancelledEntry({ status: row.status as InventorySubscriptionStatus, fromDate: row.statusFromDate, reasonCode: row.statusReasonCode }))
      }
      Object.assign(next, activeFrom(next, req.fromDate, req.reason, req.reasonCode ?? null))
      effect = 'now'
      changed = true
    } else if (row.statusToDate === null || row.statusToDate > end) {
      // A future resume ends the current stop the day before.
      next.statusToDate = end
      changed = true
    }
  }
  if (!changed) {
    const onDate = projectedStatusOn(row, req.fromDate)
    return {
      ok: false,
      code: isStopStatus(current) || row.scheduled.length > 0 ? 'nothing_to_resume' : 'action_not_allowed',
      status: onDate,
      scheduled: row.scheduled[0] ?? null,
    }
  }
  return { ok: true, next, effect, fromStatus: row.status, toStatus: 'active', cancelled }
}

/**
 * Plans one status action on one row (a subscription or an item). Validates
 * against the XD-215 state machine on the action date (with the earlier
 * scheduled changes) and fits the action into the row's schedule.
 */
export function planStatusAction(row: StatusRowState, req: StatusActionRequest, today: string): StatusRowPlan {
  if (req.action === 'resume') return planResume(row, req, today)

  const target = SUBSCRIPTION_STATUS_ACTION_TARGET[req.action]
  const onDate = projectedStatusOn({ ...row, scheduled: row.scheduled.filter((change) => change.fromDate < req.fromDate) }, req.fromDate)
  if (!SUBSCRIPTION_STATUS_ACTION_FROM[req.action].includes(onDate as InventorySubscriptionStatus)) {
    return { ok: false, code: 'action_not_allowed', status: onDate, scheduled: row.scheduled[0] ?? null }
  }
  const cancelled: CancelledScheduledStatus[] = []
  const kept: ScheduledStatusChange[] = []
  for (const change of row.scheduled) {
    if (change.fromDate < req.fromDate) { kept.push(change); continue }
    // On or after the new action: a later terminate stays (unless this is a
    // terminate, which replaces it); scheduled stops are replaced.
    if (change.action === 'terminate') {
      if (req.action !== 'terminate') kept.push(change)
      continue
    }
    cancelled.push(cancelledEntry(change))
  }
  const isStop = target !== 'terminated'
  // An earlier scheduled stop still running on the new date ends the day before.
  const before = kept.map((change) =>
    change.fromDate < req.fromDate && change.action !== 'terminate' && (change.toDate === null || change.toDate >= req.fromDate)
      ? { ...change, toDate: addDays(req.fromDate, -1) }
      : change)
  const next: StatusRowState = { ...row, scheduled: before }
  if (req.fromDate > today) {
    next.scheduled = [...before, {
      action: req.action as ScheduledStatusAction,
      status: target,
      fromDate: req.fromDate,
      toDate: isStop ? req.toDate : null,
      chargeBehavior: isStop ? req.chargeBehavior : null,
      reason: req.reason,
      ...(req.reasonCode ? { reasonCode: req.reasonCode } : {}),
    }].sort((a, b) => a.fromDate.localeCompare(b.fromDate))
    return { ok: true, next, effect: 'scheduled', fromStatus: onDate, toStatus: target, cancelled }
  }
  next.status = target
  next.statusFromDate = req.fromDate
  next.statusToDate = isStop ? req.toDate : null
  next.statusChargeBehavior = isStop ? req.chargeBehavior : null
  next.statusReason = req.reason
  next.statusReasonCode = req.reasonCode ?? null
  return { ok: true, next, effect: 'now', fromStatus: row.status, toStatus: target, cancelled }
}

/** The row with its first scheduled change applied now (daily job), or null when none. */
export function applyScheduledNow(row: StatusRowState): StatusRowState | null {
  const [scheduled, ...rest] = row.scheduled
  if (!scheduled) return null
  const isStop = scheduled.action !== 'terminate'
  return {
    ...row,
    status: scheduled.status,
    statusFromDate: scheduled.fromDate,
    statusToDate: isStop ? scheduled.toDate : null,
    statusChargeBehavior: isStop ? scheduled.chargeBehavior : null,
    statusReason: scheduled.reason,
    statusReasonCode: scheduled.reasonCode ?? null,
    scheduled: rest,
  }
}

/** The row back to active after its stop ended (`statusToDate` passed), or null when it has not ended by `today`. */
export function expiredStopResumed(row: StatusRowState, today: string): StatusRowState | null {
  if (!isStopStatus(row.status) || !row.statusToDate || row.statusToDate >= today) return null
  return activeFrom(row, addDays(row.statusToDate, 1), null)
}
