/**
 * The header of a catalog detail page (offering, specification): the record's
 * name and lifecycle badge as last loaded or saved, never the edit form.
 *
 * The form holds unsaved edits; when a save is refused (for example V-OFF-8 on
 * activating a bundle offering) the form keeps the rejected values so the
 * operator can fix them, but the header must keep showing what is stored.
 * Build it from the server's record on load and after a successful save only.
 *
 * Client-safe and pure.
 */
export type DetailHeader = {
  name: string
  lifecycleStatus: string | null
}

/** The header values of a record the server returned (load or successful save). */
export function detailHeaderFromRecord(record: unknown): DetailHeader {
  const row = record && typeof record === 'object' ? (record as Record<string, unknown>) : {}
  return {
    name: typeof row.name === 'string' ? row.name : '',
    lifecycleStatus: typeof row.lifecycleStatus === 'string' ? row.lifecycleStatus : null,
  }
}

/**
 * The header to show: the stored values once a record was loaded, else the
 * form's (a page that has not loaded yet, or a new record).
 */
export function detailHeaderToShow(
  saved: DetailHeader | null,
  form: { name: string; lifecycleStatus: string },
): DetailHeader {
  return saved ?? { name: form.name, lifecycleStatus: form.lifecycleStatus }
}
