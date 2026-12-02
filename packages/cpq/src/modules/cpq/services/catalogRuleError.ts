/**
 * Catalog rule violations (XD-187 V-REL / V-OFF, XD-223 V-SPEC-5 / V-OFF-8).
 *
 * The routes answer them as
 * `{ error: '<code>: <message>', code, params?, details? }` with `status`
 * (400 for rule violations, 409 for duplicates). The message keeps the `V-*`
 * prefix that every other CPQ catalog route already returns, so the AI tools
 * show the rule code without changes. `params` carries the names and numbers
 * the message mentions (offerings, slot group, slot, specifications, counts),
 * so the backoffice can show the error in the operator's language
 * (`lib/catalogErrorText.ts`); the English `error` stays for API and AI callers.
 *
 * Recognise it with `isCpqCatalogRuleError`, never `instanceof`: Next bundles
 * this package once per server layer, so a route can catch an error built
 * from another copy of this module (same approach as `isQuotingError`).
 */
/**
 * A refusal that names the rows behind it (V-SPEC-5, `SPEC_IN_USE`,
 * `SLOT_HAS_COMPONENTS`) lists at most this many names per kind; the counts
 * next to them stay exact.
 */
export const CATALOG_RULE_NAME_LIMIT = 10

const CATALOG_RULE_ERROR_BRAND = Symbol.for('@dainamite/cpq/CatalogRuleError')

/** Structured values behind a rule message: names, counts, lists of names. */
export type CatalogRuleParamValue = string | number | boolean | string[] | CatalogRuleParams[]
export type CatalogRuleParams = { [key: string]: CatalogRuleParamValue }

export type CatalogRuleErrorDetail = {
  rule: string
  attribute?: string
  message: string
  params?: CatalogRuleParams
}

export class CpqCatalogRuleError extends Error {
  readonly [CATALOG_RULE_ERROR_BRAND] = true

  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
    public readonly details?: CatalogRuleErrorDetail[],
    public readonly params?: CatalogRuleParams,
  ) {
    super(`${code}: ${message}`)
    this.name = 'CpqCatalogRuleError'
  }
}

export function isCpqCatalogRuleError(err: unknown): err is CpqCatalogRuleError {
  return !!err && typeof err === 'object' && (err as Record<symbol, unknown>)[CATALOG_RULE_ERROR_BRAND] === true
}
