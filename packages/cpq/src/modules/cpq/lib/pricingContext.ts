/**
 * The configuration a quote line is priced with (spec 2026-12-11 Walix
 * upstream seams, item 1).
 *
 * Price rules, charge applicability conditions and pricing-table dimensions
 * read their attribute from this object. It merges, later sources winning:
 *
 *   1. `quote_type`: the quote's type (`new`, `amend`, `renew` or `cancel`),
 *      set by CPQ from `CpqQuoteConfiguration.quoteType`;
 *   2. the quote context (`CpqQuoteConfiguration.quoteContext`);
 *   3. the offering's design-time values;
 *   4. the line's own configuration.
 *
 * `quote_type` comes first so an existing key of the same name (a quote
 * context value, an attribute code) keeps winning, exactly as before this
 * key existed. Do not use `quote_type` as an attribute code.
 *
 * Pure (no server imports), so the price rule form can name the key too.
 */

/** Pricing-context key that carries the quote's type. */
export const QUOTE_TYPE_CONTEXT_KEY = 'quote_type'

/** Values of `quote_type`: the quote types of `CpqQuoteConfiguration.quoteType`. */
export const QUOTE_TYPE_CONTEXT_VALUES = ['new', 'amend', 'renew', 'cancel'] as const

export type QuoteTypeContextValue = (typeof QUOTE_TYPE_CONTEXT_VALUES)[number]

type ContextValues = Record<string, unknown> | null | undefined

/**
 * The merged pricing configuration of one quote line. A missing quote type
 * is `new` (the column default).
 */
export function buildPricingConfiguration(input: {
  quoteType?: string | null
  quoteContext?: ContextValues
  designTimeValues?: ContextValues
  configuration?: ContextValues
}): Record<string, unknown> {
  return {
    [QUOTE_TYPE_CONTEXT_KEY]: input.quoteType || 'new',
    ...(input.quoteContext ?? {}),
    ...(input.designTimeValues ?? {}),
    ...(input.configuration ?? {}),
  }
}
