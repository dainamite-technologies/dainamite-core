/**
 * Pure value checks behind the catalog rules (XD-187 V-OFF-4, V-REL-3).
 * No database access: the services load the data and call these.
 */
import type { CpqProductAttribute } from '../data/entities'

/** Missing for a required check: undefined, null, '' or an empty list. */
export function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)
}

export function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** V-OFF-4 type check. Returns the error message, or null when the value fits the type. */
export function checkValueType(attr: Pick<CpqProductAttribute, 'name' | 'attributeType'>, value: unknown): string | null {
  switch (attr.attributeType) {
    case 'number':
      return toNumber(value) === null ? `${attr.name} must be a number` : null
    case 'boolean':
      return typeof value === 'boolean' ? null : `${attr.name} must be true or false`
    case 'multi-select':
      return typeof value === 'string' || (Array.isArray(value) && value.every((v) => typeof v === 'string'))
        ? null
        : `${attr.name} must be a list of option values`
    case 'text':
    case 'select':
    case 'enum':
    case 'reference':
      return typeof value === 'string' ? null : `${attr.name} must be a text value`
    default:
      return null
  }
}

/** V-OFF-4 constraint check for number attributes (`min`, `max`, `step`). */
export function checkNumberConstraints(
  attr: Pick<CpqProductAttribute, 'name' | 'attributeType' | 'constraints'>,
  value: unknown,
): string | null {
  if (attr.attributeType !== 'number') return null
  const num = toNumber(value)
  if (num === null) return null
  const constraints = (attr.constraints ?? {}) as Record<string, unknown>
  const min = toNumber(constraints.min)
  const max = toNumber(constraints.max)
  const step = toNumber(constraints.step)
  if (min !== null && num < min) return `${attr.name} must be at least ${min}`
  if (max !== null && num > max) return `${attr.name} must be at most ${max}`
  if (step !== null && step > 0) {
    const steps = (num - (min ?? 0)) / step
    if (Math.abs(steps - Math.round(steps)) > 1e-9) return `${attr.name} must be in increments of ${step}`
  }
  return null
}

/** Every value (one, or each of a list) is one of `options`. */
export function valuesWithin(value: unknown, options: string[]): boolean {
  const values = Array.isArray(value) ? value : [value]
  return values.every((v) => options.includes(String(v)))
}

/**
 * V-REL-3: the relationship types that cannot coexist with `type` for the same
 * pair of specifications, in either direction. `excludes` conflicts with
 * `requires` and with `parent_child` (decided 2026-12-01): a spec cannot need,
 * or contain, a spec it excludes.
 */
export function conflictingRelationshipTypes(type: string): string[] {
  if (type === 'requires' || type === 'parent_child') return ['excludes']
  if (type === 'excludes') return ['requires', 'parent_child']
  return []
}
