import { round2 } from './vat'

/**
 * VAT summary of a billing document grouped by (rate, VAT category)
 * (spec 2026-12-10, UC-B11 rule 26). Pure; shared by the PDF model, the
 * invoice JSON read and the invoice page so they can never disagree.
 *
 * Sums are of the already rounded line amounts, so the summary adds up to
 * the document totals (Spec B, B-D2). Order: rate descending; within one
 * rate the row without a category first (today's row), then categories by
 * code. A document without categorized lines gives exactly the per-rate
 * rows it gave before.
 */

export type VatSummaryLine = {
  taxRate: string | number | null | undefined
  netAmount: string | number | null | undefined
  taxAmount: string | number | null | undefined
  grossAmount: string | number | null | undefined
  taxCategoryCode?: string | null
  taxCategoryLabel?: string | null
}

export type VatSummaryGroup = {
  rate: number
  /** Category code, null for lines taxed at the rate (no category). */
  category: string | null
  /** Label snapshotted on the lines (first line of the group wins), null without a category. */
  categoryLabel: string | null
  net: number
  tax: number
  gross: number
}

/** JSON row (statement `vat_summary`, invoice read): category keys only when set. */
export type VatSummaryRow = {
  rate: string
  net: string
  tax: string
  gross: string
  category?: string
  categoryLabel?: string
}

function num(value: string | number | null | undefined): number {
  const n = typeof value === 'number' ? value : Number.parseFloat(value ?? '')
  return Number.isFinite(n) ? n : 0
}

export function groupVatSummary(lines: ReadonlyArray<VatSummaryLine>): VatSummaryGroup[] {
  const groups = new Map<string, VatSummaryGroup>()
  for (const line of lines) {
    const rate = num(line.taxRate)
    const category = line.taxCategoryCode ? line.taxCategoryCode : null
    const key = `${rate}|${category ?? ''}`
    const group = groups.get(key) ?? {
      rate,
      category,
      categoryLabel: category ? (line.taxCategoryLabel || category) : null,
      net: 0,
      tax: 0,
      gross: 0,
    }
    group.net = round2(group.net + num(line.netAmount))
    group.tax = round2(group.tax + num(line.taxAmount))
    group.gross = round2(group.gross + num(line.grossAmount))
    groups.set(key, group)
  }
  return [...groups.values()].sort(compareGroups)
}

export function compareGroups(
  a: Pick<VatSummaryGroup, 'rate' | 'category'>,
  b: Pick<VatSummaryGroup, 'rate' | 'category'>,
): number {
  if (a.rate !== b.rate) return b.rate - a.rate
  if (a.category === b.category) return 0
  if (a.category === null) return -1
  if (b.category === null) return 1
  return a.category < b.category ? -1 : 1
}

export function toVatSummaryRow(group: VatSummaryGroup): VatSummaryRow {
  return {
    rate: String(group.rate),
    net: group.net.toFixed(4),
    tax: group.tax.toFixed(4),
    gross: group.gross.toFixed(4),
    ...(group.category ? { category: group.category, categoryLabel: group.categoryLabel ?? group.category } : {}),
  }
}

export function buildVatSummaryRows(lines: ReadonlyArray<VatSummaryLine>): VatSummaryRow[] {
  return groupVatSummary(lines).map(toVatSummaryRow)
}
