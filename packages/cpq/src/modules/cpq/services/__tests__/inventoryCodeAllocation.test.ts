import { DefaultCpqInventoryService, inventoryCodeLockKey } from '../cpqInventoryService'
import { createMockEm, TEST_SCOPE as SCOPE, type MockEm } from './_helpers/mockEm'

jest.mock('../../events', () => ({ emitCpqEvent: jest.fn().mockResolvedValue(undefined) }))

/**
 * Regression: parallel order activations of one organization picked the same
 * `SUB-` code ("count + 1" read by both before either committed) and the
 * second insert failed on `cpq_inventory_subscriptions_code_unique` with a
 * 500 (seen as TC-CPQ-020 flaking under 4 Playwright workers). The code
 * allocation now takes a transaction-scoped advisory lock first.
 *
 * The fake below models what Postgres does: `pg_advisory_xact_lock` has one
 * holder per key until that transaction ends (re-taking it in the holder's
 * own transaction does not wait), and `count` sees committed rows only.
 */
class FakeAdvisoryLocks {
  private held = new Map<string, { owner: object; waiters: Array<() => void> }>()

  async acquire(owner: object, key: string): Promise<void> {
    for (;;) {
      const holder = this.held.get(key)
      if (!holder) {
        this.held.set(key, { owner, waiters: [] })
        return
      }
      if (holder.owner === owner) return
      await new Promise<void>((resolve) => holder.waiters.push(resolve))
    }
  }

  releaseAll(owner: object): void {
    for (const [key, holder] of [...this.held]) {
      if (holder.owner !== owner) continue
      this.held.delete(key)
      for (const wake of holder.waiters) wake()
    }
  }
}

type Database = { subscriptions: number; assets: number }

function openTransaction(db: Database, locks: FakeAdvisoryLocks) {
  const em: MockEm = createMockEm()
  const pending = { subscriptions: 0, assets: 0 }
  em.execute.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes('pg_advisory_xact_lock')) await locks.acquire(em, String(params?.[0]))
    return []
  })
  em.count.mockImplementation(async (entity: unknown) =>
    (entity as { name?: string }).name === 'CpqInventoryAsset' ? db.assets : db.subscriptions,
  )
  const service = new DefaultCpqInventoryService(em as unknown as never)
  return {
    em,
    service,
    pending,
    commit() {
      db.subscriptions += pending.subscriptions
      db.assets += pending.assets
      locks.releaseAll(em)
    },
  }
}

const year = new Date().getFullYear()
const seq = (n: number) => String(n).padStart(5, '0')

describe('inventory code allocation (parallel activations)', () => {
  it('two transactions creating a subscription at the same time get different codes', async () => {
    const db: Database = { subscriptions: 7, assets: 0 }
    const locks = new FakeAdvisoryLocks()
    const run = async () => {
      const tx = openTransaction(db, locks)
      const sub = await tx.service.createSubscription(
        { customerId: 'cust', name: 'Parallel', currencyCode: 'USD', items: [{ name: 'item' }] },
        SCOPE,
      )
      // The rest of the activation runs before the commit.
      await new Promise((resolve) => setImmediate(resolve))
      tx.pending.subscriptions += 1
      tx.commit()
      return (sub as { code: string }).code
    }

    const codes = await Promise.all([run(), run()])

    expect(codes.sort()).toEqual([`SUB-${year}-${seq(8)}`, `SUB-${year}-${seq(9)}`])
  })

  it('two transactions creating assets at the same time get different codes', async () => {
    const db: Database = { subscriptions: 0, assets: 2 }
    const locks = new FakeAdvisoryLocks()
    const run = async () => {
      const tx = openTransaction(db, locks)
      const asset = await tx.service.createAsset({ customerId: 'c', name: 'Device', currencyCode: 'USD' }, SCOPE)
      await new Promise((resolve) => setImmediate(resolve))
      tx.pending.assets += 1
      tx.commit()
      return (asset as { code: string }).code
    }

    const codes = await Promise.all([run(), run()])

    expect(codes.sort()).toEqual([`AST-${year}-${seq(3)}`, `AST-${year}-${seq(4)}`])
  })

  it('takes one per-organization lock before counting, for subscription and asset codes alike', async () => {
    const em = createMockEm()
    const service = new DefaultCpqInventoryService(em as unknown as never)

    await service.createSubscription({ customerId: 'c', name: 'S', currencyCode: 'USD', items: [{ name: 'i' }] }, SCOPE)
    await service.createAsset({ customerId: 'c', name: 'A', currencyCode: 'USD' }, SCOPE)

    const key = inventoryCodeLockKey(SCOPE)
    expect(key).toContain(SCOPE.organizationId)
    expect(key).toContain(SCOPE.tenantId)
    expect(em.execute.mock.calls).toEqual([
      [expect.stringContaining('pg_advisory_xact_lock'), [key]],
      [expect.stringContaining('pg_advisory_xact_lock'), [key]],
    ])
    expect(em.execute.mock.invocationCallOrder[0]).toBeLessThan(em.count.mock.invocationCallOrder[0])
    expect(em.execute.mock.invocationCallOrder[1]).toBeLessThan(em.count.mock.invocationCallOrder[1])
  })

  it('an explicit code takes no lock', async () => {
    const em = createMockEm()
    const service = new DefaultCpqInventoryService(em as unknown as never)

    await service.createSubscription(
      { customerId: 'c', code: 'CUSTOM-1', name: 'S', currencyCode: 'USD', items: [{ name: 'i' }] },
      SCOPE,
    )

    expect(em.execute).not.toHaveBeenCalled()
  })
})
