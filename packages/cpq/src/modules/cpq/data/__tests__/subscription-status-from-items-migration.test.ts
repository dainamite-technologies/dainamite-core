import { Migration20261230100000_cpq_subscription_status_from_items as M } from '../../migrations/Migration20261230100000_cpq_subscription_status_from_items'

function statements(direction: 'up' | 'down'): string[] {
  const out: string[] = []
  M.prototype[direction].call({ addSql: (statement: string) => out.push(statement) } as never)
  return out.map((statement) => statement.replace(/\s+/g, ' ').trim())
}

describe('cpq subscription status from items migration (2026-12-30)', () => {
  const [up, ...rest] = statements('up')

  it('is one update of the subscriptions, and down keeps the data', () => {
    expect(rest).toEqual([])
    expect(up).toContain('update "cpq_inventory_subscriptions" s')
    expect(statements('down')).toEqual([])
  })

  it('takes the most running status: active, grace, suspended, paused', () => {
    expect(up).toContain(
      "case when bool_or(c.\"status\" = 'active') then 'active' when bool_or(c.\"status\" = 'grace') then 'grace' when bool_or(c.\"status\" = 'suspended') then 'suspended' else 'paused' end",
    )
  })

  it('joins items, parents and subscriptions within one tenant and organization', () => {
    for (const [left, right] of [['p', 'i'], ['c', 'r'], ['s', 'p']]) {
      expect(up).toContain(`${left}."organization_id" = ${right}."organization_id"`)
      expect(up).toContain(`${left}."tenant_id" = ${right}."tenant_id"`)
    }
  })

  it('changes only live active and grace subscriptions without a running item, once', () => {
    expect(up).toContain('i."deleted_at" is null')
    expect(up).toContain('s."deleted_at" is null')
    expect(up).toContain("s.\"status\" in ('active', 'grace')")
    expect(up).toContain("where r.\"status\" <> 'active'")
    expect(up).toContain('s."status" <> p."status"')
  })
})
