import { isCpqCatalogRuleError } from '../catalogRuleError'
import { DefaultCpqBundleService } from '../cpqBundleService'
import {
  CpqBundleSlot,
  CpqOfferingComponent,
  CpqProductOffering,
  CpqProductSpecification,
} from '../../data/entities'
import { fakeCatalogEm, type Row } from './_helpers/fakeCatalogEm'
import { LockMode } from '@mikro-orm/core'

interface MockEm {
  findOne: jest.MockedFunction<(entity: unknown, where: Record<string, unknown>) => Promise<unknown>>
  find: jest.MockedFunction<
    (entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown[]>
  >
  count: jest.MockedFunction<(entity: unknown, where: Record<string, unknown>) => Promise<number>>
  create: jest.MockedFunction<(entity: unknown, data: Record<string, unknown>) => unknown>
  assign: jest.MockedFunction<(entity: unknown, updates: Record<string, unknown>) => unknown>
  flush: jest.MockedFunction<() => Promise<void>>
  execute: jest.MockedFunction<(sql: string, params?: unknown[]) => Promise<unknown[]>>
  transactional: jest.MockedFunction<(cb: (em: unknown) => Promise<unknown>, options?: unknown) => Promise<unknown>>
}

/** A mock EM; `transactional` runs the callback on the same mock (one connection). */
function createMockEm(): MockEm {
  const em: MockEm = {
    findOne: jest.fn(),
    find: jest.fn(),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn().mockImplementation((_e, data: Record<string, unknown>) => ({ id: 'new-id', ...data })),
    assign: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    execute: jest.fn().mockResolvedValue([]),
    transactional: jest.fn(),
  }
  em.transactional.mockImplementation(async (cb) => cb(em))
  return em
}

const SCOPE = {
  tenantId: '00000000-0000-0000-0000-000000000001',
  organizationId: '00000000-0000-0000-0000-000000000002',
}

function makeService() {
  const em = createMockEm()
  const service = new DefaultCpqBundleService(em as unknown as never)
  return { em, service }
}

describe('DefaultCpqBundleService.createSlot — validation rules', () => {
  it('throws "Specification not found" when spec lookup misses', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce(null) // spec lookup

    await expect(
      service.createSlot(
        {
          specId: 'spec-missing',
          targetSpecId: 'target-1',
          componentGroup: 'access',
          name: 'Slot 1',
        },
        SCOPE,
      ),
    ).rejects.toThrow('Specification not found')
  })

  it('V-SLOT-1: rejects when spec is not bundle type', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'spec-1', specType: 'simple' })

    await expect(
      service.createSlot(
        {
          specId: 'spec-1',
          targetSpecId: 'target-1',
          componentGroup: 'access',
          name: 'Slot 1',
        },
        SCOPE,
      ),
    ).rejects.toThrow('V-SLOT-1: Specification must be bundle type')
  })

  it('V-SLOT-2: rejects when target spec does not exist', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'spec-1', specType: 'bundle' })
    em.findOne.mockResolvedValueOnce(null) // target spec missing

    await expect(
      service.createSlot(
        {
          specId: 'spec-1',
          targetSpecId: 'missing',
          componentGroup: 'access',
          name: 'Slot 1',
        },
        SCOPE,
      ),
    ).rejects.toThrow('V-SLOT-2: Target specification not found')
  })

  it('V-SLOT-6: rejects self-referencing slot', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'spec-1', specType: 'bundle' })
    em.findOne.mockResolvedValueOnce({ id: 'spec-1', specType: 'bundle' })

    await expect(
      service.createSlot(
        {
          specId: 'spec-1',
          targetSpecId: 'spec-1',
          componentGroup: 'access',
          name: 'Slot 1',
        },
        SCOPE,
      ),
    ).rejects.toThrow('V-SLOT-6')
  })

  it('V-SLOT-4: rejects negative cardinalityMin', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'spec-1', specType: 'bundle' })
    em.findOne.mockResolvedValueOnce({ id: 'target', specType: 'simple' })

    await expect(
      service.createSlot(
        {
          specId: 'spec-1',
          targetSpecId: 'target',
          componentGroup: 'access',
          name: 'Slot 1',
          cardinalityMin: -1,
        },
        SCOPE,
      ),
    ).rejects.toThrow('V-SLOT-4')
  })

  it('V-SLOT-5: rejects cardinalityMax < cardinalityMin', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'spec-1', specType: 'bundle' })
    em.findOne.mockResolvedValueOnce({ id: 'target', specType: 'simple' })

    await expect(
      service.createSlot(
        {
          specId: 'spec-1',
          targetSpecId: 'target',
          componentGroup: 'access',
          name: 'Slot 1',
          cardinalityMin: 5,
          cardinalityMax: 2,
        },
        SCOPE,
      ),
    ).rejects.toThrow('V-SLOT-5')
  })

  it('V-SLOT-3: rejects mismatched cardinality vs existing slots in same group', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'spec-1', specType: 'bundle' })
    em.findOne.mockResolvedValueOnce({ id: 'target', specType: 'simple' })
    em.find.mockResolvedValueOnce([
      // existing slot with different cardinality in 'access' group
      { cardinalityMin: 1, cardinalityMax: 2 },
    ])

    await expect(
      service.createSlot(
        {
          specId: 'spec-1',
          targetSpecId: 'target',
          componentGroup: 'access',
          name: 'Slot 1',
          cardinalityMin: 0,
          cardinalityMax: null,
        },
        SCOPE,
      ),
    ).rejects.toThrow('V-SLOT-3')
  })

  it('accepts when cardinality matches existing slots in the same group', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'spec-1', specType: 'bundle' })
    em.findOne.mockResolvedValueOnce({ id: 'target', specType: 'simple' })
    em.find.mockResolvedValueOnce([{ cardinalityMin: 0, cardinalityMax: null }])
    // For getSlot at the end:
    em.findOne.mockResolvedValueOnce({
      id: 'new-id',
      specId: 'spec-1',
      targetSpecId: 'target',
      componentGroup: 'access',
      name: 'Slot 1',
      description: null,
      cardinalityMin: 0,
      cardinalityMax: null,
      sortOrder: 0,
      isActive: true,
    })
    em.findOne.mockResolvedValueOnce({ id: 'target', code: 'T', name: 'Target', specType: 'simple' })

    const result = await service.createSlot(
      {
        specId: 'spec-1',
        targetSpecId: 'target',
        componentGroup: 'access',
        name: 'Slot 1',
      },
      SCOPE,
    )

    expect(result.specId).toBe('spec-1')
    expect(em.flush).toHaveBeenCalled()
  })

  it('V-SLOT-7: rejects when target spec leads back via slot chain (circular)', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'spec-A', specType: 'bundle' }) // root
    em.findOne.mockResolvedValueOnce({ id: 'spec-B', specType: 'bundle' }) // target — also bundle, triggers chain check
    em.find.mockResolvedValueOnce([]) // no existing group slots

    // detectCircularSlotChain begins:
    em.findOne.mockResolvedValueOnce({ id: 'spec-B', specType: 'bundle' }) // current = spec-B
    em.find.mockResolvedValueOnce([{ targetSpecId: 'spec-A' }]) // B has slot back to A → circular

    await expect(
      service.createSlot(
        {
          specId: 'spec-A',
          targetSpecId: 'spec-B',
          componentGroup: 'access',
          name: 'Slot 1',
        },
        SCOPE,
      ),
    ).rejects.toThrow('V-SLOT-7')
  })
})

describe('DefaultCpqBundleService.updateSlot', () => {
  it('returns null when slot does not exist', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce(null)
    expect(await service.updateSlot('missing', { name: 'X' }, SCOPE)).toBeNull()
  })

  it('rejects negative cardinalityMin', async () => {
    const { em, service } = makeService()
    const slot = { id: 's1', cardinalityMin: 0, cardinalityMax: null }
    em.findOne.mockResolvedValueOnce(slot).mockResolvedValueOnce(slot) // before and after the V-OFF-8 lock

    await expect(
      service.updateSlot('s1', { cardinalityMin: -1 }, SCOPE),
    ).rejects.toThrow('V-SLOT-4')
  })

  it('rejects cardinalityMax < cardinalityMin (after merging incoming + existing values)', async () => {
    const { em, service } = makeService()
    const slot = { id: 's1', cardinalityMin: 5, cardinalityMax: null }
    em.findOne.mockResolvedValueOnce(slot).mockResolvedValueOnce(slot) // before and after the V-OFF-8 lock

    await expect(
      service.updateSlot('s1', { cardinalityMax: 2 }, SCOPE),
    ).rejects.toThrow('V-SLOT-5')
  })

  it('propagates a cardinality change to other slots in the same group', async () => {
    const { em, service } = makeService()
    const slot = {
      id: 's1',
      specId: 'spec-1',
      componentGroup: 'access',
      cardinalityMin: 0,
      cardinalityMax: null,
    }
    em.findOne.mockResolvedValueOnce(slot).mockResolvedValueOnce(slot) // before and after the V-OFF-8 lock
    em.find.mockResolvedValueOnce([]) // V-OFF-8: no active bundle offerings on the spec
    const groupMate = { id: 's2', cardinalityMin: 0, cardinalityMax: null }
    em.find.mockResolvedValueOnce([groupMate])
    // getSlot at the end:
    em.findOne.mockResolvedValueOnce({
      id: 's1',
      specId: 'spec-1',
      targetSpecId: 'target',
      componentGroup: 'access',
      name: 'Slot 1',
      description: null,
      cardinalityMin: 1,
      cardinalityMax: 3,
      sortOrder: 0,
      isActive: true,
    })
    em.findOne.mockResolvedValueOnce({ id: 'target', code: 'T', name: 'Target', specType: 'simple' })

    await service.updateSlot('s1', { cardinalityMin: 1, cardinalityMax: 3 }, SCOPE)

    expect(groupMate.cardinalityMin).toBe(1)
    expect(groupMate.cardinalityMax).toBe(3)
    expect(em.find.mock.calls[0][1]).toMatchObject({ specId: 'spec-1', offeringType: 'bundle', lifecycleStatus: 'active' })
    expect(em.flush).toHaveBeenCalledTimes(2) // assign + group propagation
  })

  it('does NOT requery group when cardinality is unchanged', async () => {
    const { em, service } = makeService()
    const slot = {
      id: 's1',
      specId: 'spec-1',
      componentGroup: 'access',
      cardinalityMin: 0,
      cardinalityMax: null,
    }
    em.findOne.mockResolvedValueOnce(slot).mockResolvedValueOnce(slot) // before and after the V-OFF-8 lock
    em.findOne.mockResolvedValueOnce({
      id: 's1',
      specId: 'spec-1',
      targetSpecId: 'target',
      componentGroup: 'access',
      name: 'Renamed',
      description: null,
      cardinalityMin: 0,
      cardinalityMax: null,
      sortOrder: 0,
      isActive: true,
    })
    em.findOne.mockResolvedValueOnce(null)

    await service.updateSlot('s1', { name: 'Renamed' }, SCOPE)

    expect(em.find).not.toHaveBeenCalled() // no group requery
  })
})

describe('DefaultCpqBundleService.deleteSlot', () => {
  it('returns false when slot does not exist', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValue(null)
    expect(await service.deleteSlot('missing', SCOPE)).toBe(false)
    expect(em.execute).not.toHaveBeenCalled()
  })

  it('rejects deletion with SLOT_HAS_COMPONENTS when active components reference the slot', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValue({ id: 's1', name: 'Access', specId: 'spec-1', deletedAt: null })
    em.find
      .mockResolvedValueOnce([
        { offeringId: 'b1', childOfferingId: 'c1' },
        { offeringId: 'b2', childOfferingId: 'c1' },
      ])
      .mockResolvedValueOnce([
        { id: 'b1', name: 'Home' },
        { id: 'b2', name: 'Business' },
        { id: 'c1', name: 'Fiber 1G' },
      ])

    await expect(service.deleteSlot('s1', SCOPE)).rejects.toMatchObject({
      code: 'SLOT_HAS_COMPONENTS',
      status: 400,
      message:
        'SLOT_HAS_COMPONENTS: Cannot delete slot Access: it still holds 2 active offering component(s) (Fiber 1G) in bundle offering(s) Business, Home. Remove those components first, or switch the slot off instead',
      params: {
        slotName: 'Access',
        componentCount: 2,
        childOfferingCount: 1,
        offeringCount: 2,
        offerings: ['Business', 'Home'],
        components: ['Fiber 1G'],
      },
    })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('soft-deletes when no active components remain, under the bundle spec lock', async () => {
    const { em, service } = makeService()
    const slot = { id: 's1', specId: 'spec-1', deletedAt: null, isActive: false }
    em.findOne.mockResolvedValue(slot)
    em.find.mockResolvedValueOnce([])

    expect(await service.deleteSlot('s1', SCOPE)).toBe(true)
    expect(slot.deletedAt).toBeInstanceOf(Date)
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), [`cpq-bundle-spec:${SCOPE.tenantId}:spec-1`])
  })
})

describe('DefaultCpqBundleService.addComponent — validation rules', () => {
  // Bundle "o" on spec-1 has slot "s" targeting target-spec; child "c" is a
  // simple offering of target-spec.
  function world(extra: { offerings?: Row[]; slots?: Row[]; components?: Row[] } = {}) {
    const em = fakeCatalogEm(new Map<unknown, Row[]>([
      [CpqProductOffering, extra.offerings ?? [
        { id: 'o', offeringType: 'bundle', specId: 'spec-1' },
        { id: 'c', offeringType: 'simple', specId: 'target-spec' },
      ]],
      [CpqBundleSlot, extra.slots ?? [{ id: 's', specId: 'spec-1', targetSpecId: 'target-spec' }]],
      [CpqOfferingComponent, extra.components ?? []],
    ]))
    return { em, service: new DefaultCpqBundleService(em as never) }
  }
  const add = (service: DefaultCpqBundleService, input: Partial<{ offeringId: string; slotId: string; childOfferingId: string }> = {}) =>
    service.addComponent({ offeringId: 'o', slotId: 's', childOfferingId: 'c', ...input }, SCOPE)

  it('throws when bundle offering is not found', async () => {
    const { service } = world({ offerings: [{ id: 'c', offeringType: 'simple', specId: 'target-spec' }] })
    await expect(add(service)).rejects.toThrow('Offering not found')
  })

  it('V-COMP-1: rejects when offering is not bundle type', async () => {
    const { service } = world({ offerings: [{ id: 'o', offeringType: 'simple', specId: 'spec-1' }, { id: 'c', offeringType: 'simple', specId: 'target-spec' }] })
    await expect(add(service)).rejects.toThrow('V-COMP-1')
  })

  it('V-COMP-3: rejects when slot does not belong to the offering\'s spec', async () => {
    const { service } = world({ slots: [{ id: 's', specId: 'spec-DIFFERENT', targetSpecId: 'target-spec' }] })
    await expect(add(service)).rejects.toThrow('V-COMP-3')
  })

  it('V-COMP-2: rejects when child offering\'s spec does not match slot.targetSpecId', async () => {
    const { service } = world({ offerings: [{ id: 'o', offeringType: 'bundle', specId: 'spec-1' }, { id: 'c', offeringType: 'simple', specId: 'wrong-spec' }] })
    await expect(add(service)).rejects.toThrow('V-COMP-2')
  })

  it('V-COMP-5: rejects duplicate child offering on the same bundle', async () => {
    const { em, service } = world({ components: [{ id: 'existing-component', offeringId: 'o', childOfferingId: 'c' }] })
    await expect(add(service)).rejects.toThrow('V-COMP-5')
    expect(em.create).not.toHaveBeenCalled()
  })

  it('V-COMP-5 ignores removed (soft-deleted) components so a child can be added again (#122)', async () => {
    const { em, service } = world({ components: [{ id: 'old', offeringId: 'o', childOfferingId: 'c', deletedAt: new Date() }] })
    await add(service)
    const duplicateCheck = em.findOne.mock.calls.find(([entity]) => entity === CpqOfferingComponent)?.[1]
    expect(duplicateCheck).toMatchObject({ offeringId: 'o', childOfferingId: 'c', deletedAt: null })
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ childOfferingId: 'c' }))
    expect(em.flush).toHaveBeenCalled()
  })

  it('CHILD_OFFERING_NOT_FOUND: 400 for a child offering that does not exist or is deleted', async () => {
    for (const offerings of [
      [{ id: 'o', offeringType: 'bundle', specId: 'spec-1' }],
      [{ id: 'o', offeringType: 'bundle', specId: 'spec-1' }, { id: 'c', offeringType: 'simple', specId: 'target-spec', deletedAt: new Date() }],
    ]) {
      const { em, service } = world({ offerings })
      const err = await add(service).then(() => null, (e: unknown) => e)
      expect(isCpqCatalogRuleError(err) && { code: err.code, status: err.status }).toEqual({ code: 'CHILD_OFFERING_NOT_FOUND', status: 400 })
      expect(em.create).not.toHaveBeenCalled()
    }
  })

  it('locks the child offering row (for share) before the bundle spec lock, then checks', async () => {
    const { em, service } = world()
    await add(service)
    const [firstEntity, firstWhere, firstOptions] = em.findOne.mock.calls[0] as unknown[]
    expect(firstEntity).toBe(CpqProductOffering)
    expect(firstWhere).toMatchObject({ id: 'c', deletedAt: null })
    expect(firstOptions).toEqual({ lockMode: LockMode.PESSIMISTIC_READ })
    expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), [`cpq-bundle-spec:${SCOPE.tenantId}:spec-1`])
    expect(em.findOne.mock.invocationCallOrder[0]).toBeLessThan(em.execute.mock.invocationCallOrder[0])
    expect(em.execute.mock.invocationCallOrder[0]).toBeLessThan(em.create.mock.invocationCallOrder[0])
  })

  it('V-COMP-4: rejects circular bundle reference', async () => {
    // Bundle A adds bundle B as a child, but B already has A as a component.
    const { service } = world({
      offerings: [
        { id: 'A', offeringType: 'bundle', specId: 'spec-A' },
        { id: 'B', offeringType: 'bundle', specId: 'spec-B' },
      ],
      slots: [{ id: 'slot', specId: 'spec-A', targetSpecId: 'spec-B' }],
      components: [{ id: 'b-a', offeringId: 'B', childOfferingId: 'A' }],
    })
    await expect(add(service, { offeringId: 'A', slotId: 'slot', childOfferingId: 'B' })).rejects.toThrow('V-COMP-4')
  })
})

describe('DefaultCpqBundleService.detectCircularReference', () => {
  it('returns true immediately when offering and child are the same', async () => {
    const { service } = makeService()
    expect(await service.detectCircularReference('o1', 'o1', SCOPE)).toBe(true)
  })

  it('returns false when child has no further components', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([])

    expect(await service.detectCircularReference('parent', 'child', SCOPE)).toBe(false)
  })

  it('detects multi-hop circular reference (A → B → C → A)', async () => {
    const { em, service } = makeService()
    em.find
      .mockResolvedValueOnce([{ childOfferingId: 'C' }]) // B's children
      .mockResolvedValueOnce([{ childOfferingId: 'A' }]) // C's children → back to A

    expect(await service.detectCircularReference('A', 'B', SCOPE)).toBe(true)
  })
})

describe('DefaultCpqBundleService.removeComponent', () => {
  it('returns false when component does not exist', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce(null)
    expect(await service.removeComponent('missing', SCOPE)).toBe(false)
  })

  it('soft-deletes when component is found', async () => {
    const { em, service } = makeService()
    const comp = { id: 'c1', deletedAt: null }
    em.findOne.mockResolvedValueOnce(comp)

    expect(await service.removeComponent('c1', SCOPE)).toBe(true)
    expect(comp.deletedAt).toBeInstanceOf(Date)
  })
})

describe('DefaultCpqBundleService.validateBundleCompleteness', () => {
  it('returns invalid when offering is not found', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce(null)

    const result = await service.validateBundleCompleteness('missing', SCOPE)
    expect(result).toEqual({ valid: false, errors: ['Not a bundle offering'] })
  })

  it('returns invalid when offering is not bundle type', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'o', offeringType: 'simple' })

    const result = await service.validateBundleCompleteness('o', SCOPE)
    expect(result).toEqual({ valid: false, errors: ['Not a bundle offering'] })
  })

  it('passes when all required slot groups have components', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'o', offeringType: 'bundle', specId: 'spec-1' })
    em.find.mockResolvedValueOnce([
      { id: 'slot-1', componentGroup: 'access', cardinalityMin: 1, cardinalityMax: null },
      { id: 'slot-2', componentGroup: 'optional', cardinalityMin: 0, cardinalityMax: null },
    ])
    em.find.mockResolvedValueOnce([
      { slotId: 'slot-1', childOfferingId: 'child-1' }, // access satisfied; optional doesn't need anything
    ])
    em.find.mockResolvedValueOnce([{ id: 'child-1' }]) // the child offering is live

    const result = await service.validateBundleCompleteness('o', SCOPE)
    expect(result).toEqual({ valid: true, errors: [] })
  })

  it('flags required slot groups with no assigned components', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'o', offeringType: 'bundle', specId: 'spec-1' })
    em.find.mockResolvedValueOnce([
      { id: 'slot-1', componentGroup: 'access', cardinalityMin: 1, cardinalityMax: null },
      { id: 'slot-2', componentGroup: 'transport', cardinalityMin: 1, cardinalityMax: null },
    ])
    em.find.mockResolvedValueOnce([
      { slotId: 'slot-1', childOfferingId: 'child-1' }, // access satisfied; transport NOT
    ])
    em.find.mockResolvedValueOnce([{ id: 'child-1' }]) // the child offering is live

    const result = await service.validateBundleCompleteness('o', SCOPE)
    expect(result.valid).toBe(false)
    expect(result.errors).toEqual([
      expect.stringContaining('"transport"'),
    ])
  })

  it('does NOT flag optional groups (cardinalityMin = 0) with zero components', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'o', offeringType: 'bundle', specId: 'spec-1' })
    em.find.mockResolvedValueOnce([
      { id: 'slot-1', componentGroup: 'extras', cardinalityMin: 0, cardinalityMax: 5 },
    ])
    em.find.mockResolvedValueOnce([])

    const result = await service.validateBundleCompleteness('o', SCOPE)
    expect(result).toEqual({ valid: true, errors: [] })
  })
})

describe('DefaultCpqBundleService.getSlots / getSlot', () => {
  it('getSlots maps each slot with its target spec metadata', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([
      {
        id: 's1',
        specId: 'spec-1',
        targetSpecId: 'target-1',
        componentGroup: 'access',
        name: 'Slot 1',
        description: null,
        cardinalityMin: 0,
        cardinalityMax: null,
        sortOrder: 0,
        isActive: true,
      },
    ])
    em.find.mockResolvedValueOnce([
      { id: 'target-1', code: 'T1', name: 'Target One', specType: 'simple' },
    ])

    const result = await service.getSlots('spec-1', SCOPE)
    expect(result[0].targetSpec).toEqual({
      id: 'target-1',
      code: 'T1',
      name: 'Target One',
      specType: 'simple',
    })
  })

  it('getSlots returns null targetSpec when target metadata is missing', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([
      {
        id: 's1',
        specId: 'spec-1',
        targetSpecId: 'gone',
        componentGroup: 'access',
        name: 'Slot 1',
        description: null,
        cardinalityMin: 0,
        cardinalityMax: null,
        sortOrder: 0,
        isActive: true,
      },
    ])
    em.find.mockResolvedValueOnce([])

    const result = await service.getSlots('spec-1', SCOPE)
    expect(result[0].targetSpec).toBeNull()
  })

  it('getSlot returns null when slot is not found', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce(null)

    const result = await service.getSlot('missing', SCOPE)
    expect(result).toBeNull()
  })
})

describe('DefaultCpqBundleService.getComponents', () => {
  it('returns empty list when there are no components', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([])

    const result = await service.getComponents('o', SCOPE)
    expect(result).toEqual([])
  })

  it('joins slot and child offering metadata onto each component', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([
      {
        id: 'c1',
        offeringId: 'o',
        slotId: 's1',
        childOfferingId: 'co1',
        isDefault: true,
        sortOrder: 0,
        isActive: true,
      },
    ])
    em.find
      .mockResolvedValueOnce([
        {
          id: 's1',
          componentGroup: 'access',
          name: 'Access Slot',
          cardinalityMin: 1,
          cardinalityMax: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'co1',
          code: 'CO1',
          name: 'Child Offering 1',
          offeringType: 'simple',
          specId: 'target-spec',
        },
      ])

    const result = await service.getComponents('o', SCOPE)
    expect(result[0].slot).toEqual({
      id: 's1',
      componentGroup: 'access',
      name: 'Access Slot',
      cardinalityMin: 1,
      cardinalityMax: null,
    })
    expect(result[0].childOffering).toMatchObject({ id: 'co1', code: 'CO1' })
  })
})

describe('DefaultCpqBundleService.assertBundleCanBeActive (XD-223 V-OFF-8)', () => {
  async function ruleError(promise: Promise<unknown>) {
    const err = await promise.then(() => null, (e: unknown) => e)
    return isCpqCatalogRuleError(err) ? { code: err.code, status: err.status, message: err.message, params: err.params } : err
  }

  it('passes when every required slot group has a component', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([
      { id: 'slot-1', componentGroup: 'access', cardinalityMin: 1 },
      { id: 'slot-2', componentGroup: 'cpe', cardinalityMin: 1 },
      { id: 'slot-3', componentGroup: 'extras', cardinalityMin: 0 },
    ])
    em.find.mockResolvedValueOnce([{ slotId: 'slot-1', childOfferingId: 'child-1' }, { slotId: 'slot-2', childOfferingId: 'child-2' }])
    em.find.mockResolvedValueOnce([{ id: 'child-1' }, { id: 'child-2' }]) // both child offerings are live
    await expect(service.assertBundleCanBeActive('spec-1', 'offering-1', SCOPE)).resolves.toBeUndefined()
  })

  it('rejects with V-OFF-8 and names the required groups without a component', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([
      { id: 'slot-1', componentGroup: 'access', cardinalityMin: 1 },
      { id: 'slot-2', componentGroup: 'cpe', cardinalityMin: 1 },
    ])
    em.find.mockResolvedValueOnce([{ slotId: 'slot-1', childOfferingId: 'child-1' }])
    em.find.mockResolvedValueOnce([{ id: 'child-1' }])
    expect(await ruleError(service.assertBundleCanBeActive('spec-1', 'offering-1', SCOPE))).toEqual({
      code: 'V-OFF-8',
      status: 400,
      message: expect.stringContaining('missing: cpe'),
      params: { reason: 'activation', groups: ['cpe'] },
    })
  })

  it('counts only live, active components (the query filters them)', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([{ id: 'slot-1', componentGroup: 'access', cardinalityMin: 1 }])
    em.find.mockResolvedValueOnce([])
    await service.requiredSlotGroupsWithoutComponents('spec-1', 'offering-1', SCOPE)
    expect(em.find.mock.calls[1][1]).toMatchObject({ offeringId: 'offering-1', deletedAt: null, isActive: true })
  })

  it('a component whose child offering is deleted covers no group (the live-children query filters it)', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([{ id: 'slot-1', componentGroup: 'access', cardinalityMin: 1 }])
    em.find.mockResolvedValueOnce([{ slotId: 'slot-1', childOfferingId: 'deleted-child' }, { slotId: 'slot-1', childOfferingId: 'deleted-child' }])
    em.find.mockResolvedValueOnce([]) // the child offering is soft-deleted
    expect(await service.requiredSlotGroupsWithoutComponents('spec-1', 'offering-1', SCOPE)).toEqual(['access'])
    expect(em.find.mock.calls[2][0]).toBe(CpqProductOffering)
    expect(em.find.mock.calls[2][1]).toMatchObject({ id: { $in: ['deleted-child'] }, deletedAt: null })
  })

  it('a new offering (no id yet) misses every required group, without querying components', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([
      { id: 'slot-1', componentGroup: 'access', cardinalityMin: 1 },
      { id: 'slot-2', componentGroup: 'extras', cardinalityMin: 0 },
    ])
    expect(await service.requiredSlotGroupsWithoutComponents('spec-1', null, SCOPE)).toEqual(['access'])
    expect(em.find).toHaveBeenCalledTimes(1)
  })

  it('a bundle spec without required groups can be active straight away', async () => {
    const { em, service } = makeService()
    em.find.mockResolvedValueOnce([{ id: 'slot-1', componentGroup: 'extras', cardinalityMin: 0 }])
    await expect(service.assertBundleCanBeActive('spec-1', null, SCOPE)).resolves.toBeUndefined()
  })

  it('reads a group minimum from its first slot in canonical order, whatever order the rows come in', async () => {
    // XD-223 keeps one cardinality per group (V-SLOT-3, API only). For seeded
    // data that differs within a group, the first slot by sortOrder, createdAt,
    // id decides, here and in the quote-time V-QBUN-1 check.
    const optionalFirst = { id: 'slot-1', componentGroup: 'compute', cardinalityMin: 0, sortOrder: 0 }
    const requiredSecond = { id: 'slot-2', componentGroup: 'compute', cardinalityMin: 1, sortOrder: 1 }
    for (const rows of [[optionalFirst, requiredSecond], [requiredSecond, optionalFirst]]) {
      const { em, service } = makeService()
      em.find.mockResolvedValueOnce(rows)
      expect(await service.requiredSlotGroupsWithoutComponents('spec-1', 'offering-1', SCOPE)).toEqual([])
      expect(em.find).toHaveBeenCalledTimes(1)
      expect(em.find.mock.calls[0][2]).toEqual({ orderBy: { sortOrder: 'asc', createdAt: 'asc', id: 'asc' } })
    }
  })

  it('validateBundleCompleteness keeps the first-slot minimum for a mixed group', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce({ id: 'o', offeringType: 'bundle', specId: 'spec-1' })
    em.find.mockResolvedValueOnce([
      { id: 'slot-1', componentGroup: 'compute', cardinalityMin: 0 },
      { id: 'slot-2', componentGroup: 'compute', cardinalityMin: 1 },
    ])
    expect(await service.validateBundleCompleteness('o', SCOPE)).toEqual({ valid: true, errors: [] })
  })
})

describe('V-OFF-8 on active bundles (XD-223, decided 2026-12-01)', () => {
  // spec-1 is a bundle spec with a required "access" group (two slots) and an
  // optional "extras" group. Fiber Home and Fiber Pro are active, Fiber Draft
  // is a draft. The components' children (fiber, fiber-pro, tv, ont, vps) are
  // live simple offerings of spec-t: a component behind a deleted child
  // covers no slot.
  function setup(extra: { slots?: Row[]; components?: Row[] } = {}) {
    const child = (id: string, name: string): Row => ({ id, name, specId: 'spec-t', offeringType: 'simple', lifecycleStatus: 'active' })
    const offerings: Row[] = [
      { id: 'home', name: 'Fiber Home', specId: 'spec-1', offeringType: 'bundle', lifecycleStatus: 'active' },
      { id: 'pro', name: 'Fiber Pro', specId: 'spec-1', offeringType: 'bundle', lifecycleStatus: 'active' },
      { id: 'draft', name: 'Fiber Draft', specId: 'spec-1', offeringType: 'bundle', lifecycleStatus: 'draft' },
      child('fiber', 'Fiber 1G'),
      child('fiber-pro', 'Fiber Pro 2G'),
      child('tv', 'TV'),
      child('ont', 'ONT'),
      child('vps', 'VPS'),
    ]
    const slots: Row[] = [
      { id: 'slot-access', name: 'Access', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'access', cardinalityMin: 1, cardinalityMax: null, isActive: true },
      { id: 'slot-access-2', name: 'Access 2', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'access', cardinalityMin: 1, cardinalityMax: null, isActive: true },
      { id: 'slot-extras', name: 'Extras', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'extras', cardinalityMin: 0, cardinalityMax: null, isActive: true },
      ...(extra.slots ?? []),
    ]
    const components: Row[] = [
      { id: 'home-access', offeringId: 'home', slotId: 'slot-access', childOfferingId: 'fiber', isActive: true },
      { id: 'home-extras', offeringId: 'home', slotId: 'slot-extras', childOfferingId: 'tv', isActive: true },
      { id: 'pro-access', offeringId: 'pro', slotId: 'slot-access', childOfferingId: 'fiber', isActive: true },
      { id: 'pro-access-2', offeringId: 'pro', slotId: 'slot-access-2', childOfferingId: 'fiber-pro', isActive: true },
      { id: 'draft-access', offeringId: 'draft', slotId: 'slot-access', childOfferingId: 'fiber', isActive: true },
      ...(extra.components ?? []),
    ]
    const specs: Row[] = [
      { id: 'spec-1', specType: 'bundle' },
      { id: 'spec-t', specType: 'simple' },
    ]
    const em = fakeCatalogEm(new Map<unknown, Row[]>([
      [CpqProductOffering, offerings],
      [CpqBundleSlot, slots],
      [CpqOfferingComponent, components],
      [CpqProductSpecification, specs],
    ]))
    return { em, service: new DefaultCpqBundleService(em as never), components, slots, offerings }
  }

  async function ruleError(promise: Promise<unknown>) {
    const err = await promise.then(() => null, (e: unknown) => e)
    return isCpqCatalogRuleError(err)
      ? { code: err.code, status: err.status, message: err.message, details: err.details, params: err.params }
      : err
  }

  const newSlot = (componentGroup: string, cardinalityMin: number) => ({
    specId: 'spec-1',
    targetSpecId: 'spec-t',
    componentGroup,
    name: `Slot ${componentGroup}`,
    cardinalityMin,
  })

  describe('removing a component', () => {
    it('refuses the last component of a required group of an active bundle and names the group', async () => {
      const { em, service, components } = setup()
      const err = await ruleError(service.removeComponent('home-access', SCOPE))
      expect(err).toMatchObject({ code: 'V-OFF-8', status: 400 })
      expect((err as { message: string }).message).toMatch(/^V-OFF-8: The active bundle offering Fiber Home .*"access"/)
      expect((err as { params: unknown }).params).toEqual({ reason: 'component_removal', offeringName: 'Fiber Home', groups: ['access'] })
      expect(components.find((c) => c.id === 'home-access')?.deletedAt).toBeUndefined()
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('allows it while another slot of the same group still has a component', async () => {
      const { service, components } = setup()
      expect(await service.removeComponent('pro-access', SCOPE)).toBe(true)
      expect(components.find((c) => c.id === 'pro-access')?.deletedAt).toBeInstanceOf(Date)
    })

    it('allows removing a component of an optional group', async () => {
      const { service } = setup()
      expect(await service.removeComponent('home-extras', SCOPE)).toBe(true)
    })

    it('does not guard a draft bundle', async () => {
      const { service } = setup()
      expect(await service.removeComponent('draft-access', SCOPE)).toBe(true)
    })

    it('allows removing a component that is already switched off', async () => {
      const { service } = setup({ components: [{ id: 'home-old', offeringId: 'home', slotId: 'slot-access-2', isActive: false }] })
      expect(await service.removeComponent('home-old', SCOPE)).toBe(true)
    })

    it('switching the last component off counts as removing it; other updates are not checked', async () => {
      const { service, components } = setup()
      expect(await ruleError(service.updateComponent('home-access', { isActive: false }, SCOPE))).toMatchObject({ code: 'V-OFF-8' })
      expect(components.find((c) => c.id === 'home-access')?.isActive).toBe(true)
      await service.updateComponent('home-access', { sortOrder: 3 }, SCOPE)
      expect(components.find((c) => c.id === 'home-access')?.sortOrder).toBe(3)
    })
  })

  describe('adding or raising a required slot', () => {
    it('refuses a new required group and lists the active bundle offerings by name (not the draft)', async () => {
      const { em, service } = setup()
      const err = await ruleError(service.createSlot(newSlot('cpe', 1), SCOPE))
      expect(err).toMatchObject({ code: 'V-OFF-8', status: 400 })
      const { message, details, params } = err as {
        message: string
        details: Array<{ rule: string; message: string }>
        params: Record<string, unknown>
      }
      expect(message).toContain('"cpe"')
      expect(message).toContain('Fiber Home, Fiber Pro')
      expect(message).not.toContain('Fiber Draft')
      expect(details).toEqual([
        { rule: 'V-OFF-8', message: 'Fiber Home: no component for "cpe"', params: { offeringName: 'Fiber Home', groups: ['cpe'] } },
        { rule: 'V-OFF-8', message: 'Fiber Pro: no component for "cpe"', params: { offeringName: 'Fiber Pro', groups: ['cpe'] } },
      ])
      expect(params).toEqual({ reason: 'slot_required', groups: ['cpe'], offerings: ['Fiber Home', 'Fiber Pro'] })
      expect(em.create).not.toHaveBeenCalled()
    })

    it('accepts a new optional slot, and a required slot in a group the bundles already fill', async () => {
      const { em, service } = setup()
      await service.createSlot(newSlot('cpe', 0), SCOPE)
      await service.createSlot(newSlot('access', 1), SCOPE)
      expect(em.create).toHaveBeenCalledTimes(2)
    })

    it('accepts a new required group while the spec has only draft bundles', async () => {
      const { em, service, offerings } = setup()
      for (const offering of offerings) offering.lifecycleStatus = 'draft'
      await service.createSlot(newSlot('cpe', 1), SCOPE)
      expect(em.create).toHaveBeenCalledTimes(1)
    })

    it('refuses raising an optional group to required and lists only the offerings without a component', async () => {
      const { em, service, slots } = setup()
      const err = await ruleError(service.updateSlot('slot-extras', { cardinalityMin: 1 }, SCOPE))
      expect(err).toMatchObject({ code: 'V-OFF-8' })
      expect((err as { message: string }).message).toContain('these active bundle offerings: Fiber Pro.')
      expect(slots.find((s) => s.id === 'slot-extras')?.cardinalityMin).toBe(0)
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('refuses switching a required slot of a new group back on', async () => {
      const { service } = setup({
        slots: [{ id: 'slot-cpe', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'cpe', cardinalityMin: 1, cardinalityMax: null, isActive: false }],
      })
      expect(await ruleError(service.updateSlot('slot-cpe', { isActive: true }, SCOPE))).toMatchObject({ code: 'V-OFF-8' })
    })

    it('refuses moving a required slot into a new group the bundles have no component for', async () => {
      // Fiber Home fills "access" only through slot-access; moving slot-access-2
      // (Fiber Pro's second access component) to "cpe" leaves Home without "cpe".
      const { service } = setup()
      const err = await ruleError(service.updateSlot('slot-access-2', { componentGroup: 'cpe' }, SCOPE))
      expect(err).toMatchObject({ code: 'V-OFF-8' })
      expect((err as { message: string }).message).toContain('these active bundle offerings: Fiber Home.')
    })

    it('does not blame a slot edit for a group that was already missing', async () => {
      // Fiber Pro has no "extras" component, but extras is optional; a stored
      // gap elsewhere must not block an unrelated rename or a lowered minimum.
      const { service, slots } = setup({
        slots: [{ id: 'slot-legacy', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'legacy', cardinalityMin: 1, cardinalityMax: null, isActive: true }],
      })
      await service.updateSlot('slot-legacy', { name: 'Legacy' }, SCOPE)
      await service.updateSlot('slot-extras', { cardinalityMin: 0, cardinalityMax: 2 }, SCOPE)
      expect(slots.find((s) => s.id === 'slot-extras')?.cardinalityMax).toBe(2)
    })
  })
  describe('switching a slot off', () => {
    it('refuses it when another required slot keeps the group required and the bundle loses its only component', async () => {
      const { em, service, slots } = setup()
      const err = await ruleError(service.updateSlot('slot-access', { isActive: false }, SCOPE))
      expect(err).toMatchObject({ code: 'V-OFF-8', status: 400 })
      const { message, details, params } = err as { message: string; details: Array<{ message: string }>; params: unknown }
      expect(message).toBe(
        'V-OFF-8: Switching off slot Access would leave required slot group "access" without a component on these active bundle offerings: Fiber Home. Add a component in another active slot of the group first, or set those offerings to draft',
      )
      expect(details).toEqual([
        { rule: 'V-OFF-8', message: 'Fiber Home: no component for "access"', params: { offeringName: 'Fiber Home', groups: ['access'] } },
      ])
      expect(params).toEqual({ reason: 'slot_switch_off', slotName: 'Access', groups: ['access'], offerings: ['Fiber Home'] })
      expect(slots.find((s) => s.id === 'slot-access')?.isActive).toBe(true)
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('allows it when the group stops being required with it (its only required slot), or is optional', async () => {
      const { service, slots } = setup({
        slots: [{ id: 'slot-cpe', name: 'CPE', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'cpe', cardinalityMin: 1, cardinalityMax: null, isActive: true }],
        components: [
          { id: 'home-cpe', offeringId: 'home', slotId: 'slot-cpe', childOfferingId: 'ont', isActive: true },
          { id: 'pro-cpe', offeringId: 'pro', slotId: 'slot-cpe', childOfferingId: 'ont', isActive: true },
        ],
      })
      await service.updateSlot('slot-cpe', { isActive: false }, SCOPE)
      await service.updateSlot('slot-extras', { isActive: false }, SCOPE)
      expect(slots.find((s) => s.id === 'slot-cpe')?.isActive).toBe(false)
      expect(slots.find((s) => s.id === 'slot-extras')?.isActive).toBe(false)
    })

    it('allows a minimum change on a slot that is already switched off', async () => {
      const { service, slots } = setup({
        slots: [{ id: 'slot-old', name: 'Old', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'legacy', cardinalityMin: 0, cardinalityMax: null, isActive: false }],
      })
      await service.updateSlot('slot-old', { cardinalityMin: 1 }, SCOPE)
      expect(slots.find((s) => s.id === 'slot-old')?.cardinalityMin).toBe(1)
    })
  })

  describe('a group with mixed minimums (seed data written around V-SLOT-3)', () => {
    // "compute": web (min 1, sortOrder 0) and apps (min 0, sortOrder 1). Fiber
    // Home fills it only through apps. The group minimum comes from the first
    // slot in canonical order (web), whatever order the rows come back in.
    const web = { id: 'slot-web', name: 'Web', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'compute', cardinalityMin: 1, cardinalityMax: 1, sortOrder: 0, isActive: true }
    const apps = { id: 'slot-apps', name: 'Apps', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'compute', cardinalityMin: 0, cardinalityMax: 2, sortOrder: 1, isActive: true }
    const components = [
      { id: 'home-apps', offeringId: 'home', slotId: 'slot-apps', childOfferingId: 'vps', isActive: true },
      { id: 'pro-web', offeringId: 'pro', slotId: 'slot-web', childOfferingId: 'vps', isActive: true },
    ]

    it.each([
      ['web first', [web, apps]],
      ['apps first', [apps, web]],
    ])('refuses removing the group\'s last component of an active bundle (%s in the table)', async (_label, mixed) => {
      const { service } = setup({ slots: mixed.map((slot) => ({ ...slot })), components: components.map((c) => ({ ...c })) })
      expect(await ruleError(service.removeComponent('home-apps', SCOPE))).toMatchObject({ code: 'V-OFF-8' })
      expect(await service.requiredSlotGroupsWithoutComponents('spec-1', 'draft', SCOPE)).toEqual(['compute'])
    })

    it('ties on sortOrder fall back to createdAt, then id', async () => {
      const early = new Date('2026-01-01T00:00:00Z')
      const late = new Date('2026-02-01T00:00:00Z')
      const { service } = setup({
        slots: [
          { ...apps, sortOrder: 0, createdAt: early },
          { ...web, sortOrder: 0, createdAt: late },
        ],
        components: components.map((c) => ({ ...c })),
      })
      // apps (min 0) was created first, so the group is optional: removal is allowed.
      expect(await service.removeComponent('home-apps', SCOPE)).toBe(true)
    })
  })

  describe('deleting an offering that is a component', () => {
    it('refuses deleting the last component of a required group of an active bundle, naming the bundle and the group', async () => {
      const { service } = setup()
      const err = await ruleError(service.assertOfferingRemovalKeepsBundlesComplete({ id: 'fiber', name: 'Fiber 1G' }, SCOPE))
      expect(err).toMatchObject({ code: 'V-OFF-8', status: 400 })
      const { message, details, params } = err as { message: string; details: Array<{ message: string }>; params: unknown }
      expect(message).toBe(
        'V-OFF-8: Offering Fiber 1G is the last component of a required slot group of an active bundle offering: "access" of Fiber Home. Add another component to the group first, or set the bundle offering to draft, then delete it',
      )
      expect(details).toEqual([
        { rule: 'V-OFF-8', message: 'Fiber Home: no component left for "access"', params: { offeringName: 'Fiber Home', groups: ['access'] } },
      ])
      expect(params).toEqual({
        reason: 'offering_removal',
        offeringName: 'Fiber 1G',
        bundles: [{ name: 'Fiber Home', groups: ['access'] }],
      })
    })

    it('allows it when every group keeps a component, for optional groups, draft bundles and non-components', async () => {
      const { service, offerings } = setup()
      await expect(service.assertOfferingRemovalKeepsBundlesComplete({ id: 'fiber-pro', name: 'Fiber Pro 2G' }, SCOPE)).resolves.toBeUndefined()
      await expect(service.assertOfferingRemovalKeepsBundlesComplete({ id: 'tv', name: 'TV' }, SCOPE)).resolves.toBeUndefined()
      await expect(service.assertOfferingRemovalKeepsBundlesComplete({ id: 'nothing', name: 'Unused' }, SCOPE)).resolves.toBeUndefined()
      for (const offering of offerings) offering.lifecycleStatus = 'draft'
      await expect(service.assertOfferingRemovalKeepsBundlesComplete({ id: 'fiber', name: 'Fiber 1G' }, SCOPE)).resolves.toBeUndefined()
    })

    it('deleting the two children of a required group one after another refuses the second (a component behind a deleted child covers nothing)', async () => {
      // Only Fiber Pro is active: it fills "access" through fiber (slot-access)
      // and fiber-pro (slot-access-2). Before the fix the second delete passed,
      // because Pro's component behind the already deleted fiber-pro still counted.
      const { service, offerings } = setup()
      offerings.find((o) => o.id === 'home')!.lifecycleStatus = 'draft'

      expect(await service.softDeleteOffering('fiber-pro', SCOPE)).toBe(true)
      expect(offerings.find((o) => o.id === 'fiber-pro')?.deletedAt).toBeInstanceOf(Date)

      const err = await ruleError(service.softDeleteOffering('fiber', SCOPE))
      expect(err).toMatchObject({ code: 'V-OFF-8', status: 400 })
      expect((err as { params: unknown }).params).toEqual({
        reason: 'offering_removal',
        offeringName: 'Fiber 1G',
        bundles: [{ name: 'Fiber Pro', groups: ['access'] }],
      })
      expect(offerings.find((o) => o.id === 'fiber')?.deletedAt).toBeUndefined()
    })

    it('softDeleteOffering also deletes the components that point at the offering (none stays behind a deleted child)', async () => {
      const { service, components } = setup()
      expect(await service.softDeleteOffering('tv', SCOPE)).toBe(true)
      const behind = components.filter((c) => c.childOfferingId === 'tv')
      expect(behind.length).toBeGreaterThan(0)
      for (const component of behind) expect(component.deletedAt).toBeInstanceOf(Date)
      expect(components.filter((c) => c.childOfferingId !== 'tv').every((c) => !c.deletedAt)).toBe(true)
    })

    it('softDeleteOffering returns false for an unknown or already deleted offering', async () => {
      const { service } = setup()
      expect(await service.softDeleteOffering('nothing', SCOPE)).toBe(false)
      expect(await service.softDeleteOffering('tv', SCOPE)).toBe(true)
      expect(await service.softDeleteOffering('tv', SCOPE)).toBe(false)
    })
  })

  describe('a component whose child offering is deleted', () => {
    it('does not count for activation: a bundle whose only component points at a deleted child cannot become active', async () => {
      // Fiber Draft fills "access" only through fiber.
      const { service, offerings } = setup()
      await expect(service.assertBundleCanBeActive('spec-1', 'draft', SCOPE)).resolves.toBeUndefined()

      offerings.find((o) => o.id === 'fiber')!.deletedAt = new Date()
      expect(await ruleError(service.assertBundleCanBeActive('spec-1', 'draft', SCOPE))).toMatchObject({
        code: 'V-OFF-8',
        params: { reason: 'activation', groups: ['access'] },
      })
      expect(await service.validateBundleCompleteness('draft', SCOPE)).toEqual({
        valid: false,
        errors: ['Required slot group "access" has no components assigned'],
      })
    })

    it('does not count for a removal: removing the only live-backed component of a group is refused', async () => {
      // Fiber Pro: pro-access (fiber) and pro-access-2 (fiber-pro, deleted).
      const { service, offerings } = setup()
      offerings.find((o) => o.id === 'fiber-pro')!.deletedAt = new Date()
      expect(await ruleError(service.removeComponent('pro-access', SCOPE))).toMatchObject({ code: 'V-OFF-8' })
      expect(await service.removeComponent('pro-access-2', SCOPE)).toBe(true)
    })
  })

  describe('deleting a slot', () => {
    // "cpe": an optional first slot (min 0) and a required second one (min 1),
    // data written around V-SLOT-3. The group's minimum comes from its first
    // slot, so "cpe" is optional and the active bundles have no component in it.
    const cpeSlots = (): Row[] => [
      { id: 'slot-cpe-opt', name: 'CPE optional', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'cpe', cardinalityMin: 0, cardinalityMax: null, sortOrder: 10, isActive: true },
      { id: 'slot-cpe-req', name: 'CPE', specId: 'spec-1', targetSpecId: 'spec-t', componentGroup: 'cpe', cardinalityMin: 1, cardinalityMax: null, sortOrder: 11, isActive: true },
    ]

    it('refuses deleting the optional first slot when that makes the group required and uncovered on active bundles', async () => {
      const { em, service, slots } = setup({ slots: cpeSlots() })
      const err = await ruleError(service.deleteSlot('slot-cpe-opt', SCOPE))
      expect(err).toMatchObject({ code: 'V-OFF-8', status: 400 })
      const { message, details, params } = err as { message: string; details: unknown; params: unknown }
      expect(message).toBe(
        'V-OFF-8: Deleting slot CPE optional would leave required slot group "cpe" without a component on these active bundle offerings: Fiber Home, Fiber Pro. Add the components to those offerings first, or set them to draft',
      )
      expect(details).toEqual([
        { rule: 'V-OFF-8', message: 'Fiber Home: no component for "cpe"', params: { offeringName: 'Fiber Home', groups: ['cpe'] } },
        { rule: 'V-OFF-8', message: 'Fiber Pro: no component for "cpe"', params: { offeringName: 'Fiber Pro', groups: ['cpe'] } },
      ])
      expect(params).toEqual({ reason: 'slot_delete', slotName: 'CPE optional', groups: ['cpe'], offerings: ['Fiber Home', 'Fiber Pro'] })
      expect(slots.find((s) => s.id === 'slot-cpe-opt')?.deletedAt).toBeUndefined()
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('allows it for the required second slot, for draft-only specs, and when the bundles already fill the group', async () => {
      const first = setup({ slots: cpeSlots() })
      expect(await first.service.deleteSlot('slot-cpe-req', SCOPE)).toBe(true)

      const drafts = setup({ slots: cpeSlots() })
      for (const offering of drafts.offerings) offering.lifecycleStatus = 'draft'
      expect(await drafts.service.deleteSlot('slot-cpe-opt', SCOPE)).toBe(true)

      const filled = setup({
        slots: cpeSlots(),
        components: [
          { id: 'home-cpe', offeringId: 'home', slotId: 'slot-cpe-req', childOfferingId: 'ont', isActive: true },
          { id: 'pro-cpe', offeringId: 'pro', slotId: 'slot-cpe-req', childOfferingId: 'ont', isActive: true },
        ],
      })
      expect(await filled.service.deleteSlot('slot-cpe-opt', SCOPE)).toBe(true)
    })

    it('a slot that still has active components is refused with SLOT_HAS_COMPONENTS, naming components and bundles', async () => {
      const { service, slots } = setup()
      const err = await ruleError(service.deleteSlot('slot-access', SCOPE))
      expect(err).toMatchObject({
        code: 'SLOT_HAS_COMPONENTS',
        status: 400,
        params: {
          slotName: 'Access',
          componentCount: 3,
          childOfferingCount: 1,
          offeringCount: 3,
          offerings: ['Fiber Draft', 'Fiber Home', 'Fiber Pro'],
          components: ['Fiber 1G'],
        },
      })
      expect(slots.find((s) => s.id === 'slot-access')?.deletedAt).toBeUndefined()
    })

    it('components behind a deleted child or bundle offering do not hold the slot', async () => {
      // slot-access-2 holds only pro-access-2 (Fiber Pro -> Fiber Pro 2G).
      const deletedChild = setup()
      deletedChild.offerings.find((o) => o.id === 'fiber-pro')!.deletedAt = new Date()
      expect(await deletedChild.service.deleteSlot('slot-access-2', SCOPE)).toBe(true)

      // slot-extras holds only home-extras (Fiber Home -> TV).
      const deletedBundle = setup()
      deletedBundle.offerings.find((o) => o.id === 'home')!.deletedAt = new Date()
      expect(await deletedBundle.service.deleteSlot('slot-extras', SCOPE)).toBe(true)
    })
  })
})
