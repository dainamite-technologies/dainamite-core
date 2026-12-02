/**
 * XD-223 V-OFF-8 concurrency: every V-OFF-8 write takes the advisory lock of
 * its bundle specification (`bundleSpecLock.ts`) inside its transaction,
 * before it reads what the check uses, so two writes on one bundle
 * specification run one after the other.
 */
import { DefaultCpqBundleService } from '../cpqBundleService'
import { bundleSpecLockKey, lockBundleSpecs } from '../bundleSpecLock'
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
function loggingEm() {
  const em = fakeCatalogEm(tables())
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
      execute: jest.fn(async (_sql: string, params?: unknown[]) => {
        if (!options.locks) return []
        const key = String(params?.[0])
        while (held.has(key)) await held.get(key)
        let release!: () => void
        held.set(key, new Promise<void>((resolve) => { release = () => { held.delete(key); resolve() } }))
        releases.push(release)
        return []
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
