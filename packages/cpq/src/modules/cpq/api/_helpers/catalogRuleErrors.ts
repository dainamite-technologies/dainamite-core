import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiResponseDoc } from '@open-mercato/shared/lib/openapi'
import { isCpqCatalogRuleError } from '../../services/catalogRuleError'
import { isUniqueViolation } from './bundleErrors'

/**
 * Maps a catalog rule violation (`CpqCatalogRuleError`) to its response:
 * `{ error: '<code>: <message>', code, params?, details? }` with the error's
 * status (400 for `V-*` rules, 409 for duplicates). Returns null for anything
 * else, so the route logs it and answers 500.
 */
export function catalogRuleErrorResponse(err: unknown): NextResponse | null {
  if (!isCpqCatalogRuleError(err)) return null
  return NextResponse.json(
    {
      error: err.message,
      code: err.code,
      ...(err.params ? { params: err.params } : {}),
      ...(err.details ? { details: err.details } : {}),
    },
    { status: err.status },
  )
}

const catalogRuleParamsSchema = z
  .record(z.string(), z.unknown())
  .describe(
    'Names and numbers the message mentions, per code. V-OFF-8: `reason` (activation, component_removal, slot_required, slot_switch_off, offering_removal), `groups`, `offeringName`, `offerings`, `slotName`, `bundles` ([{ name, groups }]); V-SPEC-5: `offeringCount`, `slotCount`, `targetingSlotCount`, `offerings`, `slots`, `bundles` (names, at most 10 each); V-REL-*: `sourceSpec`, `targetSpec`, `relationshipType`, `existingType`, `cardinalityMin`, `cardinalityMax`; V-OFF-2: `specCode`, `specName`, `reason` (inactive, deprecated); V-OFF-7: `offeringType`, `specType`; SPEC_NOT_FOUND: `side` (source, target).',
  )

/**
 * Body of a catalog rule refusal. `error` is English text for API and AI
 * callers; `code` + `params` (and `details[].params`) let a client show it in
 * its own language. Additive: older clients read `error` only.
 */
export const catalogRuleErrorResponseSchema = z
  .object({
    error: z.string().describe("'<code>: <English message>'"),
    code: z
      .string()
      .describe('V-REL-1..5, V-OFF-2..8, V-SPEC-5, RELATIONSHIP_EXISTS or SPEC_NOT_FOUND'),
    params: catalogRuleParamsSchema.optional(),
    details: z
      .array(
        z.object({
          rule: z.string(),
          attribute: z.string().optional(),
          message: z.string(),
          params: catalogRuleParamsSchema.optional(),
        }),
      )
      .optional()
      .describe('V-OFF-3..5: one entry per design-time attribute; V-OFF-8: one entry per affected bundle offering'),
  })
  .passthrough()

/** OpenAPI error doc for a route that answers catalog rule refusals. */
export function catalogRuleErrorDoc(status: number, description: string): OpenApiResponseDoc {
  return { status, description, schema: catalogRuleErrorResponseSchema }
}

/**
 * `cpq_product_relationships_unique` is a partial unique index over live rows
 * `(source, target, type)`, so a removed relationship can be created again.
 * The route checks live duplicates first; this answers the rest (a concurrent
 * create of the same relationship) with 409 instead of a 500.
 */
export function relationshipUniqueViolationResponse(err: unknown): NextResponse | null {
  if (!isUniqueViolation(err)) return null
  return NextResponse.json(
    {
      error:
        'RELATIONSHIP_EXISTS: A relationship of this type between these specifications already exists',
      code: 'RELATIONSHIP_EXISTS',
    },
    { status: 409 },
  )
}
