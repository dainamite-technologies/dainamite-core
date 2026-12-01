/**
 * Catalog rule violations (XD-187 V-REL / V-OFF, XD-223 V-SPEC-5 / V-OFF-8).
 *
 * The routes answer them as `{ error: '<code>: <message>', code, details? }`
 * with `status` (400 for rule violations, 409 for duplicates). The message
 * keeps the `V-*` prefix that every other CPQ catalog route already returns,
 * so the backoffice and the AI tools show the rule code without changes.
 *
 * Recognise it with `isCpqCatalogRuleError`, never `instanceof`: Next bundles
 * this package once per server layer, so a route can catch an error built
 * from another copy of this module (same approach as `isQuotingError`).
 */
const CATALOG_RULE_ERROR_BRAND = Symbol.for('@dainamite/cpq/CatalogRuleError')

export type CatalogRuleErrorDetail = {
  rule: string
  attribute?: string
  message: string
}

export class CpqCatalogRuleError extends Error {
  readonly [CATALOG_RULE_ERROR_BRAND] = true

  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
    public readonly details?: CatalogRuleErrorDetail[],
  ) {
    super(`${code}: ${message}`)
    this.name = 'CpqCatalogRuleError'
  }
}

export function isCpqCatalogRuleError(err: unknown): err is CpqCatalogRuleError {
  return !!err && typeof err === 'object' && (err as Record<symbol, unknown>)[CATALOG_RULE_ERROR_BRAND] === true
}
