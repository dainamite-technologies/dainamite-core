import type { BillRunOutcomeStatus, BillRunStatus } from '../data/validators'

/**
 * Translated labels for Bill Run and per-account outcome statuses (runs list,
 * run detail). Literal i18n keys per value, so the dictionary checker sees
 * them; an unexpected value is shown humanised, never as the raw code.
 */

export type LabelTranslate = (key: string, fallback: string) => string

export function humanizeCode(value: string): string {
  const text = value.replace(/_/g, ' ').trim()
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : ''
}

export function billRunStatusLabel(status: BillRunStatus | string, t: LabelTranslate): string {
  switch (status) {
    case 'running':
      return t('billing.runs.status.running', 'Running')
    case 'completed':
      return t('billing.runs.status.completed', 'Completed')
    case 'partial_failure':
      return t('billing.runs.status.partial_failure', 'Partial failure')
    case 'failed':
      return t('billing.runs.status.failed', 'Failed')
    default:
      return humanizeCode(status)
  }
}

export function billRunOutcomeStatusLabel(status: BillRunOutcomeStatus | string, t: LabelTranslate): string {
  switch (status) {
    case 'success':
      return t('billing.runs.outcomes.status.success', 'Success')
    case 'success_with_warnings':
      return t('billing.runs.outcomes.status.success_with_warnings', 'Success with warnings')
    case 'skipped_existing_draft':
      return t('billing.runs.outcomes.status.skipped_existing_draft', 'Skipped: draft exists')
    case 'skipped_existing_statement':
      return t('billing.runs.outcomes.status.skipped_existing_statement', 'Skipped: statement exists')
    case 'failed':
      return t('billing.runs.outcomes.status.failed', 'Failed')
    default:
      return humanizeCode(status)
  }
}
