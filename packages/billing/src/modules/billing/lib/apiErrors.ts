/**
 * Reading billing API errors on the client.
 *
 * `apiCallOrThrow` (`@open-mercato/ui/backend/utils/apiCall`) fails through
 * `raiseCrudError`, which throws an `Error` with the JSON response body spread
 * onto the error itself: `err.code`, `err.error`, `err.status`, plus any extra
 * field the route returned (`err.billedToDate`, `err.overlapStatus`, ...).
 * There is no `err.body`. Older call sites read `err.body.code` and so never
 * saw the code; `body` stays a fallback for errors built by hand (tests, other
 * wrappers) that do nest the payload.
 */

type ErrorLike = Record<string, unknown> & { body?: unknown }

function asRecord(value: unknown): ErrorLike | null {
  return value !== null && (typeof value === 'object' || typeof value === 'function') ? (value as ErrorLike) : null
}

/** A field of the error payload: top level first (`raiseCrudError`), then `body`. */
export function serverErrorField(err: unknown, field: string): unknown {
  const record = asRecord(err)
  if (!record) return undefined
  if (record[field] !== undefined) return record[field]
  const body = asRecord(record.body)
  return body ? body[field] : undefined
}

/** A string field of the error payload, or null. */
export function serverErrorString(err: unknown, field: string): string | null {
  const value = serverErrorField(err, field)
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** The billing error `code` (e.g. `billing.item.phase_edit_billed`), or null. */
export function serverErrorCode(err: unknown): string | null {
  return serverErrorString(err, 'code')
}
