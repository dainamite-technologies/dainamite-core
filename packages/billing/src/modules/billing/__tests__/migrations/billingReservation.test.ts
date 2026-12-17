/**
 * `Migration20261210020000_billing_reservation` (spec 2026-12-10, Phase 3,
 * UC-B2): additive, idempotent (`if not exists`), one open reservation per
 * account, and `down()` removes exactly what `up()` adds.
 */
import { Migration20261210020000_billing_reservation as BillingReservation } from '../../migrations/Migration20261210020000_billing_reservation'
import { features } from '../../acl'
import setup from '../../setup'

function sqlOf(method: 'up' | 'down'): Promise<string[]> {
  const statements: string[] = []
  const migration = Object.create(BillingReservation.prototype) as InstanceType<typeof BillingReservation>
  ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => {
    statements.push(sql)
  }
  return Promise.resolve(migration[method]()).then(() => statements)
}

describe('Migration20261210020000_billing_reservation', () => {
  it('adds the funding mode with an off default, so every organization keeps today\'s behavior', async () => {
    const up = (await sqlOf('up')).join('\n')
    expect(up).toContain(`add column if not exists "prepaid_funding_mode" text not null default 'off'`)
  })

  it('creates the reservation table with one open row per account at most', async () => {
    const up = (await sqlOf('up')).join('\n')
    expect(up).toContain('create table if not exists "billing_account_reservations"')
    for (const column of ['requirement', 'reserved', 'settled_amount', 'released_amount']) {
      expect(up).toContain(`"${column}" numeric(18, 4) not null default 0`)
    }
    expect(up).toContain(`"increases" jsonb not null default '[]'::jsonb`)
    expect(up).toContain(
      `create unique index if not exists "billing_account_reservations_open_uq" on "billing_account_reservations" ("tenant_id", "bill_account_id") where "status" = 'open'`,
    )
  })

  it('never drops or rewrites existing data on the way up', async () => {
    for (const sql of await sqlOf('up')) {
      expect(sql).not.toMatch(/\bdrop\b|\bupdate\b|\bdelete\b/i)
    }
  })

  it('down removes the table and the column', async () => {
    const down = (await sqlOf('down')).join('\n')
    expect(down).toContain('drop table if exists "billing_account_reservations"')
    expect(down).toContain('drop column if exists "prepaid_funding_mode"')
  })
})

describe('funded prepaid ACL (spec 2026-12-10, section 6)', () => {
  it('declares billing.funding.view and billing.funding.manage', () => {
    const ids = features.map((feature) => feature.id)
    expect(ids).toContain('billing.funding.view')
    expect(ids).toContain('billing.funding.manage')
  })

  it('grants funding.view where balance.view is granted, and manage only to the full roles', () => {
    expect(setup.defaultRoleFeatures?.billing_finance_user).toContain('billing.funding.view')
    expect(setup.defaultRoleFeatures?.billing_finance_user).not.toContain('billing.funding.manage')
    expect(setup.defaultRoleFeatures?.billing_admin).toEqual(expect.arrayContaining(['billing.funding.view', 'billing.funding.manage']))
    expect(setup.defaultRoleFeatures?.admin).toEqual(['billing.*'])
  })
})
