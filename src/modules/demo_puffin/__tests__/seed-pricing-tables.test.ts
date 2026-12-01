/**
 * xd-186 G-PT-7: the engine ignores deleted and inactive pricing tables, so a
 * re-seed must revive a seeded table a demo user deleted or deactivated
 * (the code is unique across deleted rows too, so it cannot be re-created).
 */
import { CpqPricingTable, CpqPricingTableEntry } from '@dainamite/cpq/modules/cpq/data/entities'
import { seedPuffinPricingTables } from '../seeds/seeders/pricing-tables'

type TableRow = { id: string; code: string; deletedAt: Date | null; isActive: boolean }

function createEm(tables: Map<string, TableRow>) {
  return {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === CpqPricingTable) return tables.get(String(where.code)) ?? null
      if (entity === CpqPricingTableEntry) return { id: 'entry' } // entries already seeded
      return null
    }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: `new-${String(data.code)}`, ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
}

const SCOPE = { tenantId: 't', organizationId: 'o' }

describe('seedPuffinPricingTables re-seed', () => {
  it('revives a deleted or inactive seeded table instead of reusing it as-is', async () => {
    const deleted: TableRow = { id: 'compute', code: 'puffin_compute_pricing', deletedAt: new Date('2026-11-30T00:00:00Z'), isActive: true }
    const inactive: TableRow = { id: 'storage', code: 'puffin_block_storage_pricing', deletedAt: null, isActive: false }
    const tables = new Map<string, TableRow>()
    const em = createEm(tables)
    // Every table the seeder asks for exists; two of them are not live.
    em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === CpqPricingTableEntry) return { id: 'entry' }
      if (entity !== CpqPricingTable) return null
      const code = String(where.code)
      if (code === deleted.code) return deleted
      if (code === inactive.code) return inactive
      if (!tables.has(code)) tables.set(code, { id: code, code, deletedAt: null, isActive: true })
      return tables.get(code)!
    })

    await seedPuffinPricingTables(em as never, SCOPE as never)

    expect(deleted).toMatchObject({ deletedAt: null, isActive: true })
    expect(inactive).toMatchObject({ deletedAt: null, isActive: true })
    expect(em.create).not.toHaveBeenCalledWith(CpqPricingTable, expect.anything())
  })

  it('looks entries up among live rows only, so a deleted entry is re-created', async () => {
    const em = createEm(new Map())
    await seedPuffinPricingTables(em as never, SCOPE as never)
    const entryLookups = em.findOne.mock.calls.filter(([entity]) => entity === CpqPricingTableEntry)
    expect(entryLookups.length).toBeGreaterThan(0)
    for (const [, where] of entryLookups) expect(where).toMatchObject({ deletedAt: null })
  })
})
