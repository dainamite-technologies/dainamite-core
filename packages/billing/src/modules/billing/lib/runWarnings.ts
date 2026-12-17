import { formatBillingDay } from './displayDate'
import { humanizeCode } from './runStatusLabel'

/**
 * Readable lines for the warnings of a Bill Run outcome (run detail page),
 * instead of the raw JSON the engine stores. Items are shown by their
 * description (`item_names` from `GET /api/billing/run-outcomes`), never by id.
 * `skipped_items` is left out: the run detail lists those in their own table.
 */

export type WarningTranslate = (key: string, fallback: string, params?: Record<string, string | number>) => string

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : []
}

export function describeRunWarnings(
  warnings: Record<string, unknown> | null | undefined,
  itemNames: Record<string, string> | null | undefined,
  t: WarningTranslate,
  locale?: string | null,
): string[] {
  if (!warnings) return []
  const lines: string[] = []
  for (const [key, value] of Object.entries(warnings)) {
    switch (key) {
      case 'skipped_items':
        break
      case 'unmatched_usage_uoms': {
        const units = stringList(value)
        if (units.length)
          lines.push(t('billing.runs.warnings.unmatched_usage_uoms', 'Usage with no matching item: {units}', { units: units.join(', ') }))
        break
      }
      case 'currency_mismatch_items': {
        const ids = stringList(value)
        if (ids.length) {
          const items = ids.map((id) => itemNames?.[id] ?? t('billing.runs.warnings.unknown_item', 'Item')).join(', ')
          lines.push(t('billing.runs.warnings.currency_mismatch_items', 'Item currency differs from the account: {items}', { items }))
        }
        break
      }
      case 'negative_total_bill_dates': {
        const dates = stringList(value)
        if (dates.length) {
          const formatted = dates.map((date) => formatBillingDay(date, locale)).join(', ')
          lines.push(t('billing.runs.warnings.negative_total_bill_dates', 'Draft total below zero for: {dates}', { dates: formatted }))
        }
        break
      }
      case 'catch_up_cap_reached':
        if (value === true)
          lines.push(t('billing.runs.warnings.catch_up_cap_reached', 'Catch-up limit reached: the remaining cycles wait for the next run'))
        break
      default: {
        // A warning added later still reads as text, never as JSON.
        if (value === false || value === null || value === undefined) break
        const values = stringList(value)
        lines.push(values.length ? `${humanizeCode(key)}: ${values.join(', ')}` : humanizeCode(key))
      }
    }
  }
  return lines
}
