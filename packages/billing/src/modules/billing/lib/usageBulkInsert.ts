import type { EntityManager } from '@mikro-orm/postgresql'

/**
 * Set-based SQL for the bulk usage ingest (`billing.usage.bulk_create`,
 * perf spec 2026-12-08 Phase 4): one query for the `source_ref`s that already
 * exist and one multi-row insert, instead of a `findOne` + `flush` per record.
 *
 * Raw SQL on purpose: the rows never enter an identity map (lessons,
 * "MikroORM / Zod": a per-row loop must keep the EntityManager small), and the
 * insert needs `ON CONFLICT DO NOTHING` so a concurrent call that wins the
 * unique `(tenant_id, bill_account_id, source_ref)` race costs this call one
 * deduplicated row instead of the whole statement.
 */

export type UsageScope = { tenantId: string; organizationId: string }

/** Key of one idempotency pair: `bill_account_id|source_ref`. */
export function usageSourceRefKey(billAccountId: string, sourceRef: string): string {
  return `${billAccountId}|${sourceRef}`
}

/**
 * Ids of live (not deleted) usage rows for the given `(account, sourceRef)`
 * pairs, keyed by `usageSourceRefKey`. Same scope as `findBySourceRef`:
 * tenant + account + source ref. One query; the account and ref lists are
 * filtered back to the exact pairs in memory.
 */
export async function findExistingUsageSourceRefs(
  em: EntityManager,
  scope: UsageScope,
  pairs: Array<{ billAccountId: string; sourceRef: string }>,
): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  if (pairs.length === 0) return found
  const wanted = new Set(pairs.map((pair) => usageSourceRefKey(pair.billAccountId, pair.sourceRef)))
  const accountIds = Array.from(new Set(pairs.map((pair) => pair.billAccountId)))
  const sourceRefs = Array.from(new Set(pairs.map((pair) => pair.sourceRef)))
  const rows = (await em.execute(
    `SELECT id, bill_account_id, source_ref
       FROM billing_account_usage
      WHERE tenant_id = ?
        AND deleted_at IS NULL
        AND bill_account_id IN (${accountIds.map(() => '?').join(', ')})
        AND source_ref IN (${sourceRefs.map(() => '?').join(', ')})`,
    [scope.tenantId, ...accountIds, ...sourceRefs],
  )) as unknown as Array<{ id: string; bill_account_id: string; source_ref: string }>
  for (const row of rows ?? []) {
    const key = usageSourceRefKey(row.bill_account_id, row.source_ref)
    if (wanted.has(key)) found.set(key, row.id)
  }
  return found
}

/** One new usage row, already validated, with an app-generated id. */
export type UsageInsertRow = {
  id: string
  organizationId: string
  tenantId: string
  billAccountId: string
  uomCode: string
  /** numeric(18,4) as a string, like the single create (`quantity.toFixed(4)`). */
  quantity: string
  periodStart: Date
  periodEnd: Date
  lineDescription: string | null
  sourceRef: string | null
  createdAt: Date
  updatedAt: Date
}

const INSERT_COLUMNS = [
  'id',
  'organization_id',
  'tenant_id',
  'bill_account_id',
  'uom_code',
  'quantity',
  'period_start',
  'period_end',
  'line_description',
  'source_ref',
  'rated_in_bill_run_id',
  'is_active',
  'created_at',
  'updated_at',
] as const

/**
 * Inserts the rows in one statement and returns the ids actually written.
 * A row missing from the result lost a `source_ref` race (or, in theory, an id
 * collision); the caller resolves it.
 */
export async function insertUsageRows(em: EntityManager, rows: UsageInsertRow[]): Promise<Set<string>> {
  if (rows.length === 0) return new Set()
  const params: unknown[] = []
  const values = rows.map((row) => {
    params.push(
      row.id,
      row.organizationId,
      row.tenantId,
      row.billAccountId,
      row.uomCode,
      row.quantity,
      row.periodStart,
      row.periodEnd,
      row.lineDescription,
      row.sourceRef,
      row.createdAt,
      row.updatedAt,
    )
    return '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, true, ?, ?)'
  })
  const inserted = (await em.execute(
    `INSERT INTO billing_account_usage (${INSERT_COLUMNS.join(', ')})
     VALUES ${values.join(',\n            ')}
     ON CONFLICT DO NOTHING
     RETURNING id`,
    params,
  )) as unknown as Array<{ id: string }>
  return new Set((inserted ?? []).map((row) => row.id))
}
