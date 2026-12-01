'use client'

import * as React from 'react'
import { adjustmentErrorText, isAboveStandard } from '../../../../../lib/priceAdjustmentView'
import { isOnTarget, targetOf, targetKey } from '../../../../../lib/targetPrice'
import {
  inlineMonthRangeText, kindOfTarget, stateText, targetName, targetOptionLabel, targetState, type DialogCharge, type DialogLine, type StoredRow, type TargetOption,
} from '../../../../../lib/priceDialogView'
import { useViewText } from '../../../../../components/useViewText'

export type PreviewError = { adjustmentId: string; code: string; conflictsWith?: string; chargeCode?: string; fromMonth?: number; toMonth?: number | null }

/** Charges a target prices: the line's (bundle's) charges of its type, or the one charge. */
function affected(option: TargetOption, bundle: DialogLine[]): Array<{ line: DialogLine; charge: DialogCharge }> {
  const target = option.target
  return bundle.flatMap((line) => line.charges.filter((charge) => {
    if (charge.chargeType === 'usage') return false
    if (target.level === 'charge') return line.lineId === target.quoteLineId && charge.chargeCode === target.chargeCode
    return !target.chargeTypeFilter || target.chargeTypeFilter === charge.chargeType
  }).map((charge) => ({ line, charge })))
}

/**
 * Preview messages (§3.4): the draft is priced live, but the dialog shows only
 * what needs attention, never the before → after prices (the Current prices
 * table is above). Overlaps name the other target (D2) and block Save; other
 * preview errors; why no preview can run yet; an uplift above standard; a line
 * target hidden behind a charge adjustment (most specific wins); what the save
 * replaces. Renders nothing when there is nothing to say.
 */
export function PricePreview({ option, options, rows, bundle, lines, previewBundle, errors, invalidText, previewing = false }: {
  option: TargetOption
  options: TargetOption[]
  /** Every stored row of the quote. */
  rows: StoredRow[]
  bundle: DialogLine[]
  /** Every line of the quote: a conflict can sit on another line. */
  lines?: DialogLine[]
  /** The same lines from the preview quote; null before the first preview. */
  previewBundle: DialogLine[] | null
  errors: PreviewError[]
  /** Why no preview can run yet (invalid draft); null when it can. */
  invalidText: string | null
  /** A preview request is running: Save waits for it. */
  previewing?: boolean
}) {
  const t = useViewText()
  /** The other target, by name: on this line its Applies to label, on another line "<line> · <target> (<state>)". */
  const conflictLabel = (id?: string) => {
    const other = rows.find((row) => row.id === id)
    if (!other) return t('cpq.priceDialog.preview.otherTarget', 'another adjustment')
    const otherTarget = targetOf(other)
    const otherOption = options.find((entry) => entry.key === targetKey(otherTarget))
    if (otherOption) return targetOptionLabel(t, otherOption)
    const otherLine = (lines ?? bundle).find((entry) => entry.lineId === other.quoteLineId)
    const chargeName = otherTarget.level === 'charge' ? otherLine?.charges.find((charge) => charge.chargeCode === otherTarget.chargeCode)?.chargeName : undefined
    const state = stateText(t, targetState(rows.filter((row) => isOnTarget(row, otherTarget))))
    const name = `${otherLine?.offeringName ?? t('cpq.priceAdjustments.panel.removedLine', 'Removed line')} · ${targetName(t, { kind: kindOfTarget(otherTarget), chargeName })}`
    return state ? `${name} (${state})` : name
  }
  /** Which charge and which phase a pricing error hit: "Monthly fee, months 2-4: …". */
  const errorText = (error: PreviewError) => {
    const charge = error.chargeCode ? bundle.flatMap((line) => line.charges).find((entry) => entry.chargeCode === error.chargeCode) : undefined
    const where = [
      charge?.chargeName,
      error.fromMonth !== undefined ? inlineMonthRangeText(t, error.fromMonth, error.toMonth ?? null) : null,
    ].filter((part): part is string => !!part)
    const message = adjustmentErrorText(t, error.code)
    return where.length ? t('cpq.priceDialog.preview.errorAt', '{where}: {message}', { where: where.join(', '), message }) : message
  }
  const hidden = option.target.level === 'line'
    ? affected(option, bundle).filter(({ line, charge }) => rows.some((row) => isOnTarget(row, { level: 'charge', quoteLineId: line.lineId, chargeCode: charge.chargeCode })))
    : []
  const replaced = stateText(t, option.state)
  const previewCharge = (line: DialogLine, charge: DialogCharge) =>
    previewBundle?.find((entry) => entry.lineId === line.lineId)?.charges.find((entry) => entry.chargeCode === charge.chargeCode)
  const uplifts = invalidText || !previewBundle ? [] : affected(option, bundle).filter(({ line, charge }) => {
    const after = previewCharge(line, charge)
    return !!after && isAboveStandard(after.standardTotalPrice, after.totalPrice ?? 0)
  })
  const empty = !errors.length && !invalidText && !uplifts.length && !hidden.length && !replaced && !previewing

  return (
    <div aria-live="polite" data-testid="cpq-price-preview">
      {!empty && (
        <div className="space-y-1 rounded border bg-muted/20 p-2 text-xs">
          {errors.map((error, index) => (
            <div key={`${error.adjustmentId}:${index}`} className="text-destructive" data-testid={error.code === 'ADJUSTMENT_OVERLAP' ? 'cpq-price-conflict' : 'cpq-price-preview-error'}>
              {error.code === 'ADJUSTMENT_OVERLAP'
                ? t('cpq.priceDialog.preview.overlap', 'Overlaps another negotiated price: {target}. Remove that one first, or pick it in Applies to.', { target: conflictLabel(error.conflictsWith) })
                : errorText(error)}
            </div>
          ))}
          {previewing && <div className="text-muted-foreground" data-testid="cpq-price-previewing">{t('cpq.priceDialog.preview.checking', 'Checking prices…')}</div>}
          {invalidText && <div className="text-muted-foreground">{invalidText}</div>}
          {uplifts.map(({ line, charge }) => (
            <div key={`${line.lineId}:${charge.chargeCode}`} className="text-status-warning-text" data-testid="cpq-adjustment-above-standard">
              {t('cpq.priceDialog.preview.aboveStandard', '{charge}: above the standard price', { charge: charge.chargeName })}
            </div>
          ))}
          {hidden.map(({ charge }) => (
            <div key={charge.chargeCode} className="text-muted-foreground" data-testid="cpq-price-most-specific">
              {t('cpq.priceDialog.preview.mostSpecific', '{charge} keeps its own price: a charge adjustment beats a line one', { charge: charge.chargeName })}
            </div>
          ))}
          {replaced && <div className="text-muted-foreground" data-testid="cpq-price-replaces">{t('cpq.priceDialog.preview.replaces', 'Replaces {state}', { state: replaced })}</div>}
        </div>
      )}
    </div>
  )
}
