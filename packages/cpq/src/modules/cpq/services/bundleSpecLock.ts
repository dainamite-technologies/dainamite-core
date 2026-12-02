import type { EntityManager } from '@mikro-orm/postgresql'

/**
 * Per-bundle-specification transaction-scoped advisory lock (XD-223 V-OFF-8).
 *
 * V-OFF-8 is a check-then-write rule over several rows: whether a required
 * slot group of an active bundle offering keeps a component depends on the
 * slots of the bundle specification and on the components of every bundle
 * offering of it. Two writes that each pass the check on their own (two
 * removals of the last two components of a group, a removal next to a slot
 * change, an activation next to a removal) could both commit and leave an
 * active bundle incomplete.
 *
 * Every V-OFF-8 write therefore takes this lock on the bundle specification
 * before it reads anything the check uses, and keeps it until its
 * transaction ends: component delete / switch-off, slot create / update,
 * offering delete, and bundle offering activation (create or update to
 * `active`). The writes on one specification queue up; the second one runs
 * its check on the data the first one committed (Postgres READ COMMITTED
 * reads the latest committed rows in each statement).
 *
 * The key is the specification, not the offering: a slot change affects
 * every bundle offering of the specification, including one that is being
 * created or activated at the same moment, so a per-offering key would miss
 * that pair. Catalog writes are rare, so the coarser lock costs nothing in
 * practice.
 *
 * The lock is blocking and released on commit or rollback. Callers lock
 * several specifications through `lockBundleSpecs`, which sorts the keys so
 * two multi-spec writers cannot deadlock each other.
 */

export type BundleSpecLockScope = { tenantId: string }

export function bundleSpecLockKey(scope: BundleSpecLockScope, specId: string): string {
  return `cpq-bundle-spec:${scope.tenantId}:${specId}`
}

/** Takes the V-OFF-8 lock of each specification. Needs an open transaction on `em`. */
export async function lockBundleSpecs(
  em: EntityManager,
  scope: BundleSpecLockScope,
  specIds: Iterable<string>,
): Promise<void> {
  const keys = [...new Set([...specIds].filter(Boolean))].map((id) => bundleSpecLockKey(scope, id)).sort()
  for (const key of keys) {
    await em.execute('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [key])
  }
}
