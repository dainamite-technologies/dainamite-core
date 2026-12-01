/**
 * The record id a DELETE targets: `?id=` in the query string, else `id` in the
 * JSON body (the documented form). Returns null when neither is present or the
 * body is not JSON, so the route answers 400 instead of throwing a 500.
 */
export async function readTargetId(req: Request): Promise<string | null> {
  const fromQuery = new URL(req.url).searchParams.get('id')
  if (fromQuery) return fromQuery
  const body = (await req.json().catch(() => null)) as { id?: unknown } | null
  return typeof body?.id === 'string' && body.id !== '' ? body.id : null
}
