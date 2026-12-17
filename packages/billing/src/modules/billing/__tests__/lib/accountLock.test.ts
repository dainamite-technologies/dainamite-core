/**
 * Per-account advisory locks: the multi-account variant used by the bulk post
 * of a run's drafts (perf spec 2026-12-08, Phase 11).
 */
import { accountLockKey, lockAccounts } from '../../lib/accountLock'

const TENANT = 'tenant-1'

describe('lockAccounts', () => {
  it('locks every distinct account once, in sorted key order, with one statement', async () => {
    const execute = jest.fn(async () => [])
    await lockAccounts({ execute } as never, TENANT, ['acc-c', 'acc-a', 'acc-c', 'acc-b', 'acc-a'])

    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, params] = execute.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toBe('SELECT pg_advisory_xact_lock(hashtextextended(k, 0)) FROM unnest(?::text[]) AS k')
    const keys = ['acc-a', 'acc-b', 'acc-c'].map((billAccountId) => accountLockKey({ tenantId: TENANT, billAccountId }))
    // A Postgres array literal: one param, keys joined by commas, no quoting.
    expect(params).toEqual([`{${keys.join(',')}}`])
  })

  it('uses the same key as withAccountLock, so single and bulk posts serialize on one lock', async () => {
    const execute = jest.fn(async () => [])
    await lockAccounts({ execute } as never, TENANT, ['acc-1'])
    expect((execute.mock.calls[0] as unknown as [string, unknown[]])[1]).toEqual([`{billing-ar:${TENANT}:acc-1}`])
  })

  it('sorts by the full key, not by input order (two bulk callers lock in the same order)', async () => {
    const a = jest.fn(async () => [])
    const b = jest.fn(async () => [])
    await lockAccounts({ execute: a } as never, TENANT, ['acc-2', 'acc-10', 'acc-1'])
    await lockAccounts({ execute: b } as never, TENANT, ['acc-1', 'acc-2', 'acc-10'])
    expect(a.mock.calls[0]).toEqual(b.mock.calls[0])
  })

  it('runs no statement for an empty list', async () => {
    const execute = jest.fn(async () => [])
    await lockAccounts({ execute } as never, TENANT, [])
    expect(execute).not.toHaveBeenCalled()
  })
})
