const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The record id a DELETE targets: `?id=` in the query string, else `id` in the
 * JSON body (the documented form). Returns null when neither is present, the
 * body is not JSON, or the id is not a UUID (every CPQ record id is one), so
 * the route answers 400 instead of a 500 from the database.
 */
export async function readTargetId(req: Request): Promise<string | null> {
  const fromQuery = new URL(req.url).searchParams.get('id')
  const body = fromQuery ? null : ((await req.json().catch(() => null)) as { id?: unknown } | null)
  const id = fromQuery ?? (typeof body?.id === 'string' ? body.id : null)
  return id && UUID_RE.test(id) ? id : null
}
