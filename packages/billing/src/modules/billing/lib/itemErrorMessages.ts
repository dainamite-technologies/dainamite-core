import { serverErrorCode, serverErrorString } from './apiErrors'
import { formatBillingDay } from './displayDate'
import { BILL_CYCLE_INTERVAL_MAX, type BillCycle } from './billCycle'
import { periodEveryLabel, statusLabel, type LabelTranslate } from './itemLabels'
import { ownBillingPeriod } from './itemStatusLabel'
import {
  STATUS_PERIOD_END_BEFORE_START,
  STATUS_PERIOD_OVERLAP,
  STATUS_PERIOD_READ_ONLY,
  STATUS_PERIOD_RECURRING_ONLY,
} from './itemStatusPeriods'
import { BILLING_PERIOD_CHANGE_BILLED, MAX_PHASES_PER_ITEM, PHASE_EDIT_BILLED, type PhaseScheduleIssue } from './pricePhases'

/**
 * The operator-facing message for a failed billing item write (item edit,
 * change price, line status). Known codes get a translated sentence with the
 * context the route returns (`billedToDate`; the overlapping period's
 * `overlapStatus` / `overlapFromDate` / `overlapToDate`), dates in the app
 * locale. Any other code is looked up as an i18n key (billing ships one per
 * `billing.item.*` code); without a code the server message or `fallback`.
 */
export function itemWriteErrorMessage(
  t: LabelTranslate,
  locale: string | null | undefined,
  err: unknown,
  fallback: string,
): string {
  const code = serverErrorCode(err)
  const day = (field: string) => {
    const value = serverErrorString(err, field)
    return value ? formatBillingDay(value, locale) : null
  }
  switch (code) {
    case STATUS_PERIOD_OVERLAP: {
      const from = day('overlapFromDate')
      if (!from) {
        return t('billing.items.status.error.overlap', 'This line already has a status in that period. End or remove it first.')
      }
      const status = statusLabel(t, serverErrorString(err, 'overlapStatus'))
      const to = day('overlapToDate')
      return to
        ? t('billing.items.status.error.overlap_closed', 'This overlaps the status "{status}" from {from} to {to}. Change or remove that period first.', {
            status,
            from,
            to,
          })
        : t('billing.items.status.error.overlap_open', 'This overlaps the status "{status}" from {from} (open-ended). Resume or remove that period first.', {
            status,
            from,
          })
    }
    case STATUS_PERIOD_READ_ONLY:
      return t('billing.items.status.error.read_only', 'Status comes from the CPQ subscription. Change it in CPQ.')
    case STATUS_PERIOD_RECURRING_ONLY:
      return t('billing.items.status.error.recurring_only', 'Only recurring lines can be paused or suspended.')
    case STATUS_PERIOD_END_BEFORE_START:
      return t('billing.items.status.error.end_before_start', 'The end date cannot be before the start date.')
    case PHASE_EDIT_BILLED: {
      const billed = day('billedToDate')
      return billed
        ? t(
            'billing.items.phases.error.edit_billed_through',
            'This line is invoiced through {date}. Phases can change only after that day; correct invoiced periods with a credit memo.',
            { date: billed },
          )
        : t(
            'billing.items.phases.error.edit_billed',
            'This change re-prices days that are already invoiced. Phases can change only unbilled periods; correct invoiced periods with a credit memo.',
          )
    }
    case BILLING_PERIOD_CHANGE_BILLED: {
      const billed = day('billedToDate')
      return billed
        ? t(
            'billing.items.period.error.change_billed_through',
            'This line is invoiced through {date}, so its billing period is fixed. End it and add a new item with the new period.',
            { date: billed },
          )
        : t(
            'billing.items.period.error.change_billed',
            'This item is already invoiced, so its billing period is fixed. End it and add a new item with the new period.',
          )
    }
  }
  const message = serverErrorString(err, 'error') ?? (err instanceof Error && err.message ? err.message : null)
  if (code) return t(code, message ?? fallback)
  return message ?? fallback
}

/**
 * Why an own billing period cannot be saved, in words ("The billing period can
 * be at most every 24 months."), or null when billing supports it. The same
 * limits as the items route (`BILL_CYCLE_INTERVAL_MAX`); `unit` null = follow
 * the account cycle (always fine).
 */
export function billingPeriodMessage(
  t: LabelTranslate,
  unit: string | null | undefined,
  interval: number | null | undefined,
  locale?: string | null,
): string | null {
  if (unit === null || unit === undefined) return null
  const max = BILL_CYCLE_INTERVAL_MAX[unit as BillCycle]
  const longest = ownBillingPeriod(unit, max)
  if (max === undefined || !longest) return t('billing.items.period.error.unit', 'Pick a billing period unit: days, weeks, months or years.')
  if (interval === null || interval === undefined || Number.isInteger(interval) && interval >= 1 && interval <= max) return null
  return t('billing.items.period.error.max', 'The billing period can be at most {period}.', {
    period: periodEveryLabel(t, longest.unit, max, locale),
  })
}

/** A phase schedule problem (`validatePhaseSchedule`) in words: "Phase 2: give a duration or a last day". */
export function phaseIssueMessage(t: LabelTranslate, issue: PhaseScheduleIssue): string {
  const n = issue.index + 1
  switch (issue.path) {
    case 'phases':
      return issue.index === 0
        ? t('billing.items.phases.error.empty', 'Add at least one phase, or switch phases off')
        : t('billing.items.phases.max_reached', 'At most {max} phases per item', { max: MAX_PHASES_PER_ITEM })
    case 'durationCount':
      return t('billing.items.phases.error.duration', 'Phase {n}: the duration must be a whole number of at least 1', { n })
    case 'durationUnit':
      return t('billing.items.phases.error.length', 'Phase {n}: give a duration or a last day', { n })
    case 'value':
      return t('billing.items.phases.error.value', 'Phase {n}: enter a value of 0 or more (percent off: 0 to 100)', { n })
    default:
      return t('billing.items.phases.error.dates', 'Phase {n}: pick a last day on or after the phase start (phases run back to back)', { n })
  }
}
