import { Migration20261201100000_cpq_product_relationships_partial_unique as M } from '../../migrations/Migration20261201100000_cpq_product_relationships_partial_unique'
import snapshot from '../../migrations/.snapshot-open-mercato.json'

function sql(direction: 'up' | 'down'): string {
  const out: string[] = []
  M.prototype[direction].call({ addSql: (statement: string) => out.push(statement) } as never)
  return out.join('\n')
}

describe('cpq_product_relationships_unique migration (XD-187, 2026-12-01)', () => {
  it('replaces the full unique constraint with a partial unique index over live rows', () => {
    const up = sql('up')
    expect(up).toContain('drop constraint if exists "cpq_product_relationships_unique"')
    expect(up).toMatch(
      /create unique index if not exists "cpq_product_relationships_unique"[^;]*\("organization_id", "tenant_id", "source_spec_id", "target_spec_id", "relationship_type"\) where "deleted_at" is null/,
    )
  })

  it('dedupes before restoring the full constraint on rollback', () => {
    const down = sql('down')
    expect(down.indexOf('drop index if exists "cpq_product_relationships_unique"')).toBeGreaterThanOrEqual(0)
    expect(down.indexOf('delete from "cpq_product_relationships"')).toBeLessThan(
      down.indexOf('add constraint "cpq_product_relationships_unique"'),
    )
  })

  it('the module snapshot holds the partial index in its expression form', () => {
    const table = (snapshot as { tables: Array<{ name: string; indexes: Array<Record<string, unknown>> }> }).tables.find(
      (t) => t.name === 'cpq_product_relationships',
    )
    const index = table?.indexes.find((i) => i.keyName === 'cpq_product_relationships_unique')
    expect(index).toMatchObject({ unique: false, constraint: false })
    expect(String(index?.expression)).toMatch(/CREATE UNIQUE INDEX "cpq_product_relationships_unique"[^]*WHERE "deleted_at" IS NULL/)
  })
})
