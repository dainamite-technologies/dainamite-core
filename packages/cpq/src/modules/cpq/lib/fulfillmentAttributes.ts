/**
 * Device details captured at installation (spec 2026-12-10 CPQ dated
 * fulfillment operations, UC-C2): the third attribute resolution time, the
 * refusal codes and the value normalization of the unique / searchable index.
 *
 * Pure (no server imports): the server, the order activation dialog and the
 * asset page share it.
 */

/** Resolution time of an attribute captured on the asset at installation, never asked at sale. */
export const FULFILLMENT_TIME = 'fulfillment_time'

/** Attribute types that can be unique or searchable (one scalar value each). */
export const INDEXABLE_ATTRIBUTE_TYPES: readonly string[] = ['text', 'number', 'select', 'enum', 'reference']

/** 422: a unique value is already held by another live asset of the organization. */
export const ATTRIBUTE_VALUE_TAKEN = 'cpq.asset.attribute_value_taken'
/** 422: a required fulfillment-time attribute has no value (at activation, or cleared later). */
export const FULFILLMENT_VALUE_REQUIRED = 'cpq.asset.fulfillment_value_required'
/**
 * 422: a captured value cannot be used; `params.reason` is `not_fulfillment_attribute`
 * (the key is not a fulfillment-time attribute of the asset's specification),
 * `not_asset_line` (the activation body names an order line that does not
 * become an asset) or `check` (type, number constraint or option, with the
 * V-OFF-4 `check` params).
 */
export const FULFILLMENT_VALUE_INVALID = 'cpq.asset.fulfillment_value_invalid'
/** 400: a fulfillment-time attribute on a specification that creates no assets (rule 6). */
export const FULFILLMENT_TIME_NOT_ASSETIZABLE = 'cpq.attribute.fulfillment_time_not_assetizable'
/** 400: `isUnique` / `isSearchable` on an attribute that cannot carry them; `params.reason` `not_fulfillment_time` or `attribute_type`. */
export const ATTRIBUTE_FLAGS_NOT_SUPPORTED = 'cpq.attribute.flags_not_supported'

/** Missing: undefined, null, a blank string or an empty list. */
export function isBlankValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  return Array.isArray(value) && value.length === 0
}

/**
 * The text a value is indexed and searched by: trimmed and lower-cased, so
 * `ztEG1234` and `ZTEG1234` are the same serial; a number attribute uses its
 * decimal text (`10.0` is `10`). Null for a value that is not indexable.
 */
export function normalizeAttributeValue(attributeType: string | null | undefined, value: unknown): string | null {
  if (isBlankValue(value)) return null
  if (attributeType === 'number') {
    const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : Number.NaN
    return Number.isFinite(num) ? String(num) : null
  }
  if (typeof value === 'string') return value.trim().toLowerCase()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/** A fulfillment-time attribute as the backoffice reads it from the specification. */
export type FulfillmentAttributeView = {
  code: string
  name: string
  attributeType?: string | null
  resolutionTime?: string | null
  options?: ReadonlyArray<{ value: string; label: string }> | null
  helpText?: string | null
  sortOrder?: number | null
  isRequired?: boolean | null
  isUnique?: boolean | null
  isSearchable?: boolean | null
  isActive?: boolean | null
}

/** Active fulfillment-time attributes in display order (what the activation and asset editors show). */
export function activeFulfillmentAttributes<T extends FulfillmentAttributeView>(attributes: ReadonlyArray<T>): T[] {
  return attributes
    .filter((attribute) => attribute.resolutionTime === FULFILLMENT_TIME && attribute.isActive !== false)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
}

/** Names of the required attributes that have no value yet (the editors keep Save disabled until none is left). */
export function missingRequiredFulfillment(
  attributes: ReadonlyArray<FulfillmentAttributeView>,
  values: Record<string, unknown>,
): string[] {
  return attributes.filter((attribute) => attribute.isRequired === true && isBlankValue(values[attribute.code])).map((attribute) => attribute.name)
}

/** The values that differ from `initial` (a cleared value is sent as null), for the asset update patch. */
export function changedFulfillmentValues(
  attributes: ReadonlyArray<FulfillmentAttributeView>,
  initial: Record<string, unknown>,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const attribute of attributes) {
    const before = isBlankValue(initial[attribute.code]) ? null : initial[attribute.code]
    const after = isBlankValue(values[attribute.code]) ? null : values[attribute.code]
    if (JSON.stringify(before) !== JSON.stringify(after)) patch[attribute.code] = after
  }
  return patch
}

/** The values to send at activation: blank ones left out. */
export function filledFulfillmentValues(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => !isBlankValue(value)))
}
