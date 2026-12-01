import { NextResponse } from 'next/server'
import { isCpqCatalogRuleError } from '../../services/catalogRuleError'
import { isUniqueViolation } from './bundleErrors'

/**
 * Maps a catalog rule violation (`CpqCatalogRuleError`) to its response:
 * `{ error: '<code>: <message>', code, details? }` with the error's status
 * (400 for `V-*` rules, 409 for duplicates). Returns null for anything else,
 * so the route logs it and answers 500.
 */
export function catalogRuleErrorResponse(err: unknown): NextResponse | null {
  if (!isCpqCatalogRuleError(err)) return null
  return NextResponse.json(
    { error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) },
    { status: err.status },
  )
}

/**
 * `cpq_product_relationships_unique` covers `(source, target, type)` for
 * every row, soft-deleted ones included. The route checks live duplicates
 * first; this answers the rest (a concurrent create, or a removed relationship
 * with the same key) with 409 instead of a 500.
 */
export function relationshipUniqueViolationResponse(err: unknown): NextResponse | null {
  if (!isUniqueViolation(err)) return null
  return NextResponse.json(
    {
      error:
        'RELATIONSHIP_EXISTS: A relationship of this type between these specifications already exists (a removed one with the same source, target and type also blocks it)',
      code: 'RELATIONSHIP_EXISTS',
    },
    { status: 409 },
  )
}
