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
 * Every write that can break V-OFF-8 or that V-OFF-8 relies on therefore
 * takes this lock on the bundle specification before it reads anything the
 * check uses, and keeps it until its transaction ends: component add /
 * delete / switch-off, slot create / update / delete, offering delete, and
 * bundle offering activation (create or update to `active`). The writes on
 * one specification queue up; the second one runs its check on the data the
 * first one committed (Postgres READ COMMITTED reads the latest committed
 * rows in each statement).
 *
 * The key is the specification, not the offering: a slot change affects
 * every bundle offering of the specification, including one that is being
 * created or activated at the same moment, so a per-offering key would miss
 * that pair. Catalog writes are rare, so the coarser lock costs nothing in
 * practice.
 *
 * Deadlock freedom: a transaction only ever waits for a key that sorts after
 * every key it already holds. `lockBundleSpecs` takes a known set in sorted
 * order. A writer that learns about another specification after it locked
 * (the offering moved to another specification meanwhile, a new parent
 * bundle) uses `extendBundleSpecLocks`: a key that sorts after the held ones
 * is waited for, one that sorts before them is only tried
 * (`pg_try_advisory_xact_lock`); when that one is busy the caller throws
 * `BundleSpecLockRestart`, the transaction rolls back (releasing its locks)
 * and runs again from the start, now knowing the full set.
 */

export type BundleSpecLockScope = { tenantId: string }

const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))'
const TRY_LOCK_SQL = 'SELECT pg_try_advisory_xact_lock(hashtextextended(?, 0)) AS acquired'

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
    await em.execute(LOCK_SQL, [key])
  }
}

type TryLockRow = { acquired?: boolean }

async function tryLock(em: EntityManager, key: string): Promise<boolean> {
  const rows = (await em.execute(TRY_LOCK_SQL, [key])) as unknown as TryLockRow[] | TryLockRow | undefined
  const first = Array.isArray(rows) ? rows[0] : rows
  return first?.acquired === true
}

/**
 * Adds specifications to the set a transaction already holds (`held`, spec
 * ids, updated in place) without ever waiting out of order: keys that sort
 * after every held key are waited for in sorted order, keys that sort before
 * one are only tried. Returns false when such a key is busy: the caller must
 * restart its transaction (`BundleSpecLockRestart`). With nothing held it is
 * `lockBundleSpecs`.
 */
export async function extendBundleSpecLocks(
  em: EntityManager,
  scope: BundleSpecLockScope,
  held: Set<string>,
  specIds: Iterable<string>,
): Promise<boolean> {
  let highest = [...held].map((id) => bundleSpecLockKey(scope, id)).sort().pop() ?? ''
  const extra = [...new Set([...specIds].filter((id) => id && !held.has(id)))]
    .map((id) => ({ id, key: bundleSpecLockKey(scope, id) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  for (const { id, key } of extra) {
    if (key > highest) {
      await em.execute(LOCK_SQL, [key])
      highest = key
    } else if (!(await tryLock(em, key))) {
      return false
    }
    held.add(id)
  }
  return true
}

const RESTART_BRAND = Symbol.for('@dainamite/cpq/BundleSpecLockRestart')

/**
 * Thrown inside a V-OFF-8 transaction when a needed lock sorts before a held
 * one and is busy. The bundle service rolls the transaction back and runs it
 * again; it never reaches a route.
 */
export class BundleSpecLockRestart extends Error {
  readonly [RESTART_BRAND] = true

  constructor() {
    super('Bundle specification lock order: restart the transaction')
    this.name = 'BundleSpecLockRestart'
  }
}

export function isBundleSpecLockRestart(err: unknown): err is BundleSpecLockRestart {
  return !!err && typeof err === 'object' && (err as Record<symbol, unknown>)[RESTART_BRAND] === true
}
