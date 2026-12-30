/**
 * Human text for subscription status actions (review #5, #6, #8): action and
 * status labels, scheduled changes, outcomes and refusals. Everything the
 * operator reads is translated and names things; no enum codes, ids or ISO
 * dates. Pure: callers pass `t` and a day formatter (app locale), so the page,
 * the dialog and the tests share it.
 */
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { SubscriptionStatusAction } from './subscriptionStatusActions'
import { NEXT_SCHEDULED_STATUS_DATE_KEY, STATUS_REASON_CODE_METADATA_KEY, SCHEDULED_STATUS_METADATA_KEY, addDays } from './statusSchedule'

export type DayFormatter = (day: string) => string

const ACTIONS: readonly string[] = ['pause', 'suspend', 'grace', 'resume', 'terminate']

export function isStatusAction(value: unknown): value is SubscriptionStatusAction {
  return typeof value === 'string' && ACTIONS.includes(value)
}

/**
 * Status label of a subscription, subscription item or asset, without React
 * (server code, AI tools, the inventory pages). Never the raw code.
 */
export function inventoryStatusText(t: TranslateFn, status: string): string {
  switch (status) {
    case 'pending': return t('cpq.inventory.status.pending', 'Pending')
    case 'active': return t('cpq.inventory.status.active', 'Active')
    case 'delivered': return t('cpq.inventory.status.delivered', 'Delivered')
    case 'returned': return t('cpq.inventory.status.returned', 'Returned')
    case 'cancelled': return t('cpq.inventory.status.cancelled', 'Cancelled')
    case 'suspended': return t('cpq.inventory.status.suspended', 'Suspended')
    case 'paused': return t('cpq.inventory.status.paused', 'Paused')
    case 'grace': return t('cpq.inventory.status.grace', 'Grace period')
    case 'terminated': return t('cpq.inventory.status.terminated', 'Terminated')
    case 'expired': return t('cpq.inventory.status.expired', 'Expired')
    case 'superseded': return t('cpq.inventory.status.superseded', 'Superseded')
    default: return t('cpq.inventory.status.other', 'Other status')
  }
}

/** Billing cycle label of a subscription (`INVENTORY_BILLING_CYCLES`), never the raw code. */
export function billingCycleText(t: TranslateFn, cycle: string | null | undefined): string {
  switch (cycle) {
    case 'monthly': return t('cpq.inventory.billingCycle.monthly', 'Every month')
    case 'quarterly': return t('cpq.inventory.billingCycle.quarterly', 'Every 3 months')
    case 'annually': return t('cpq.inventory.billingCycle.annually', 'Every year')
    default: return t('cpq.inventory.billingCycle.other', 'Other billing cycle')
  }
}

/** Internal keys the page never lists as metadata: the scheduled status changes have their own banner, the reason code its own label. */
const INTERNAL_METADATA_KEYS: readonly string[] = [SCHEDULED_STATUS_METADATA_KEY, NEXT_SCHEDULED_STATUS_DATE_KEY, STATUS_REASON_CODE_METADATA_KEY]

/** The metadata entries a person may see (internal scheduling keys left out). */
export function visibleMetadataEntries(metadata: Record<string, unknown> | null | undefined): Array<[string, unknown]> {
  return Object.entries(metadata ?? {}).filter(([key]) => !INTERNAL_METADATA_KEYS.includes(key))
}

/** The button / verb label: Pause, Suspend, Grace period, Resume, Terminate. */
export function statusActionLabel(t: TranslateFn, action: SubscriptionStatusAction): string {
  switch (action) {
    case 'pause': return t('cpq.inventory.statusActions.action.pause', 'Pause')
    case 'suspend': return t('cpq.inventory.statusActions.action.suspend', 'Suspend')
    case 'grace': return t('cpq.inventory.statusActions.action.grace', 'Grace period')
    case 'resume': return t('cpq.inventory.statusActions.action.resume', 'Resume')
    case 'terminate': return t('cpq.inventory.statusActions.action.terminate', 'Terminate')
  }
}

/** The noun: a pause, a suspension, a grace period, a resume, a termination. */
export function statusActionNoun(t: TranslateFn, action: SubscriptionStatusAction): string {
  switch (action) {
    case 'pause': return t('cpq.inventory.statusActions.noun.pause', 'Pause')
    case 'suspend': return t('cpq.inventory.statusActions.noun.suspend', 'Suspension')
    case 'grace': return t('cpq.inventory.statusActions.noun.grace', 'Grace period')
    case 'resume': return t('cpq.inventory.statusActions.noun.resume', 'Resume')
    case 'terminate': return t('cpq.inventory.statusActions.noun.terminate', 'Termination')
  }
}

/** Change-log `reasonCode` of a status entry → label (never the raw code). */
export function statusReasonCodeLabel(t: TranslateFn, code: string | null | undefined): string | null {
  if (!code) return null
  if (isStatusAction(code)) return statusActionNoun(t, code)
  if (code === 'scheduled_change_applied') return t('cpq.inventory.statusActions.appliedOnDate', 'Applied automatically on its date')
  return null
}

export const STATUS_REASON_CODE_KEY_PREFIX = 'cpq.statusReasonCodes.'

/**
 * Translation key of a structured status reason code (`reasonCode` of a status
 * action, kept as `statusReasonCode`), e.g.
 * `cpq.statusReasonCodes.walix.funding.grace`. The codes belong to
 * the module that writes them, so CPQ ships no entries: that module ships the
 * key in its own dictionaries (module dictionaries are merged into one).
 * Built by concatenation on purpose: CPQ's i18n guard requires en.json entries
 * for a template-literal prefix, and these entries live outside CPQ.
 */
export function statusReasonCodeKey(code: string): string {
  return STATUS_REASON_CODE_KEY_PREFIX + code
}

/**
 * Reason of a status change or of a stopped row, as the operator reads it:
 * the label of its structured code in the current language when a module
 * ships one, else the stored free text (data written by the caller, shown as
 * is). Null when there is neither.
 */
export function statusReasonText(
  t: TranslateFn,
  reasonCode: string | null | undefined,
  reasonText: string | null | undefined,
): string | null {
  const text = typeof reasonText === 'string' && reasonText.trim().length > 0 ? reasonText.trim() : null
  if (reasonCode) {
    const label = t(statusReasonCodeKey(reasonCode), '').trim()
    if (label.length > 0 && label !== statusReasonCodeKey(reasonCode)) return label
  }
  return text
}

/** The structured reason code of a status change-log row (its status lines all carry the action's code). */
export function changeLogStatusReasonCode(lineChanges: ReadonlyArray<{ action?: string; statusReasonCode?: unknown }> | null | undefined): string | null {
  for (const change of lineChanges ?? []) {
    if (change.action === 'status' && typeof change.statusReasonCode === 'string' && change.statusReasonCode.length > 0) return change.statusReasonCode
  }
  return null
}

export type ScheduledStatusView = { action: string; fromDate: string; toDate?: string | null }

/** "Pause scheduled from 1 Feb 2027" / "… until 10 Feb 2027", one per scheduled change, joined. */
export function scheduledStatusText(t: TranslateFn, scheduled: ScheduledStatusView[] | null | undefined, fmtDay: DayFormatter): string | null {
  const parts: string[] = []
  for (const entry of scheduled ?? []) {
    if (!isStatusAction(entry.action)) continue
    const action = statusActionNoun(t, entry.action)
    parts.push(entry.toDate
      ? t('cpq.inventory.statusActions.scheduled.fromTo', '{action} scheduled from {from} until {to}', { action, from: fmtDay(entry.fromDate), to: fmtDay(entry.toDate) })
      : t('cpq.inventory.statusActions.scheduled.from', '{action} scheduled from {from}', { action, from: fmtDay(entry.fromDate) }))
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

/** "from 10 Jan 2027 until 19 Jan 2027 · no charge" for a stopped row. */
export function stopPeriodText(
  t: TranslateFn,
  row: { status: string; statusFromDate?: string | null; statusToDate?: string | null; statusChargeBehavior?: string | null },
  fmtDay: DayFormatter,
): string | null {
  if (!row.statusFromDate || (row.status !== 'paused' && row.status !== 'suspended' && row.status !== 'grace')) return null
  const from = row.statusFromDate.slice(0, 10)
  const to = row.statusToDate ? row.statusToDate.slice(0, 10) : null
  if (to && to < from) {
    // Walix item 6: a resume dated on the stop's own start ended it the day
    // before it began ("from 11 Jan until 10 Jan"). The planner now ends such
    // a stop at once; rows stored before that read as what happened.
    return t('cpq.inventory.statusActions.period.cancelledByResume', 'cancelled by the resume from {date}', { date: fmtDay(addDays(to, 1)) })
  }
  const period = row.statusToDate
    ? t('cpq.inventory.statusActions.period.fromTo', 'from {from} until {to}', { from: fmtDay(row.statusFromDate), to: fmtDay(row.statusToDate) })
    : t('cpq.inventory.statusActions.period.from', 'from {from}', { from: fmtDay(row.statusFromDate) })
  const charge = row.statusChargeBehavior === 'no_charge'
    ? t('cpq.inventory.statusActions.charge.noChargeShort', 'no charge')
    : t('cpq.inventory.statusActions.charge.chargeShort', 'charged')
  return `${period} · ${charge}`
}

export type StatusActionOutcome = {
  action: SubscriptionStatusAction
  target: string
  fromDate: string
  effect: 'now' | 'scheduled' | 'dates_only'
  today: string
}

/** The success flash after a status action. */
export function statusActionSuccessText(t: TranslateFn, outcome: StatusActionOutcome, statusLabel: (status: string) => string, fmtDay: DayFormatter): string {
  const date = fmtDay(outcome.fromDate)
  if (outcome.effect === 'scheduled') {
    return t('cpq.inventory.statusActions.done.scheduled', '{action} of {target} scheduled from {date}.', { action: statusActionNoun(t, outcome.action), target: outcome.target, date })
  }
  if (outcome.effect === 'dates_only') {
    return outcome.fromDate <= outcome.today
      ? t('cpq.inventory.statusActions.done.cancelled', 'The scheduled change of {target} is cancelled; it keeps running.', { target: outcome.target })
      : t('cpq.inventory.statusActions.done.resumesOn', '{target} runs again from {date}.', { target: outcome.target, date })
  }
  const status = statusLabel(outcome.action === 'resume' ? 'active'
    : outcome.action === 'pause' ? 'paused'
      : outcome.action === 'suspend' ? 'suspended'
        : outcome.action === 'grace' ? 'grace' : 'terminated')
  return t('cpq.inventory.statusActions.done.now', '{target}: {status} from {date}.', { target: outcome.target, status, date })
}

export type StatusActionErrorBody = {
  error?: string
  code?: string
  action?: string
  currentStatus?: string
}

/** A refusal from `POST /inventory/subscriptions/actions`, translated from its `code`. */
export function statusActionErrorText(
  t: TranslateFn,
  body: StatusActionErrorBody | null | undefined,
  target: string,
  statusLabel: (status: string) => string,
): string {
  const fallback = t('cpq.inventory.statusActions.error', 'The status change failed.')
  if (!body?.code) return fallback
  const action = isStatusAction(body.action) ? statusActionLabel(t, body.action) : ''
  const status = body.currentStatus ? statusLabel(body.currentStatus) : ''
  switch (body.code) {
    case 'action_not_allowed':
      return t('cpq.inventory.statusActions.errors.notAllowed', '{action} is not possible while {target} is {status}.', { action, target, status })
    case 'subscription_not_running':
      return t('cpq.inventory.statusActions.errors.subscriptionNotRunning', 'Items can change status only on a subscription that has started and has not ended; it is {status}.', { status })
    case 'nothing_to_resume':
      return t('cpq.inventory.statusActions.errors.nothingToResume', 'Nothing to resume on that date: {target} is not stopped then.', { target })
    case 'to_before_from':
      return t('cpq.inventory.statusActions.toBeforeFrom', 'The end date cannot be before the start date.')
    default:
      return fallback
  }
}

type ScheduledRef = { action?: string; fromDate?: string }
type ResumableRow = {
  name: string
  status: string
  statusFromDate?: string | null
  scheduledStatuses?: ScheduledRef[] | null
  children?: ResumableRow[]
}

function stopKeys(list: ScheduledRef[] | null | undefined): string[] {
  return (list ?? []).filter((entry) => entry.action !== 'terminate').map((entry) => `${entry.action}:${entry.fromDate}`)
}

/**
 * Review #8: a whole-subscription resume also resumes items stopped (or with
 * a stop scheduled) on their own. Their names, for the Resume dialog.
 */
export function alsoResumedItemNames(
  sub: { status: string; statusFromDate?: string | null; scheduledStatuses?: ScheduledRef[] | null },
  items: ResumableRow[],
): string[] {
  const names: string[] = []
  const subStops = new Set(stopKeys(sub.scheduledStatuses))
  const visit = (rows: ResumableRow[]) => {
    for (const row of rows) {
      const stoppedOnItsOwn = (row.status === 'paused' || row.status === 'suspended' || row.status === 'grace')
        && (row.status !== sub.status || (row.statusFromDate ?? null) !== (sub.statusFromDate ?? null))
      const scheduledOnItsOwn = stopKeys(row.scheduledStatuses).some((key) => !subStops.has(key))
      if ((stoppedOnItsOwn || scheduledOnItsOwn) && !names.includes(row.name)) names.push(row.name)
      visit(row.children ?? [])
    }
  }
  visit(items)
  return names
}

/** Today's date in the browser's time zone (`YYYY-MM-DD`), not UTC. */
export function localToday(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}
