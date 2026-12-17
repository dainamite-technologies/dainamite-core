/**
 * `Migration20261208000000_billing_performance` (perf spec 2026-12-08,
 * Phases 3b and 6). The SQL itself was applied and EXPLAIN-checked on the
 * 100k-account perf database; this test pins its shape: additive, idempotent
 * (`if not exists`), and `down()` removes exactly what `up()` adds.
 */
import { Migration20261208000000_billing_performance as BillingPerformance } from '../../migrations/Migration20261208000000_billing_performance'

function sqlOf(method: 'up' | 'down'): Promise<string[]> {
  const statements: string[] = []
  const migration = Object.create(BillingPerformance.prototype) as InstanceType<typeof BillingPerformance>
  ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => {
    statements.push(sql)
  }
  return Promise.resolve(migration[method]()).then(() => statements)
}

const INDEXES = [
  'billing_invoices_created_idx',
  'billing_invoices_number_trgm_idx',
  'billing_payments_received_idx',
  'billing_accounts_name_trgm_idx',
]

describe('Migration20261208000000_billing_performance', () => {
  it('adds the import job columns with a completed default for existing rows', async () => {
    const up = (await sqlOf('up')).join('\n')
    expect(up).toContain(`add column if not exists "status" text not null default 'completed'`)
    for (const column of ['error_message', 'source_content', 'progress_job_id']) {
      expect(up).toContain(`add column if not exists "${column}"`)
    }
    expect(up).not.toMatch(/drop |alter column/i)
  })

  it('creates the list and search indexes idempotently, after making sure pg_trgm exists', async () => {
    const up = await sqlOf('up')
    const trgm = up.findIndex((sql) => sql.includes('pg_trgm'))
    for (const index of INDEXES) {
      const at = up.findIndex((sql) => sql.includes(`create index if not exists "${index}"`))
      expect(at).toBeGreaterThan(-1)
      if (index.endsWith('_trgm_idx')) expect(at).toBeGreaterThan(trgm)
    }
    expect(up.join('\n')).toContain('("tenant_id", "organization_id", "received_at" desc, "created_at" desc) where "deleted_at" is null')
  })

  it('down() drops exactly the indexes and columns up() adds', async () => {
    const down = (await sqlOf('down')).join('\n')
    for (const index of INDEXES) expect(down).toContain(`drop index if exists "${index}"`)
    for (const column of ['status', 'error_message', 'source_content', 'progress_job_id']) {
      expect(down).toContain(`drop column if exists "${column}"`)
    }
  })
})
