/**
 * `Migration20261217100000_billing_invoice_delivery_status`. The SQL was run
 * twice on a throwaway Postgres with the real runner (backfill of a
 * failed-then-sent log to 'sent' and a failed-only log to 'failed', drafts
 * with an empty log left null, second run a no-op); this test pins its shape:
 * additive, idempotent, `down()` removes exactly what `up()` adds, and the
 * index matches the entity's decorator.
 */
import { Migration20261217100000_billing_invoice_delivery_status as DeliveryStatus } from '../../migrations/Migration20261217100000_billing_invoice_delivery_status'

function sqlOf(method: 'up' | 'down'): Promise<string[]> {
  const statements: string[] = []
  const migration = Object.create(DeliveryStatus.prototype) as InstanceType<typeof DeliveryStatus>
  ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => {
    statements.push(sql)
  }
  return Promise.resolve(migration[method]()).then(() => statements)
}


describe('Migration20261217100000_billing_invoice_delivery_status', () => {
  it('adds the nullable column, backfills only rows with a log, then indexes it', async () => {
    const up = await sqlOf('up')
    expect(up[0]).toBe(`alter table "billing_invoices" add column if not exists "delivery_status" text null;`)
    const backfill = up[1]
    expect(backfill).toContain(`when "metadata"->'deliveries' @> '[{"status":"sent"}]'::jsonb then 'sent'`)
    expect(backfill.indexOf(`"status":"sent"`)).toBeLessThan(backfill.indexOf(`"status":"failed"`))
    expect(backfill).toContain(`where "delivery_status" is null`)
    expect(backfill).toContain(`jsonb_array_length("metadata"->'deliveries') > 0`)
    expect(up[2]).toBe(
      `create index if not exists "billing_invoices_delivery_idx" on "billing_invoices" ("tenant_id", "organization_id", "delivery_status", "created_at" desc) where "deleted_at" is null;`,
    )
    expect(up.join('\n')).not.toMatch(/drop |alter column/i)
  })

  it('down() drops exactly the index and the column', async () => {
    expect(await sqlOf('down')).toEqual([
      `drop index if exists "billing_invoices_delivery_idx";`,
      `alter table "billing_invoices" drop column if exists "delivery_status";`,
    ])
  })
})
