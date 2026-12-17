import { DEFAULT_INVOICE_LANGUAGE, INVOICE_LANGUAGE_CODES, resolveInvoiceLanguage } from './invoiceLanguages'

/**
 * VAT categories (spec 2026-12-10 prepaid funding lifecycle, UC-B11, BD10).
 *
 * A category is a classification next to the VAT rate (`exempt`, `excluded`,
 * `zero_rated`, `reverse_charge`, ...). It never changes an amount. The
 * organization keeps the list in `billing_settings.tax_categories` as
 * `[{ code, labels: { <invoice language>: text } }]`; items point at a code
 * (`billing_items.tax_category`, null = taxed at the rate as before) and
 * invoice lines snapshot the code and the label in the account's invoice
 * language, so a later settings edit never changes an issued document.
 *
 * Pure: shared by the validators, the commands, the line writers and the
 * client forms.
 */

/** Lowercase code, a letter first, at most 32 characters. */
export const TAX_CATEGORY_CODE_PATTERN = /^[a-z][a-z0-9_]{0,31}$/

/** Upper bound of the settings list. */
export const MAX_TAX_CATEGORIES = 20

/** Longest label per language. */
export const TAX_CATEGORY_LABEL_MAX = 100

export type TaxCategoryLabels = Partial<Record<(typeof INVOICE_LANGUAGE_CODES)[number], string>>

export type TaxCategory = { code: string; labels: TaxCategoryLabels }

/** Error codes (i18n keys) of the settings list and the item reference. */
export const TAX_CATEGORY_CODE_INVALID = 'billing.settings.error.tax_category_code_invalid'
export const TAX_CATEGORY_DUPLICATE = 'billing.settings.error.tax_category_duplicate'
export const TAX_CATEGORY_IN_USE = 'billing.settings.error.tax_category_in_use'
export const TAX_CATEGORY_UNKNOWN = 'billing.item.tax_category_unknown'

export function isTaxCategoryCode(value: unknown): value is string {
  return typeof value === 'string' && TAX_CATEGORY_CODE_PATTERN.test(value)
}

/**
 * Defensive read of the stored jsonb: keeps well-formed entries only (first
 * occurrence of a code wins), trims labels and drops empty ones and unknown
 * languages. Never throws, so a hand-edited row cannot break billing.
 */
export function normalizeTaxCategories(raw: unknown): TaxCategory[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: TaxCategory[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const code = (entry as { code?: unknown }).code
    if (!isTaxCategoryCode(code) || seen.has(code)) continue
    seen.add(code)
    out.push({ code, labels: normalizeLabels((entry as { labels?: unknown }).labels) })
  }
  return out
}

function normalizeLabels(raw: unknown): TaxCategoryLabels {
  const labels: TaxCategoryLabels = {}
  if (!raw || typeof raw !== 'object') return labels
  for (const language of INVOICE_LANGUAGE_CODES) {
    const value = (raw as Record<string, unknown>)[language]
    if (typeof value !== 'string') continue
    const text = value.trim().slice(0, TAX_CATEGORY_LABEL_MAX)
    if (text) labels[language] = text
  }
  return labels
}

/**
 * Label of a category in a language: that language, then English, then the
 * code itself (also for a code no longer in the list).
 */
export function taxCategoryLabel(
  categories: ReadonlyArray<TaxCategory>,
  code: string,
  language: string | null | undefined,
): string {
  const category = categories.find((entry) => entry.code === code)
  if (!category) return code
  const lang = resolveInvoiceLanguage(language)
  return category.labels[lang] ?? category.labels[DEFAULT_INVOICE_LANGUAGE] ?? code
}

/** The `(code, label)` pair a line snapshots, or nulls for an item without a category. */
export type TaxCategorySnapshot = { taxCategoryCode: string | null; taxCategoryLabel: string | null }

export const NO_TAX_CATEGORY: TaxCategorySnapshot = { taxCategoryCode: null, taxCategoryLabel: null }

export function taxCategorySnapshot(
  categories: ReadonlyArray<TaxCategory>,
  code: string | null | undefined,
  language: string | null | undefined,
): TaxCategorySnapshot {
  if (!code) return NO_TAX_CATEGORY
  return { taxCategoryCode: code, taxCategoryLabel: taxCategoryLabel(categories, code, language) }
}
