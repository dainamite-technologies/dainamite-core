"use client"
import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { formatBillingDay } from '../lib/displayDate'
import type { ItemStatus } from '../lib/itemStatusPeriods'
import type { PhasePriceType } from '../lib/pricePhases'
import {
  currentPhasePill,
  currentStatusPill,
  upcomingStatusPeriod,
  type ItemStatusPill,
  type OwnPeriodUnit,
  type PhaseRow,
  type StatusPeriodRow,
} from '../lib/itemStatusLabel'
import { ownPeriodLabel, periodEveryLabel, phaseName, phasePriceText, statusLabel, statusPeriodTooltip } from '../lib/itemLabels'

/**
 * Translated labels + pills for a billing line's own period, price phase and
 * status (line-period-and-status spec §4.2-4.3, price-phases spec §4.1). The
 * pure "what to show" lives in `lib/itemStatusLabel.ts`, the words in
 * `lib/itemLabels.ts` (shared with the AI tools and invoice lines).
 */

type Translate = ReturnType<typeof useT>

export function statusName(t: Translate, status: ItemStatus | string): string {
  return statusLabel(t, status)
}

export function statusVariant(status: ItemStatus | string): 'warning' | 'error' | 'info' {
  if (status === 'suspended') return 'error'
  if (status === 'grace') return 'info'
  return 'warning'
}

/** "every year", "every 3 months" (plural form from `locale`). */
export function periodLabel(t: Translate, unit: OwnPeriodUnit, count: number, locale?: string | null): string {
  return periodEveryLabel(t, unit, count, locale)
}

/** Own billing period of a line, or "Same as account". */
export function ownPeriodText(
  t: Translate,
  unit: string | null | undefined,
  interval: number | string | null | undefined,
  locale?: string | null,
): string {
  return ownPeriodLabel(t, unit, interval, locale)
}

/** "Free", "COP 12,500.00", "20% off", "EUR 5.00 off" (money in the app locale). */
export function phasePriceLabel(
  t: Translate,
  priceType: PhasePriceType,
  value: number | null,
  currencyCode?: string | null,
  locale?: string | null,
): string {
  return phasePriceText(t, priceType, value, currencyCode, locale)
}

export function phaseDisplayName(
  t: Translate,
  name: string | null,
  index: number,
  priceType: PhasePriceType,
  value?: number | string | null,
): string {
  return phaseName(t, name, index, priceType, value)
}

export function useStatusPillText(): (pill: ItemStatusPill) => string {
  const t = useT()
  const locale = useLocale()
  return React.useCallback(
    (pill: ItemStatusPill) => {
      if (!pill.until) return statusName(t, pill.status)
      const date = formatBillingDay(pill.until, locale)
      switch (pill.status) {
        case 'paused':
          return t('billing.items.status.paused_until', 'Paused until {date}', { date })
        case 'suspended':
          return t('billing.items.status.suspended_until', 'Suspended until {date}', { date })
        case 'grace':
          return t('billing.items.status.grace_until', 'Grace period until {date}', { date })
      }
    },
    [locale, t],
  )
}

/** A status pill with its period, charging and reason as the tooltip (always shown, reason or not). */
function WithPeriodTooltip({ period, children }: { period: StatusPeriodRow | null; children: React.ReactElement }) {
  const t = useT()
  const locale = useLocale()
  if (!period) return children
  const text = statusPeriodTooltip(t, period, locale)
  return (
    <SimpleTooltip content={text}>
      <span className="inline-flex cursor-help" aria-label={text} tabIndex={0}>
        {children}
      </span>
    </SimpleTooltip>
  )
}

/** Service status pill (status in force today), or nothing when the line is active. */
export function ItemStatusTag({ periods, today }: { periods: readonly StatusPeriodRow[] | null | undefined; today: string }) {
  const t = useT()
  const text = useStatusPillText()
  const pill = currentStatusPill(periods, today)
  if (!pill) return null
  const period = periods?.find((p) => p.id === pill.periodId) ?? null
  return (
    <WithPeriodTooltip period={period}>
      <Tag variant={statusVariant(pill.status)}>
        {text(pill)}
        {pill.noCharge ? ` · ${t('billing.items.status.no_charge_short', 'not charged')}` : ''}
      </Tag>
    </WithPeriodTooltip>
  )
}

/** Next status that has not started yet, e.g. "Paused from 10 Jan", or nothing. */
export function ItemUpcomingStatusTag({ periods, today }: { periods: readonly StatusPeriodRow[] | null | undefined; today: string }) {
  const t = useT()
  const locale = useLocale()
  const next = upcomingStatusPeriod(periods, today)
  if (!next) return null
  const from = formatBillingDay(next.fromDate, locale)
  const text =
    next.status === 'suspended'
      ? t('billing.items.status.suspended_from', 'Suspended from {date}', { date: from })
      : next.status === 'grace'
        ? t('billing.items.status.grace_from', 'Grace period from {date}', { date: from })
        : t('billing.items.status.paused_from', 'Paused from {date}', { date: from })
  return (
    <WithPeriodTooltip period={next}>
      <Tag variant="neutral">{text}</Tag>
    </WithPeriodTooltip>
  )
}

/** Current (or first upcoming) price phase pill, e.g. "Free trial until 13 Dec". */
export function ItemPhaseTag({
  phases,
  phasesEnabled,
  today,
}: {
  phases: readonly PhaseRow[] | null | undefined
  phasesEnabled: boolean | null | undefined
  today: string
}) {
  const t = useT()
  const locale = useLocale()
  const pill = currentPhasePill(phases, phasesEnabled, today)
  if (!pill) return null
  const name = phaseDisplayName(t, pill.name, pill.index, pill.priceType, pill.value)
  const date = formatBillingDay(pill.endDate, locale)
  return (
    <Tag variant="brand">
      {pill.upcoming
        ? t('billing.items.phases.pill_upcoming', '{name} from {from}, until {date}', {
            name,
            from: formatBillingDay(pill.startDate, locale),
            date,
          })
        : t('billing.items.phases.pill_current', '{name} until {date}', { name, date })}
    </Tag>
  )
}
