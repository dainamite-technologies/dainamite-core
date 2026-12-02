/**
 * XD-223 V-OFF-8 concurrency: every V-OFF-8 write takes the advisory lock of
 * its bundle specification (`bundleSpecLock.ts`) inside its transaction,
 * before it reads what the check uses, so two writes on one bundle
 * specification run one after the other.
 */
import { DefaultCpqBundleService } from '../cpqBundleService'
import { bundleSpecLockKey, extendBundleSpecLocks, lockBundleSpecs } from '../bundleSpecLock'
import { isCpqCatalogRuleError } from '../catalogRuleError'
import {
  CpqBundleSlot,
  CpqOfferingComponent,
  CpqProductOffering,
  CpqProductSpecification,
} from '../../data/entities'
import { fakeCatalogEm, type Row } from './_helpers/fakeCatalogEm'

const SCOPE = {
  tenantId: '00000000-0000-0000-0000-000000000001',
  organizationId: '00000000-0000-0000-0000-000000000002',
}
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))'
const TRY_LOCK_SQL = 'SELECT pg_try_advisory_xact_lock(hashtextextended(?, 0)) AS acquired'
const lockKey = (specId: string) => bundleSpecLockKey(SCOPE, specId)
const SPEC_LOCK = bundleSpecLockKey(SCOPE, 'spec-1')

/**
 * spec-1 is a bundle spec with a required "access" group of two slots. The
 * active bundle "Fiber Pro" fills it twice (one component per slot), so
 * removing either component alone is fine, but not both.
 */
function tables(): Map<unknown, Row[]> {
  return new Map<unknown, Row[]>([
    [CpqProductOffering, [
      { id: 'pro', name: 'Fiber Pro', specId: 'spec-1', offeringType: 'bundle', lifecycleStatus: 'active' },
      { id: 'fiber', name: 'Fiber 1G', specId: 'spec-t', offeringType: 'simple', lifecycleStatus: 'active' },
      { id: 'fiber-2', name: 'Fiber 2G', specId: 'spec-t', offeringType: 'simple', lifecycleStatus: 'active' },
    ]],
    [CpqBundleSlot, [
      { id: 'slot-a', name: 'Access', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'access', cardinalityMin: 1, cardinalityMax: null, sortOrder: 0, isActive: true },
      { id: 'slot-b', name: 'Access 2', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'access', cardinalityMin: 1, cardinalityMax: null, sortOrder: 1, isActive: true },
    ]],
    [CpqOfferingComponent, [
      { id: 'comp-a', offeringId: 'pro', slotId: 'slot-a', childOfferingId: 'fiber', isActive: true },
      { id: 'comp-b', offeringId: 'pro', slotId: 'slot-b', childOfferingId: 'fiber-2', isActive: true },
    ]],
    [CpqProductSpecification, [
      { id: 'spec-1', specType: 'bundle' },
      { id: 'spec-t', specType: 'simple' },
    ]],
  ])
}

/** A fake EM that logs, in order, each lock taken and each read of slots or components. */
function loggingEm(adjust: (rows: Map<unknown, Row[]>) => void = () => undefined) {
  const rows = tables()
  adjust(rows)
  const em = fakeCatalogEm(rows)
  const log: string[] = []
  const find = em.find.getMockImplementation()!
  em.find.mockImplementation(async (entity: unknown, where: Row) => {
    if (entity === CpqBundleSlot) log.push('read slots')
    if (entity === CpqOfferingComponent) log.push('read components')
    return find(entity, where)
  })
  em.execute.mockImplementation(async (sql: string, params?: unknown[]) => {
    log.push(sql === LOCK_SQL ? `lock ${String(params?.[0])}` : sql)
    return []
  })
  return { em, log, service: new DefaultCpqBundleService(em as never) }
}

/** The check's reads (slots, components) start only after the spec lock. */
function expectLockFirst(log: string[]) {
  const lock = log.indexOf(`lock ${SPEC_LOCK}`)
  const firstCheckRead = log.findIndex((entry) => entry.startsWith('read'))
  expect(lock).toBeGreaterThanOrEqual(0)
  if (firstCheckRead >= 0) expect(lock).toBeLessThan(firstCheckRead)
}

describe('bundleSpecLock', () => {
  it('keys the lock by tenant and bundle specification', () => {
    expect(bundleSpecLockKey(SCOPE, 'spec-1')).toBe(`cpq-bundle-spec:${SCOPE.tenantId}:spec-1`)
  })

  it('locks each specification once, in sorted key order (no deadlock between multi-spec writers)', async () => {
    const execute = jest.fn(async () => [])
    await lockBundleSpecs({ execute } as never, SCOPE, ['spec-b', 'spec-a', 'spec-b', ''])
    expect(execute.mock.calls).toEqual([
      [LOCK_SQL, [bundleSpecLockKey(SCOPE, 'spec-a')]],
      [LOCK_SQL, [bundleSpecLockKey(SCOPE, 'spec-b')]],
    ])
  })

  it('extendBundleSpecLocks waits only for keys after the held ones and only tries the ones before', async () => {
    const execute = jest.fn(async (sql: string) => (sql === TRY_LOCK_SQL ? [{ acquired: true }] : []))
    const held = new Set(['spec-m'])
    expect(await extendBundleSpecLocks({ execute } as never, SCOPE, held, ['spec-z', 'spec-a', 'spec-m'])).toBe(true)
    expect(execute.mock.calls).toEqual([
      [TRY_LOCK_SQL, [lockKey('spec-a')]],
      [LOCK_SQL, [lockKey('spec-z')]],
    ])
    expect([...held].sort()).toEqual(['spec-a', 'spec-m', 'spec-z'])
  })

  it('extendBundleSpecLocks reports a busy earlier key, so the caller restarts instead of waiting out of order', async () => {
    const execute = jest.fn(async (sql: string) => (sql === TRY_LOCK_SQL ? [{ acquired: false }] : []))
    const held = new Set(['spec-m'])
    expect(await extendBundleSpecLocks({ execute } as never, SCOPE, held, ['spec-a', 'spec-z'])).toBe(false)
    expect(execute.mock.calls).toEqual([[TRY_LOCK_SQL, [lockKey('spec-a')]]])
  })
})

describe('V-OFF-8 writes take the bundle spec lock in a transaction, before the check reads', () => {
  it('removeComponent', async () => {
    const { em, log, service } = loggingEm()
    await service.removeComponent('comp-a', SCOPE)
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expectLockFirst(log)
  })

  it('updateComponent switching a component off (other updates take no lock)', async () => {
    const { log, service } = loggingEm()
    await service.updateComponent('comp-a', { isActive: false }, SCOPE)
    expectLockFirst(log)

    const other = loggingEm()
    await other.service.updateComponent('comp-a', { sortOrder: 3 }, SCOPE)
    expect(other.log.some((entry) => entry.startsWith('lock'))).toBe(false)
  })

  it('deleteSlot', async () => {
    const { log, service } = loggingEm()
    await service.deleteSlot('slot-b', SCOPE).catch(() => undefined)
    expectLockFirst(log)
  })

  it('addComponent (the checks and the insert run after the lock)', async () => {
    const { em, log, service } = loggingEm((rows) => {
      rows.get(CpqProductOffering)!.push({ id: 'fiber-3', name: 'Fiber 3G', specId: 'spec-t', offeringType: 'simple', lifecycleStatus: 'active' })
    })
    await service.addComponent({ offeringId: 'pro', slotId: 'slot-b', childOfferingId: 'fiber-3' }, SCOPE)
    expect(log).toContain(`lock ${SPEC_LOCK}`)
    const duplicateCheck = em.findOne.mock.calls.findIndex(([entity]) => entity === CpqOfferingComponent)
    expect(em.execute.mock.invocationCallOrder[0]).toBeLessThan(em.findOne.mock.invocationCallOrder[duplicateCheck])
    expect(em.execute.mock.invocationCallOrder[0]).toBeLessThan(em.create.mock.invocationCallOrder[0])
  })

  it('createSlot', async () => {
    const { log, service } = loggingEm()
    await service.createSlot({ specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'cpe', name: 'CPE', cardinalityMin: 0 }, SCOPE)
    expectLockFirst(log)
  })

  it('updateSlot, including a switch-off', async () => {
    const { log, service } = loggingEm()
    await service.updateSlot('slot-b', { isActive: false }, SCOPE)
    expectLockFirst(log)
  })

  it('softDeleteOffering locks the bundle specs that use the offering as a component, then re-reads', async () => {
    const { log, service } = loggingEm()
    await service.softDeleteOffering('fiber', SCOPE)
    // The first components read only finds which bundle specs to lock; the
    // check reads slots and components again after the lock.
    const lock = log.indexOf(`lock ${SPEC_LOCK}`)
    expect(lock).toBeGreaterThan(0)
    expect(log.indexOf('read slots')).toBeGreaterThan(lock)
    expect(log.lastIndexOf('read components')).toBeGreaterThan(lock)
  })

  it('withBundleSpecLock (bundle activation in the offering routes) locks before the work runs', async () => {
    const { log, service } = loggingEm()
    await service.withBundleSpecLock(['spec-1'], SCOPE, async (_em, bundles) => {
      log.push('work')
      await bundles.assertBundleCanBeActive('spec-1', 'pro', SCOPE)
    })
    expect(log.indexOf(`lock ${SPEC_LOCK}`)).toBeLessThan(log.indexOf('work'))
  })

  it('withBundleSpecLock with lockOfferingId locks the offering row before the specification (row locks first)', async () => {
    const { em, log, service } = loggingEm()
    const findOne = em.findOne.getMockImplementation()!
    em.findOne.mockImplementation(async (entity: unknown, where: Row, options?: { lockMode?: unknown }) => {
      if (options?.lockMode !== undefined) log.push(`row lock ${String(where.id)}`)
      return findOne(entity, where)
    })
    await service.withBundleSpecLock(['spec-1'], SCOPE, async () => {
      log.push('work')
    }, { lockOfferingId: 'pro' })
    expect(log.indexOf('row lock pro')).toBeGreaterThanOrEqual(0)
    expect(log.indexOf('row lock pro')).toBeLessThan(log.indexOf(`lock ${SPEC_LOCK}`))
    expect(log.indexOf(`lock ${SPEC_LOCK}`)).toBeLessThan(log.indexOf('work'))
  })
})

/**
 * Two concurrent removals of the last two components of a required group.
 * The fake EM models the database: one shared set of rows, a transaction per
 * `transactional` call, and blocking advisory locks released when the
 * transaction ends. Every read yields, so two unlocked transactions interleave.
 */
function concurrentEm(options: { locks: boolean }) {
  const em = fakeCatalogEm(tables())
  const find = em.find.getMockImplementation()!
  const findOne = em.findOne.getMockImplementation()!
  const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve))
  // A read sees the rows as they are when it runs, then hands control over.
  em.find.mockImplementation(async (entity: unknown, where: Row) => {
    const rows = await find(entity, where)
    await yieldTurn()
    return rows
  })
  em.findOne.mockImplementation(async (entity: unknown, where: Row) => {
    const row = await findOne(entity, where)
    await yieldTurn()
    return row
  })

  const held = new Map<string, Promise<void>>()
  em.transactional.mockImplementation(async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => {
    const releases: Array<() => void> = []
    const tx = {
      ...em,
      execute: jest.fn(async (sql: string, params?: unknown[]) => {
        if (!options.locks) return sql === TRY_LOCK_SQL ? [{ acquired: true }] : []
        const key = String(params?.[0])
        if (sql === TRY_LOCK_SQL && held.has(key)) return [{ acquired: false }]
        while (held.has(key)) await held.get(key)
        let release!: () => void
        held.set(key, new Promise<void>((resolve) => { release = () => { held.delete(key); resolve() } }))
        releases.push(release)
        return sql === TRY_LOCK_SQL ? [{ acquired: true }] : []
      }),
    }
    try {
      return await cb(tx)
    } finally {
      releases.forEach((release) => release())
    }
  })
  return em
}

async function removeBoth(em: ReturnType<typeof concurrentEm>) {
  const settle = (id: string) =>
    new DefaultCpqBundleService(em as never).removeComponent(id, SCOPE).then(
      () => 'removed',
      (err: unknown) => (isCpqCatalogRuleError(err) ? err.code : Promise.reject(err)),
    )
  return Promise.all([settle('comp-a'), settle('comp-b')])
}

describe('two concurrent removals of a required group\'s last two components (xd-223 known limit, closed)', () => {
  it('with the lock, the second removal sees the first one and is refused with V-OFF-8', async () => {
    const em = concurrentEm({ locks: true })
    const results = await removeBoth(em)
    expect([...results].sort()).toEqual(['V-OFF-8', 'removed'])
    const live = (em as unknown as { find: jest.Mock }).find
    const left = (await live(CpqOfferingComponent, { offeringId: 'pro', deletedAt: null })) as Row[]
    expect(left).toHaveLength(1)
  })

  it('control: without the lock both pass and the active bundle loses its group (the race the lock closes)', async () => {
    const em = concurrentEm({ locks: false })
    expect(await removeBoth(em)).toEqual(['removed', 'removed'])
  })
})

describe('two concurrent deletes of the child offerings of a required group\'s last two components', () => {
  const deleteBoth = (em: ReturnType<typeof concurrentEm>) => {
    const settle = (id: string) =>
      new DefaultCpqBundleService(em as never).softDeleteOffering(id, SCOPE).then(
        () => 'deleted',
        (err: unknown) => (isCpqCatalogRuleError(err) ? err.code : Promise.reject(err)),
      )
    return Promise.all([settle('fiber'), settle('fiber-2')])
  }

  it('with the lock, the second delete sees the first deleted child and is refused with V-OFF-8', async () => {
    expect([...(await deleteBoth(concurrentEm({ locks: true })))].sort()).toEqual(['V-OFF-8', 'deleted'])
  })

  it('control: without the lock both pass', async () => {
    expect(await deleteBoth(concurrentEm({ locks: false }))).toEqual(['deleted', 'deleted'])
  })
})

/**
 * Lock order (no deadlock): inside one transaction a writer only waits for a
 * key that sorts after every key it holds. The EM logs each transaction, each
 * blocking lock and each try-lock; `busy` makes chosen try-locks fail.
 */
function orderedLockEm(rows: Map<unknown, Row[]>, busy: (key: string, attempt: number) => boolean = () => false) {
  const em = fakeCatalogEm(rows)
  const transactions: Array<Array<{ kind: 'wait' | 'try'; key: string; acquired: boolean }>> = []
  const onLock: Array<(key: string) => void> = []
  em.transactional.mockImplementation(async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => {
    const locks: Array<{ kind: 'wait' | 'try'; key: string; acquired: boolean }> = []
    transactions.push(locks)
    const attempt = transactions.length
    const tx = {
      ...em,
      execute: jest.fn(async (sql: string, params?: unknown[]) => {
        const key = String(params?.[0])
        if (sql === TRY_LOCK_SQL) {
          const acquired = !busy(key, attempt)
          locks.push({ kind: 'try', key, acquired })
          return [{ acquired }]
        }
        locks.push({ kind: 'wait', key, acquired: true })
        onLock.forEach((hook) => hook(key))
        return []
      }),
    }
    return cb(tx)
  })
  /** Every wait is for a key after all keys the transaction already holds. */
  const expectOrderedWaits = () => {
    for (const locks of transactions) {
      const heldKeys: string[] = []
      for (const lock of locks) {
        if (lock.kind === 'wait') expect(heldKeys.every((key) => key < lock.key)).toBe(true)
        if (lock.acquired) heldKeys.push(lock.key)
      }
    }
  }
  return { em, transactions, onLock, expectOrderedWaits, service: new DefaultCpqBundleService(em as never) }
}

describe('V-OFF-8 lock sets that change while a write waits', () => {
  it('softDeleteOffering re-reads the parent bundles after locking and locks a specification that appeared meanwhile', async () => {
    // While the delete of "fiber" waits for spec-1, another transaction adds
    // fiber as the only "core" component of the active bundle "Biz" (spec-2).
    const world = tables()
    const { transactions, onLock, expectOrderedWaits, service } = orderedLockEm(world)
    onLock.push((key) => {
      if (key !== SPEC_LOCK) return
      world.get(CpqProductOffering)!.push({ id: 'biz', name: 'Biz', specId: 'spec-2', offeringType: 'bundle', lifecycleStatus: 'active' })
      world.get(CpqBundleSlot)!.push({ id: 'slot-core', name: 'Core', specId: 'spec-2', targetSpecId: 'spec-t', componentGroup: 'core', cardinalityMin: 1, cardinalityMax: null, sortOrder: 0, isActive: true })
      world.get(CpqOfferingComponent)!.push({ id: 'biz-core', offeringId: 'biz', slotId: 'slot-core', childOfferingId: 'fiber', isActive: true })
    })

    const err = await service.softDeleteOffering('fiber', SCOPE).then(() => null, (e: unknown) => e)
    expect(isCpqCatalogRuleError(err) && err.params).toEqual({ reason: 'offering_removal', offeringName: 'Fiber 1G', bundles: [{ name: 'Biz', groups: ['core'] }] })
    expect(transactions).toHaveLength(1)
    expect(transactions[0].map((lock) => `${lock.kind} ${lock.key}`)).toEqual([`wait ${SPEC_LOCK}`, `wait ${lockKey('spec-2')}`])
    expectOrderedWaits()
  })

  it('a parent specification that sorts before a held one is tried; when busy the transaction restarts and locks in order', async () => {
    // fiber is a component of "Pro" (spec-1) only; while the delete waits for
    // spec-1, it also becomes a component of "Zero" on spec-0 (sorts first).
    const world = tables()
    const { transactions, onLock, expectOrderedWaits, service } = orderedLockEm(world, (key, attempt) => key === lockKey('spec-0') && attempt === 1)
    onLock.push((key) => {
      if (key !== SPEC_LOCK || world.get(CpqProductOffering)!.some((o) => o.id === 'zero')) return
      world.get(CpqProductOffering)!.push({ id: 'zero', name: 'Zero', specId: 'spec-0', offeringType: 'bundle', lifecycleStatus: 'draft' })
      world.get(CpqOfferingComponent)!.push({ id: 'zero-fiber', offeringId: 'zero', slotId: 'slot-z', childOfferingId: 'fiber', isActive: true })
    })

    expect(await service.softDeleteOffering('fiber', SCOPE)).toBe(true)
    expect(transactions.map((locks) => locks.map((lock) => `${lock.kind} ${lock.key}${lock.acquired ? '' : ' busy'}`))).toEqual([
      [`wait ${SPEC_LOCK}`, `try ${lockKey('spec-0')} busy`],
      [`wait ${lockKey('spec-0')}`, `wait ${SPEC_LOCK}`],
    ])
    expectOrderedWaits()
  })

  it('removeComponent: a bundle offering moved to a specification that sorts before the locked one is tried, not waited for', async () => {
    // Pro sits on spec-1 when the removal reads it, and on spec-0 once the
    // lock is taken (a concurrent spec move committed in between).
    const world = tables()
    const { transactions, onLock, expectOrderedWaits, service } = orderedLockEm(world)
    onLock.push((key) => {
      if (key === SPEC_LOCK) world.get(CpqProductOffering)!.find((o) => o.id === 'pro')!.specId = 'spec-0'
    })

    await service.removeComponent('comp-a', SCOPE)
    expect(transactions[0].map((lock) => `${lock.kind} ${lock.key}`)).toEqual([`wait ${SPEC_LOCK}`, `try ${lockKey('spec-0')}`])
    expectOrderedWaits()
  })

  it('gives up with 409 CATALOG_BUSY when the lock set keeps changing', async () => {
    // Every time the removal locks the spec it read, the bundle has moved on
    // to a specification that sorts earlier, and that one is busy.
    const world = tables()
    const pro = world.get(CpqProductOffering)!.find((o) => o.id === 'pro')!
    let spec = 9
    pro.specId = `spec-${spec}`
    const { transactions, onLock, service } = orderedLockEm(world, () => true)
    onLock.push(() => {
      spec -= 1
      pro.specId = `spec-${spec}`
    })
    const err = await service.removeComponent('comp-a', SCOPE).then(() => null, (e: unknown) => e)
    expect(isCpqCatalogRuleError(err) && { code: err.code, status: err.status }).toEqual({ code: 'CATALOG_BUSY', status: 409 })
    expect(transactions).toHaveLength(3)
  })
})
