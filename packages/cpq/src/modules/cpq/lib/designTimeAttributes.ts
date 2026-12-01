/**
 * Pure helpers for the design-time value editors (offering detail page and
 * the offering form on the specification page). They mirror what the server
 * checks for V-OFF-3..5 (`cpqProductService.validateDesignTimeValues`):
 * only active design-time attributes count, options come from the attribute
 * or from its `dynamicOptionsSource`, and a multi-select value is a list.
 */

export type DesignTimeAttributeOption = { value: string; label: string }

export type DesignTimeAttribute = {
  code: string
  name: string
  attributeType: string
  resolutionTime: string
  options: DesignTimeAttributeOption[] | null
  constraints: Record<string, unknown> | null
  helpText: string | null
  sortOrder?: number
  isRequired: boolean
  isActive?: boolean
  defaultValue?: unknown
}

type DynamicOptionsSource = {
  type?: string
  tableCode?: string
  dimensionKey?: string
  filterByDimension?: Record<string, string>
}

/** Active design-time attributes in display order; the editors show only these. */
export function activeDesignTimeAttributes<T extends DesignTimeAttribute>(attributes: T[]): T[] {
  return attributes
    .filter((a) => a.resolutionTime === 'design_time' && a.isActive !== false)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
}

/** True for select-like attributes whose options are picked from a list. */
export function isChoiceAttribute(attr: Pick<DesignTimeAttribute, 'attributeType'>): boolean {
  return attr.attributeType === 'select' || attr.attributeType === 'enum' || attr.attributeType === 'multi-select'
}

/**
 * The pricing-table source an attribute's options are resolved from, or null
 * when it has static options (static options win, as on the server).
 */
export function dynamicOptionsSource(
  attr: Pick<DesignTimeAttribute, 'options' | 'constraints'>,
): DynamicOptionsSource | null {
  if (attr.options && attr.options.length > 0) return null
  const source = attr.constraints?.dynamicOptionsSource as DynamicOptionsSource | undefined
  if (!source || source.type !== 'pricing_table' || !source.tableCode || !source.dimensionKey) return null
  return source
}

/**
 * The values a dynamic option list depends on (its `$code` dimension
 * filters), as a stable key: reload the options only when this changes.
 */
export function dynamicOptionsKey(
  attr: Pick<DesignTimeAttribute, 'code' | 'options' | 'constraints'>,
  values: Record<string, unknown>,
): string | null {
  const source = dynamicOptionsSource(attr)
  if (!source) return null
  const parents = Object.values(source.filterByDimension ?? {})
    .filter((ref) => ref.startsWith('$'))
    .map((ref) => ref.slice(1))
    .sort()
  return JSON.stringify([attr.code, parents.map((code) => [code, values[code] ?? null])])
}

/** A multi-select value as a list (a stored single string becomes one item). */
export function toValueList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && v !== '')
  if (typeof value === 'string' && value !== '') return [value]
  return []
}

/**
 * The boolean a design-time value stands for. A missing value means the
 * attribute's boolean default, else false: the same rule the server applies
 * (`withBooleanDefaults` in cpqProductService), so the UI shows what is validated.
 */
export function effectiveBoolean(attr: Pick<DesignTimeAttribute, 'defaultValue'>, value: unknown): boolean {
  if (value === undefined || value === null) return typeof attr.defaultValue === 'boolean' ? attr.defaultValue : false
  return value === true
}

/** The label of an option value, falling back to the value itself. */
export function optionLabel(options: DesignTimeAttributeOption[], value: string): string {
  return options.find((o) => o.value === value)?.label ?? value
}

/**
 * Read-only text of a design-time value: option labels (never raw codes when a
 * label exists), Yes / No for booleans, empty string for no value.
 */
export function formatDesignTimeValue(
  attr: Pick<DesignTimeAttribute, 'attributeType' | 'defaultValue'>,
  value: unknown,
  options: DesignTimeAttributeOption[],
  labels: { yes: string; no: string },
): string {
  if (attr.attributeType === 'boolean') return effectiveBoolean(attr, value) ? labels.yes : labels.no
  if (attr.attributeType === 'multi-select') {
    return toValueList(value).map((v) => optionLabel(options, v)).join(', ')
  }
  if (value === undefined || value === null || value === '') return ''
  return isChoiceAttribute(attr) ? optionLabel(options, String(value)) : String(value)
}
