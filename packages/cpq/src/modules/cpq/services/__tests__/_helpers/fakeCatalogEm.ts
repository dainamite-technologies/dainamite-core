/**
 * In-memory EntityManager stand-in for the catalog rule tests: rows per entity
 * class, and a matcher for the `where` shapes those rules use (equality,
 * `$in`, `$nin`, `$ne`, `$or`, `deletedAt: null`). Organization and tenant filters are
 * accepted as-is; scoping is asserted separately where it matters.
 */
export type Row = Record<string, unknown>

export function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === '$or') return (cond as Row[]).some((branch) => matchesWhere(row, branch))
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      const op = cond as { $in?: unknown[]; $nin?: unknown[]; $ne?: unknown }
      if (op.$in) return op.$in.includes(row[key])
      if (op.$nin) return !op.$nin.includes(row[key])
      if ('$ne' in op) return row[key] !== op.$ne
    }
    if (key === 'deletedAt') return (row.deletedAt ?? null) === cond
    if (key === 'organizationId' || key === 'tenantId') return true
    return row[key] === cond
  })
}

export function fakeCatalogEm(tables: Map<unknown, Row[]>) {
  const rows = (entity: unknown) => tables.get(entity) ?? []
  const em = {
    find: jest.fn(async (entity: unknown, where: Row) => rows(entity).filter((r) => matchesWhere(r, where))),
    findOne: jest.fn(async (entity: unknown, where: Row) => rows(entity).find((r) => matchesWhere(r, where)) ?? null),
    count: jest.fn(async (entity: unknown, where: Row) => rows(entity).filter((r) => matchesWhere(r, where)).length),
    create: jest.fn((_entity: unknown, data: Row) => ({ id: 'new-id', ...data })),
    assign: jest.fn((entity: Row, data: Row) => Object.assign(entity, data)),
    flush: jest.fn(async () => undefined),
    /**
     * Raw SQL: only the V-OFF-8 advisory locks (`bundleSpecLock.ts`) run
     * through it here; a try-lock always gets its lock (one connection).
     */
    execute: jest.fn(async (sql: string, _params?: unknown[]) =>
      (sql.includes('pg_try_advisory_xact_lock') ? [{ acquired: true }] : []) as unknown[],
    ),
    /** Runs the callback on this same EM, as one connection would. */
    transactional: jest.fn(async <T>(cb: (tx: unknown) => Promise<T>, _options?: unknown): Promise<T> => cb(em)),
  }
  return em
}
