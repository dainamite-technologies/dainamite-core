/**
 * Readable labels for `reference` attribute values in a line's configuration.
 *
 * A `reference` attribute stores the id of a record another module owns (for
 * example a service address). CPQ cannot read that module, so a writer that
 * knows the record may store its label next to the value, at write time:
 *
 * ```json
 * { "service_address": "7ff1bc76-...", "_referenceLabels": { "service_address": "Calle 10 # 5-20, Bogota" } }
 * ```
 *
 * The key starts with `_`, so it is internal: never shown as its own
 * configuration entry, and copied with the configuration from quote line to
 * order line, subscription item and asset. Detail pages show the label in
 * place of the id. The label is a snapshot: it does not follow later edits of
 * the referenced record. Public contract (see the package README).
 */
export const REFERENCE_LABELS_KEY = '_referenceLabels'

/** The stored label of a configuration value, or null when none was stored. */
export function referenceLabelOf(configuration: Record<string, unknown> | null | undefined, key: string): string | null {
  const labels = configuration?.[REFERENCE_LABELS_KEY]
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return null
  const label = (labels as Record<string, unknown>)[key]
  return typeof label === 'string' && label.trim().length > 0 ? label.trim() : null
}
