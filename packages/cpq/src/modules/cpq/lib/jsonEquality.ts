/**
 * Structural equality of two JSON values, ignoring object key order.
 * Postgres `jsonb` does not keep key order, so a value read back from the
 * database and the same value sent by the client can list keys differently.
 */
export function isSameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => isSameJsonValue(item, b[i]))
  }
  const aRecord = a as Record<string, unknown>
  const bRecord = b as Record<string, unknown>
  const aKeys = Object.keys(aRecord).filter((k) => aRecord[k] !== undefined)
  const bKeys = Object.keys(bRecord).filter((k) => bRecord[k] !== undefined)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((k) => Object.prototype.hasOwnProperty.call(bRecord, k) && isSameJsonValue(aRecord[k], bRecord[k]))
}
