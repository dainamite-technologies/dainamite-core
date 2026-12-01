/**
 * Money for display on billing screens and in AI tool output: the amount in
 * the account currency, formatted for a locale ("79.900,00 COP" in `es`,
 * "COP 79,900.00" in `en`). `locale` omitted = the runtime default, which is
 * what the billing tables used before the locale was passed through.
 * Documents (PDF, email) use `formatDocumentMoney` in the invoice language.
 */
export function formatBillingMoney(
  value: string | number | null | undefined,
  currency: string | null | undefined,
  locale?: string | null,
  /** Exact decimals (e.g. 4 for a per-unit usage price preview); omitted = the currency's own. */
  fractionDigits?: number,
): string {
  if (value === null || value === undefined) return '-'
  const n = typeof value === 'number' ? value : Number.parseFloat(value)
  if (!Number.isFinite(n)) return String(value)
  if (!currency) {
    try {
      return new Intl.NumberFormat(locale ?? undefined, fractionDigits === undefined ? { maximumFractionDigits: 6 } : { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits }).format(n)
    } catch {
      return String(n)
    }
  }
  try {
    const digits = fractionDigits === undefined ? {} : { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits }
    return new Intl.NumberFormat(locale ?? undefined, { style: 'currency', currency, ...digits }).format(n)
  } catch {
    return `${value} ${currency}`
  }
}
