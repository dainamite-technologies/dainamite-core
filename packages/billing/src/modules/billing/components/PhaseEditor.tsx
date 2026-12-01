"use client"
import * as React from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { formatBillingDay } from '../lib/displayDate'
import { MAX_PHASES_PER_ITEM, PHASE_DURATION_UNITS, PHASE_PRICE_TYPES, type PhaseDurationUnit, type PhasePriceType } from '../lib/pricePhases'
import {
  canAddPhase,
  movePhaseRow,
  newPhaseRow,
  startingPhaseRows,
  phaseRowFullyBilled,
  phaseRowRanges,
  type PhaseEditorRow,
} from '../lib/phaseEditorRows'
import { shiftIsoDay } from '../lib/itemStatusLabel'
import { dayRangeLabel, unitWordLabel } from '../lib/itemLabels'
import { MoneyInput } from './MoneyInput'

/**
 * Price-phase editor of a recurring item (price-phases spec §4.1): ordered
 * rows of name, duration (count + unit) or "until" date, price type and value,
 * max 12. Each row shows the dates it resolves to from the bill start date:
 * phases run back to back, the regular price applies after the last one.
 * Prices are per the item's billing period.
 *
 * Once the item is invoiced (`billedToDate`), rows whose every day is billed
 * are read-only: the server refuses to re-price invoiced days
 * (`phaseEditTouchesBilled`), so the form does not offer it.
 */

export type PhaseEditorProps = {
  rows: PhaseEditorRow[]
  onChange: (rows: PhaseEditorRow[]) => void
  billStartDate: string
  currencyCode?: string
  /** Index of the row the last validation flagged (highlighted). */
  errorIndex?: number | null
  /** Last invoiced day of the item (edit mode); fully billed rows are read-only. */
  billedToDate?: string | null
  /** The item's regular price: the first row of a new schedule keeps invoiced days at it (`startingPhaseRows`). */
  regularPrice?: string | null
}

export function PhaseEditor({
  rows,
  onChange,
  billStartDate,
  currencyCode,
  errorIndex = null,
  billedToDate = null,
  regularPrice = null,
}: PhaseEditorProps) {
  const t = useT()
  const locale = useLocale()
  const ranges = React.useMemo(() => phaseRowRanges(billStartDate, rows), [billStartDate, rows])

  const update = (index: number, patch: Partial<PhaseEditorRow>) => {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  /** The unit word agrees with the number typed next to it ("1 month", "5 months"; Polish "1 miesiąc", "5 miesięcy"). */
  const unitLabel = (unit: PhaseDurationUnit, countText: string): string => {
    const count = Number(countText)
    return unitWordLabel(t, unit, Number.isInteger(count) && count > 0 ? count : 2, locale)
  }

  const priceTypeLabel = (type: PhasePriceType): string => {
    switch (type) {
      case 'free':
        return t('billing.items.phases.price.free', 'Free')
      case 'fixed':
        return t('billing.items.phases.price.fixed', 'Fixed price')
      case 'percent_off':
        return t('billing.items.phases.price.percent_off', '% off')
      case 'amount_off':
        return t('billing.items.phases.price.amount_off', 'Amount off')
    }
  }

  const lastEnd = ranges.length > 0 ? ranges[ranges.length - 1] : null
  const locked = rows.map((_, index) => phaseRowFullyBilled(ranges[index], billedToDate))

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">
        {t(
          'billing.items.phases.help',
          'Phases run back to back from the bill start date; the regular price applies after the last one. Prices are per the item’s billing period.',
        )}
      </p>
      {billedToDate ? (
        <p className="text-xs text-muted-foreground" data-testid="billing-phases-billed-through">
          {t(
            'billing.items.phases.billed_through',
            'Billed through {date}. Phases that are fully invoiced are read-only; changes apply only after that day.',
            { date: formatBillingDay(billedToDate, locale) },
          )}
        </p>
      ) : null}
      {rows.map((row, index) => {
        const range = ranges[index]
        const flagged = errorIndex === index
        const rowLocked = locked[index]
        // A row may not move above or below a locked (invoiced) row.
        const canMoveUp = !rowLocked && index > 0 && !locked[index - 1]
        const canMoveDown = !rowLocked && index < rows.length - 1 && !locked[index + 1]
        return (
          <div
            key={row.key}
            className={`rounded-md border p-3 ${flagged ? 'border-destructive' : 'border-border'}`}
            data-testid={`billing-phase-row-${index}`}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {t('billing.items.phases.row_title', 'Phase {n}', { n: index + 1 })}
                {' · '}
                {range
                  ? dayRangeLabel(t, range.start, range.end, locale)
                  : t('billing.items.phases.range_pending', 'dates appear once the phase is complete')}
                {rowLocked ? ` · ${t('billing.items.phases.row_billed', 'invoiced, read-only')}` : ''}
              </span>
              <div className="flex items-center gap-1">
                <IconButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t('billing.items.phases.move_up', 'Move up')}
                  disabled={!canMoveUp}
                  onClick={() => onChange(movePhaseRow(rows, index, index - 1))}
                >
                  <ArrowUp />
                </IconButton>
                <IconButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t('billing.items.phases.move_down', 'Move down')}
                  disabled={!canMoveDown}
                  onClick={() => onChange(movePhaseRow(rows, index, index + 1))}
                >
                  <ArrowDown />
                </IconButton>
                <IconButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t('billing.items.phases.remove', 'Remove phase')}
                  disabled={rowLocked}
                  onClick={() => onChange(rows.filter((_, i) => i !== index))}
                >
                  <Trash2 />
                </IconButton>
              </div>
            </div>
            {/* Every cell is min-w-0 and the two-control cells wrap, so the
                price with its currency suffix never runs past the card edge. */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-4" data-testid={`billing-phase-row-${index}-fields`}>
              <label className="flex min-w-0 flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.items.phases.name', 'Name (optional)')}</span>
                <Input
                  value={row.name}
                  disabled={rowLocked}
                  maxLength={120}
                  placeholder={t('billing.items.phases.name_placeholder', 'e.g. Free trial')}
                  onChange={(event) => update(index, { name: event.currentTarget.value })}
                />
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-sm">
                <span className="text-muted-foreground">{t('billing.items.phases.length', 'Length')}</span>
                <Select
                  value={row.mode}
                  disabled={rowLocked}
                  onValueChange={(next) => update(index, { mode: next === 'until' ? 'until' : 'duration' })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="duration">{t('billing.items.phases.mode.duration', 'For a duration')}</SelectItem>
                    <SelectItem value="until">{t('billing.items.phases.mode.until', 'Until a date')}</SelectItem>
                  </SelectContent>
                </Select>
              </label>
              {row.mode === 'duration' ? (
                <div className="flex min-w-0 flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">{t('billing.items.phases.duration', 'Duration')}</span>
                  <div className="flex min-w-0 gap-2">
                    <Input
                      type="number"
                      min="1"
                      step="1"
                      className="w-20 shrink-0"
                      disabled={rowLocked}
                      aria-label={t('billing.items.phases.duration_count', 'Duration count')}
                      value={row.durationCount}
                      onChange={(event) => update(index, { durationCount: event.currentTarget.value })}
                    />
                    <Select
                      value={row.durationUnit}
                      disabled={rowLocked}
                      onValueChange={(next) => update(index, { durationUnit: next as PhaseDurationUnit })}
                    >
                      <SelectTrigger className="min-w-0 flex-1" aria-label={t('billing.items.phases.duration_unit', 'Duration unit')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {PHASE_DURATION_UNITS.map((unit) => (
                          <SelectItem key={unit} value={unit}>
                            {unitLabel(unit, row.durationCount)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              ) : (
                <label className="flex min-w-0 flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">{t('billing.items.phases.until', 'Last day')}</span>
                  <Input
                    type="date"
                    value={row.untilDate}
                    disabled={rowLocked}
                    min={range?.start ?? billStartDate}
                    onChange={(event) => update(index, { untilDate: event.currentTarget.value })}
                  />
                </label>
              )}
              <div className="flex min-w-0 flex-col gap-1 text-sm" data-testid={`billing-phase-row-${index}-price`}>
                <span className="text-muted-foreground">{t('billing.items.phases.price', 'Price')}</span>
                <div className="flex min-w-0 flex-wrap gap-2">
                  <Select
                    value={row.priceType}
                    disabled={rowLocked}
                    onValueChange={(next) => update(index, { priceType: next as PhasePriceType })}
                  >
                    <SelectTrigger className="min-w-[8rem] flex-1" aria-label={t('billing.items.phases.price_type', 'Price type')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PHASE_PRICE_TYPES.map((type) => (
                        <SelectItem key={type} value={type}>
                          {priceTypeLabel(type)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {row.priceType === 'percent_off' ? (
                    <Input
                      type="number"
                      min="0"
                      max="100"
                      step="0.01"
                      className="w-24 shrink-0"
                      disabled={rowLocked}
                      aria-label={t('billing.items.phases.value_percent', 'Percent off')}
                      value={row.value}
                      onChange={(event) => update(index, { value: event.currentTarget.value })}
                    />
                  ) : row.priceType !== 'free' ? (
                    <MoneyInput
                      currencyCode={currencyCode}
                      wrapperClassName="min-w-[7rem] flex-1"
                      step="0.01"
                      min="0"
                      disabled={rowLocked}
                      aria-label={t('billing.items.phases.value_amount', 'Amount')}
                      value={row.value}
                      onChange={(event) => update(index, { value: event.currentTarget.value })}
                    />
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        )
      })}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!canAddPhase(rows)}
          onClick={() =>
            onChange(
              rows.length === 0
                ? startingPhaseRows({ billStartDate, billedToDate, regularPrice })
                : [...rows, newPhaseRow({ priceType: 'percent_off', value: '' })],
            )
          }
        >
          <Plus size={14} />
          {t('billing.items.phases.add', 'Add phase')}
        </Button>
        <span className="text-xs text-muted-foreground">
          {!canAddPhase(rows)
            ? t('billing.items.phases.max_reached', 'At most {max} phases per item', { max: MAX_PHASES_PER_ITEM })
            : lastEnd
              ? t('billing.items.phases.regular_from', 'Regular price from {date}', {
                  date: formatBillingDay(shiftIsoDay(lastEnd.end, 1), locale),
                })
              : null}
        </span>
      </div>
    </div>
  )
}
