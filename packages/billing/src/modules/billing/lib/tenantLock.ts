import type { EntityManager } from '@mikro-orm/postgresql'

/**
 * Per-tenant Postgres transaction-scoped advisory lock primitive.
 *
 * The Bill Run engine (Phase 2) uses this to guarantee at most one
 * concurrently-running run per tenant — the spec requires this so two
 * cron triggers or a "schedule" + "manual" overlap cannot produce
 * duplicate drafts.
 *
 * Why advisory locks (not row locks):
 *   - `pg_try_advisory_xact_lock` is non-blocking — we get a clean "busy"
 *     signal instead of waiting on a row.
 *   - It's released automatically when the transaction ends (commit,
 *     rollback, or process death) — so there is no lock-leak path even
 *     on `kill -9`. The `BillingRun` row's `status='running'` may be left
 *     hanging, but the lock itself vanishes; the reaper worker
 *     (workers/reap-stale-bill-runs.ts) handles the orphaned row.
 *   - It works without a sentinel table — we hash a string key into the
 *     bigint key space the advisory-lock API requires.
 *
 * Usage:
 *
 * ```ts
 * import { withTenantLock, TenantLockBusyError } from '../lib/tenantLock'
 *
 * try {
 *   await withTenantLock(em, { tenantId, lockName: 'billing-run' }, async (tem) => {
 *     // tem is the transactional EntityManager; lock is held here.
 *     // Returns to caller after function resolves and tx commits.
 *   })
 * } catch (err) {
 *   if (err instanceof TenantLockBusyError) {
 *     // HTTP 409 — another run is in progress.
 *   }
 *   throw err
 * }
 * ```
 *
 * The advisory lock is released only when the transaction ends; long-running
 * work blocks other triggers for the whole tenant. The Bill Run holds this
 * transaction open (idle, pinged per chunk) and does its work on a separate
 * EntityManager that commits in chunks, so the lock transaction itself
 * writes nothing.
 */

export class TenantLockBusyError extends Error {
  readonly tenantId: string
  readonly lockName: string

  constructor(tenantId: string, lockName: string) {
    super(`Tenant ${tenantId} already holds the billing lock "${lockName}"`)
    this.name = 'TenantLockBusyError'
    this.tenantId = tenantId
    this.lockName = lockName
  }
}

const LOCK_KEY_PREFIX = 'dainamite-billing'

/** Lock name shared by every Bill Run (manual, retry, scheduled) and the reaper. */
export const BILL_RUN_LOCK_NAME = 'billing-run'

/**
 * Build the deterministic string key fed into `hashtext()`. Exposed for
 * tests so they can assert lock-key independence across tenants /
 * lockNames without scraping SQL strings.
 */
export function buildLockKey(tenantId: string, lockName: string): string {
  return `${LOCK_KEY_PREFIX}:${tenantId}:${lockName}`
}

type AdvisoryLockRow = { acquired: boolean }

export async function withTenantLock<T>(
  em: EntityManager,
  params: { tenantId: string; lockName: string },
  fn: (tem: EntityManager) => Promise<T>,
): Promise<T> {
  return em.transactional(async (tem) => {
    const key = buildLockKey(params.tenantId, params.lockName)
    const rows = (await tem.execute(
      'SELECT pg_try_advisory_xact_lock(hashtext(?)::bigint) AS acquired',
      [key],
    )) as unknown as AdvisoryLockRow[] | AdvisoryLockRow | undefined
    const first: AdvisoryLockRow | undefined = Array.isArray(rows) ? rows[0] : rows
    if (!first?.acquired) {
      throw new TenantLockBusyError(params.tenantId, params.lockName)
    }
    return fn(tem)
  })
}

export type TenantLockAttempt<T> = { acquired: true; result: T } | { acquired: false }

/**
 * Like `withTenantLock`, but a held lock is an answer, not an error: it
 * returns `{ acquired: false }` when another transaction (a running Bill Run)
 * holds the tenant lock, and `{ acquired: true, result }` after `fn` ran under
 * the lock. The stale-run reaper uses it so the "is a run still alive?"
 * check and the reap happen atomically: while the reaper holds the lock no
 * new run can start, and a run that holds it is never reaped.
 */
export async function tryWithTenantLock<T>(
  em: EntityManager,
  params: { tenantId: string; lockName: string },
  fn: (tem: EntityManager) => Promise<T>,
): Promise<TenantLockAttempt<T>> {
  try {
    const result = await withTenantLock(em, params, fn)
    return { acquired: true, result }
  } catch (err) {
    if (err instanceof TenantLockBusyError) return { acquired: false }
    throw err
  }
}
