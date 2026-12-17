/** An option of a select / multi-select attribute. */
export type AttributeOption = { value: string; label: string }

/**
 * The option label(s) of a stored attribute value, for read models such as
 * the subscription change log ("ZTE" instead of `zte`). A list joins its
 * labels with ", ". Null when the attribute has no options, the value is
 * empty, or no option names it (the raw value is then what a reader shows).
 * Pure.
 */
export function attributeValueLabel(
  options: ReadonlyArray<AttributeOption> | null | undefined,
  value: unknown,
): string | null {
  if (!Array.isArray(options) || options.length === 0) return null
  if (value === null || value === undefined || value === '') return null
  const labelOf = (raw: unknown): string | null => {
    const label = options.find((option) => option?.value === String(raw))?.label
    return typeof label === 'string' && label.trim().length > 0 ? label : null
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return null
    const labels = value.map((raw) => labelOf(raw))
    if (labels.every((label) => label === null)) return null
    return value.map((raw, index) => labels[index] ?? String(raw)).join(', ')
  }
  return labelOf(value)
}
