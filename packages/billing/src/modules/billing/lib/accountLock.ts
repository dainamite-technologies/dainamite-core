import type { EntityManager } from '@mikro-orm/postgresql'

/**
 * Per-billing-account transaction-scoped advisory lock (Spec C, P-D3).
 *
 * Every change to an account's receivables — CSV import allocations, manual
 * allocate / un-allocate, credit auto-apply on post, gateway captures and
 * (Spec D) credit memo posts — runs inside this lock, so two of them can
 * never spend the same credit or over-allocate the same invoice.
 *
 * Unlike `tenantLock` (a non-blocking try-lock for bill runs), this one
 * BLOCKS: operations on one account simply queue up. The lock is released
 * when the transaction ends (commit, rollback or process death). Keep the
 * callback short — it holds a database transaction.
 */

export type AccountLockScope = { tenantId: string; billAccountId: string }

export function accountLockKey(scope: AccountLockScope): string {
  return `billing-ar:${scope.tenantId}:${scope.billAccountId}`
}

export async function withAccountLock<T>(
  em: EntityManager,
  scope: AccountLockScope,
  fn: (tem: EntityManager) => Promise<T>,
): Promise<T> {
  return em.transactional(async (tem) => {
    await lockAccountInTransaction(tem as EntityManager, scope)
    return fn(tem as EntityManager)
  })
}

/**
 * Takes the account lock inside a transaction the caller already runs (a
 * Bill Run chunk, spec 2026-12-10 A10): it is held until that transaction
 * ends. The same session may take it again (advisory locks are re-entrant),
 * so a nested `withAccountLock` on the same account does not wait.
 */
export async function lockAccountInTransaction(tem: EntityManager, scope: AccountLockScope): Promise<void> {
  await tem.execute('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [accountLockKey(scope)])
}

/**
 * Takes the per-account lock of several accounts at once, inside the
 * caller's transaction (bulk post of a run's drafts, perf spec 2026-12-08
 * Phase 11). Keys are locked in sorted order with one statement, so two bulk
 * callers can never deadlock on each other; a single-account caller holds at
 * most one key, so it cannot form a cycle either.
 */
export async function lockAccounts(tem: EntityManager, tenantId: string, billAccountIds: string[]): Promise<void> {
  const keys = Array.from(new Set(billAccountIds))
    .map((billAccountId) => accountLockKey({ tenantId, billAccountId }))
    .sort()
  if (keys.length === 0) return
  // Keys are `billing-ar:<uuid>:<uuid>`: no quotes, commas or braces, so the
  // array literal needs no escaping. unnest yields the keys in array order.
  await tem.execute('SELECT pg_advisory_xact_lock(hashtextextended(k, 0)) FROM unnest(?::text[]) AS k', [
    `{${keys.join(',')}}`,
  ])
}
