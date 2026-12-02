import { Migration20261202120000_cpq_orphaned_rows_cleanup as M } from '../../migrations/Migration20261202120000_cpq_orphaned_rows_cleanup'

function statements(direction: 'up' | 'down'): string[] {
  const out: string[] = []
  M.prototype[direction].call({ addSql: (statement: string) => out.push(statement) } as never)
  return out.map((statement) => statement.replace(/\s+/g, ' ').trim())
}

/** Target alias and parent alias of each `up` statement, in order. */
const SHAPE = [
  { target: 'cpq_offering_components', alias: 'c', parent: 'o' },
  { target: 'cpq_inventory_assets', alias: 'a', parent: 's' },
  { target: 'cpq_inventory_assets', alias: 'a', parent: 's' },
  { target: 'cpq_inventory_subscription_items', alias: 'i', parent: 's' },
] as const

describe('cpq orphaned rows clean-up migration (2026-12-02)', () => {
  const up = statements('up')

  it('runs four updates: components, assets by subscription, assets by item, items last', () => {
    expect(up).toHaveLength(4)
    up.forEach((statement, index) => {
      const { target, alias } = SHAPE[index]
      expect(statement.startsWith(`update "${target}" ${alias} `)).toBe(true)
    })
    expect(up[0]).toContain('from "cpq_product_offerings" o')
    expect(up[0]).toContain('c."child_offering_id" = o."id"')
    expect(up[1]).toContain('a."subscription_id" = s."id"')
    expect(up[2]).toContain('a."subscription_item_id" = i."id"')
    expect(up[2]).toContain('i."subscription_id" = s."id"')
    expect(up[3]).toContain('i."subscription_id" = s."id"')
  })

  it('gives each row its parent\'s deleted_at', () => {
    up.forEach((statement, index) => {
      expect(statement).toContain(`set "deleted_at" = ${SHAPE[index].parent}."deleted_at", "updated_at" = now()`)
    })
  })

  it('touches only live rows of the parent\'s tenant, behind a deleted parent', () => {
    up.forEach((statement, index) => {
      const { alias, parent } = SHAPE[index]
      // The asset-by-item statement reaches the subscription through the item.
      const tenantOf = index === 2 ? 'i' : parent
      expect(statement).toContain(`${alias}."organization_id" = ${tenantOf}."organization_id"`)
      expect(statement).toContain(`${alias}."tenant_id" = ${tenantOf}."tenant_id"`)
      expect(statement).toContain(`${alias}."deleted_at" is null`)
      expect(statement).toContain(`${parent}."deleted_at" is not null`)
    })
    expect(up[2]).toContain('i."organization_id" = s."organization_id"')
    expect(up[2]).toContain('i."tenant_id" = s."tenant_id"')
  })

  it('never takes an ARC-moved asset through its item, and follows live items only', () => {
    // An asset with its own subscription is taken only by statement 2, when
    // that subscription is deleted (matches deleteSubscription).
    expect(up[2]).toContain('a."subscription_id" is null')
    expect(up[2]).toContain('i."deleted_at" is null')
  })

  it('has a down() that emits nothing (irreversible)', () => {
    expect(statements('down')).toEqual([])
  })
})
