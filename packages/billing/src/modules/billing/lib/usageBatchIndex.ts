import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { decryptIndexDocForSearch, encryptIndexDocForStorage } from '@open-mercato/shared/lib/encryption/indexDoc'
import { upsertIndexBatch } from '@open-mercato/core/modules/query_index/lib/batch'
import { applyCoverageAdjustments, createCoverageAdjustments } from '@open-mercato/core/modules/query_index/lib/coverage'
import { billingEntityIds } from '../data/entityIds'
import type { UsageScope } from './usageBulkInsert'

/** The Kysely handle the framework's batch writer takes. */
type IndexDb = Parameters<typeof upsertIndexBatch>[0]

const logger = createLogger('billing')

/**
 * The per-record CRUD path also asks for a tenant-wide coverage refresh, at
 * most once per 5 minutes per entity and tenant (`shouldTriggerCoverageRefresh`
 * in the framework's data engine); the batch path does the same.
 */
const COVERAGE_REFRESH_INTERVAL_MS = 5 * 60 * 1000
const lastCoverageRefresh = new Map<string, number>()

function coverageRefreshDue(entityType: string, tenantId: string, now = Date.now()): boolean {
  const key = `${entityType}|${tenantId}`
  if (now - (lastCoverageRefresh.get(key) ?? 0) < COVERAGE_REFRESH_INTERVAL_MS) return false
  lastCoverageRefresh.set(key, now)
  return true
}

type EventBus = {
  emitEvent: (event: string, payload: unknown, options?: Record<string, unknown>) => Promise<unknown>
}

/**
 * Query index for the usage rows one bulk call created (perf spec
 * 2026-12-08, Phase 10).
 *
 * The CRUD path indexes one record per `query_index.upsert_one` event: about
 * 14 statements a record (scope read, row read, custom fields, index row,
 * translations, search tokens, coverage). Here the whole call goes through the
 * framework's batch writer, the one its reindexer uses: one read of the rows,
 * one of their custom fields, one multi-row index upsert, batched search
 * tokens, one coverage adjustment. The follow-up events of `upsert_one`
 * (`query_index.vectorize_one`, `search.index_record`) are still emitted per
 * record.
 *
 * Returns the ids it could not index; the caller sends those through the
 * per-record path. Never throws: a failure here must not fail the ingest.
 */
export async function indexUsageBatch(
  em: EntityManager,
  container: AwilixContainer,
  scope: UsageScope,
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length === 0) return []
  const entityType = billingEntityIds.usage
  try {
    const db = (em as unknown as { getKysely: () => IndexDb }).getKysely()
    const rows = (await db
      .selectFrom('billing_account_usage')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .where('organization_id', '=', scope.organizationId)
      .where('id', 'in', [...ids])
      .execute()) as Array<{ id: string } & Record<string, unknown>>
    const encryption = resolveTenantEncryptionService(em as never)
    const dekCache = new Map<string | null, string | null>()
    const result = await upsertIndexBatch(
      db,
      entityType,
      rows,
      { tenantId: scope.tenantId, orgId: scope.organizationId },
      {
        encryptDoc: (target, doc, docScope) => encryptIndexDocForStorage(target, doc, docScope, encryption),
        decryptDoc: (target, doc, docScope) => decryptIndexDocForSearch(target, doc, docScope, encryption, dekCache),
      },
    )
    const failed = new Set(result.failedRecordIds)
    const found = new Set(rows.map((row) => String(row.id)))
    const written = rows.map((row) => String(row.id)).filter((id) => !failed.has(id))
    // The rows are indexed from here on: a later failure must not send them
    // through the per-record path again (it would count them twice).
    try {
      const adjustments = createCoverageAdjustments({
        entityType,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        baseDelta: written.length,
        indexDelta: written.length,
      })
      if (adjustments.length) await applyCoverageAdjustments(em as never, adjustments)
    } catch (err) {
      logger.warn('Query index coverage of bulk usage not adjusted', { tenantId: scope.tenantId, records: written.length, err })
    }
    await emitIndexedEvents(container, entityType, scope, written)
    return ids.filter((id) => failed.has(id) || !found.has(id))
  } catch (err) {
    logger.error('Batch query index of usage failed; indexing record by record', {
      tenantId: scope.tenantId,
      records: ids.length,
      err,
    })
    return [...ids]
  }
}

/** What `query_index.upsert_one` emits after it wrote a record. */
async function emitIndexedEvents(
  container: AwilixContainer,
  entityType: string,
  scope: UsageScope,
  recordIds: readonly string[],
): Promise<void> {
  let bus: EventBus | null = null
  try {
    bus = container.resolve('eventBus') as EventBus
  } catch {
    return
  }
  for (const recordId of recordIds) {
    const eventScope = { entityType, recordId, organizationId: scope.organizationId, tenantId: scope.tenantId }
    await bus.emitEvent('query_index.vectorize_one', eventScope).catch(() => undefined)
    await bus
      .emitEvent('search.index_record', { entityId: entityType, recordId, organizationId: scope.organizationId, tenantId: scope.tenantId })
      .catch(() => undefined)
  }
  if (recordIds.length > 0 && coverageRefreshDue(entityType, scope.tenantId)) {
    void bus
      .emitEvent('query_index.coverage.refresh', { entityType, tenantId: scope.tenantId, organizationId: null, delayMs: 0 })
      .catch(() => undefined)
  }
}
