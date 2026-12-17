import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import {
  ensureOrganizationScope,
  ensureTenantScope,
} from '@open-mercato/shared/lib/commands/scope'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY, type CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { BillingAccount, BillingAccountUsage } from '../data/entities'
import { billingEntityIds } from '../data/entityIds'
import { findBySourceRef } from '../lib/idempotency'
import {
  billingUsageBulkCreateSchema,
  billingUsageCreateSchema,
  billingUsageRecordSchema,
  type BillingUsageBulkCreateInput,
  type BillingUsageCreateInput,
  type BillingUsageRecordInput,
} from '../data/validators'
import {
  consumePrepaidUsage,
  type PrepaidConsumeResult,
} from '../lib/prepaidConsume'
import { BILLING_CACHE_RESOURCES, invalidateBillingListCache } from '../lib/crudListCache'
import { emitBillingEvent, type BillingEventId } from '../events'
import {
  findExistingUsageSourceRefs,
  insertUsageRows,
  usageSourceRefKey,
  type UsageInsertRow,
  type UsageScope,
} from '../lib/usageBulkInsert'
import { indexUsageBatch } from '../lib/usageBatchIndex'

const logger = createLogger('billing')

/**
 * Usage ingest — append-only.
 *
 * Usage records are immutable once persisted. The Bill Run engine
 * (Phase 2) writes `rated_in_bill_run_id` on them but the data itself
 * never changes. There is therefore no update or delete command — if
 * an external system mis-aggregates and needs to "correct" a record,
 * they POST a compensating record (negative quantity is not allowed
 * by the validator; the connector posts a `one_time` Billing Item
 * credit instead, which is the spec's discount/refund model).
 *
 * Create is idempotent via `source_ref` — same shape as items.
 */

const usageIndexer = { entityType: billingEntityIds.usage } as const
const usageEvents = { module: 'billing', entity: 'usage', persistent: true } as const
/**
 * `billing.usage.created` of a bulk call, whose rows `indexUsageBatch` indexes:
 * the payload carries the framework's "index managed" mark, as a CRUD event
 * with an indexer does, so the query index CRUD bridge does not index each
 * record again.
 */
const batchIndexedUsageEvents: CrudEventsConfig = {
  module: 'billing',
  entity: 'usage',
  persistent: true,
  buildPayload: (ctx) =>
    Object.defineProperty(
      { id: ctx.identifiers.id, organizationId: ctx.identifiers.organizationId, tenantId: ctx.identifiers.tenantId },
      CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY,
      { value: true, enumerable: false },
    ),
}

function getEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

function getDataEngine(ctx: CommandRuntimeContext): DataEngine {
  return ctx.container.resolve('dataEngine') as DataEngine
}

export type CreateUsageResult = {
  id: string
  deduplicated: boolean
  // Prepaid-only extras (SPEC-002) — present only for prepaid accounts.
  ratedAmount?: string
  currencyCode?: string
  balance?: string
  balanceStatus?: PrepaidConsumeResult['balanceStatus']
  creditStatus?: PrepaidConsumeResult['creditStatus']
  tierBreakdown?: PrepaidConsumeResult['tierBreakdown']
  warning?: string | null
}

const createUsageCommand: CommandHandler<BillingUsageCreateInput, CreateUsageResult> = {
  id: 'billing.usage.create',

  async execute(rawInput, ctx) {
    const parsed = billingUsageCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = getEm(ctx)
    const account = await em.findOne(BillingAccount, {
      id: parsed.billAccountId,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      deletedAt: null,
    })
    if (!account) {
      throw new CrudHttpError(404, { error: 'Billing account not found' })
    }

    // ─── Prepaid: rate + atomic debit + balance, all in one tx ────
    if (account.billingMode === 'prepaid') {
      return executePrepaidConsume(ctx, em, account, parsed)
    }

    if (parsed.sourceRef) {
      const existing = await findBySourceRef(em, BillingAccountUsage, {
        tenantId: parsed.tenantId,
        billAccountId: parsed.billAccountId,
        sourceRef: parsed.sourceRef,
      })
      if (existing) {
        return { id: existing.id, deduplicated: true }
      }
    }

    const now = new Date()
    const entity = em.create(BillingAccountUsage, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      billAccountId: parsed.billAccountId,
      uomCode: parsed.uomCode,
      // numeric(18,4) — MikroORM stores numeric columns as string in app
      // code. JSON arrives as number; coerce here so the persisted shape
      // matches what later reads expect.
      quantity: parsed.quantity.toFixed(4),
      periodStart: parsed.periodStart,
      periodEnd: parsed.periodEnd,
      lineDescription: parsed.lineDescription ?? null,
      sourceRef: parsed.sourceRef ?? null,
      ratedInBillRunId: null,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(entity)
    await em.flush()

    await emitCrudSideEffects({
      dataEngine: getDataEngine(ctx),
      action: 'created',
      entity,
      identifiers: {
        id: entity.id,
        tenantId: entity.tenantId,
        organizationId: entity.organizationId,
      },
      indexer: usageIndexer,
      events: usageEvents,
    })
    await invalidateBillingListCache(
      ctx.container,
      BILLING_CACHE_RESOURCES.usage,
      [{ id: entity.id, tenantId: entity.tenantId, organizationId: entity.organizationId }],
      'usage.create',
    )

    return { id: entity.id, deduplicated: false }
  },
}

/**
 * Prepaid consume: rate + atomic debit + balance + transaction in one DB
 * transaction, then index + emit domain events AFTER the commit.
 */
async function executePrepaidConsume(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  account: BillingAccount,
  parsed: BillingUsageCreateInput,
  options: { invalidateCache?: boolean } = {},
): Promise<CreateUsageResult> {
  const input = {
    organizationId: parsed.organizationId,
    tenantId: parsed.tenantId,
    billAccountId: parsed.billAccountId,
    uomCode: parsed.uomCode,
    quantity: parsed.quantity,
    periodStart: parsed.periodStart,
    periodEnd: parsed.periodEnd,
    lineDescription: parsed.lineDescription ?? null,
    sourceRef: parsed.sourceRef ?? null,
  }

  let outcome
  try {
    outcome = await em.transactional(async (tem) =>
      consumePrepaidUsage(tem as EntityManager, account, input),
    )
  } catch (err) {
    // Concurrency: a simultaneous upload with the same sourceRef won the
    // unique-constraint race and committed first, so our tx rolled back (no
    // double-debit). Retry once on a fresh em — the dedup pre-check now finds
    // the winner's record and returns its balance_after (idempotent 200).
    if (parsed.sourceRef && err instanceof UniqueConstraintViolationException) {
      outcome = await em.fork().transactional(async (tem) =>
        consumePrepaidUsage(tem as EntityManager, account, input),
      )
    } else {
      throw err
    }
  }

  // Index the new usage record (parity with the postpaid path) — only when a
  // fresh record was actually written (a dedup hit re-reads the prior one).
  if (!outcome.result.deduplicated) {
    const usage = await em.findOne(BillingAccountUsage, {
      id: outcome.result.id,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
    })
    if (usage) {
      await emitCrudSideEffects({
        dataEngine: getDataEngine(ctx),
        action: 'created',
        entity: usage,
        identifiers: {
          id: usage.id,
          tenantId: usage.tenantId,
          organizationId: usage.organizationId,
        },
        indexer: usageIndexer,
        events: usageEvents,
      })
    }
    // The consume also wrote a prepaid ledger row: both lists go. The bulk
    // command clears them once per call instead (`invalidateCache: false`).
    if (options.invalidateCache !== false) {
      await invalidateBillingListCache(
        ctx.container,
        [BILLING_CACHE_RESOURCES.usage, BILLING_CACHE_RESOURCES.transaction],
        [{ id: outcome.result.id, tenantId: parsed.tenantId, organizationId: parsed.organizationId }],
        'usage.consume',
      )
    }
  }

  // Domain events fire AFTER the DB commit (consistent with the post command).
  // `billing.usage.rated` fires on EVERY upload — emit it ephemerally (a live
  // signal, excluded from triggers) so the high-throughput consume path does
  // not write a queue row per call. The meaningful crossing events
  // (low/exhausted/credit) stay persistent so async consumers never miss them.
  for (const ev of outcome.events) {
    const persistent = ev.id !== 'billing.usage.rated'
    await emitBillingEvent(ev.id as BillingEventId, ev.payload, { persistent })
  }

  const r = outcome.result
  return {
    id: r.id,
    deduplicated: r.deduplicated,
    ratedAmount: r.ratedAmount,
    currencyCode: r.currencyCode,
    balance: r.balance,
    balanceStatus: r.balanceStatus,
    creditStatus: r.creditStatus,
    tierBreakdown: r.tierBreakdown,
    warning: r.warning,
  }
}

// ─── Bulk create (perf spec 2026-12-08, Phase 4) ─────────────────

export type BulkUsageRecordError = {
  /** `billing.usage.invalid` | `billing.usage.account_not_found` | `billing.usage.source_ref_conflict` | `billing.usage.insert_failed` | a prepaid consume error code | `billing.usage.failed` */
  code: string
  message: string
}

/** One entry of the bulk response, at the record's input position. */
export type BulkUsageRecordResult = {
  index: number
  id: string | null
  deduplicated: boolean
  error?: BulkUsageRecordError
  // Prepaid accounts only (as the single create; no tier breakdown in bulk).
  ratedAmount?: string
  currencyCode?: string
  balance?: string
  balanceStatus?: PrepaidConsumeResult['balanceStatus']
  creditStatus?: PrepaidConsumeResult['creditStatus']
  warning?: string | null
}

export type BulkCreateUsageResult = {
  created: number
  deduplicated: number
  failed: number
  results: BulkUsageRecordResult[]
}

type BulkEntry = { index: number; record: BillingUsageRecordInput }

function failedResult(index: number, code: string, message: string): BulkUsageRecordResult {
  return { index, id: null, deduplicated: false, error: { code, message } }
}

function describeIssues(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): string {
  return issues
    .slice(0, 5)
    .map((issue) => `${issue.path.map(String).join('.') || 'record'}: ${issue.message}`)
    .join('; ')
}

/** Accounts of the call in one query: scoped, not deleted, kept out of the identity map. */
async function loadBulkAccounts(
  em: EntityManager,
  scope: UsageScope,
  accountIds: string[],
): Promise<Map<string, BillingAccount>> {
  if (accountIds.length === 0) return new Map()
  const accounts = await em.find(
    BillingAccount,
    { id: { $in: accountIds }, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { disableIdentityMap: true },
  )
  return new Map(accounts.map((account) => [account.id, account]))
}

/**
 * Postpaid records: one existing-`sourceRef` query, in-call dedupe in memory,
 * one multi-row insert (`ON CONFLICT DO NOTHING`), one batch write to the query
 * index (`indexUsageBatch`; a row it could not index falls back to the
 * per-record upsert), and the persistent `billing.usage.created` per created
 * record, queued on the data engine (the command bus flushes them once after
 * the command).
 * Returns how many records were created.
 */
async function createPostpaidUsage(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  scope: UsageScope,
  entries: BulkEntry[],
  results: BulkUsageRecordResult[],
): Promise<number> {
  if (entries.length === 0) return 0
  const existing = await findExistingUsageSourceRefs(
    em,
    scope,
    entries.flatMap(({ record }) =>
      record.sourceRef ? [{ billAccountId: record.billAccountId, sourceRef: record.sourceRef }] : [],
    ),
  )

  const now = new Date()
  const rows: UsageInsertRow[] = []
  const rowIndex = new Map<string, number>()
  const firstInCall = new Map<string, UsageInsertRow>()
  const repeatsInCall: Array<{ index: number; first: UsageInsertRow }> = []
  for (const { index, record } of entries) {
    const key = record.sourceRef ? usageSourceRefKey(record.billAccountId, record.sourceRef) : null
    if (key) {
      const existingId = existing.get(key)
      if (existingId) {
        results[index] = { index, id: existingId, deduplicated: true }
        continue
      }
      const first = firstInCall.get(key)
      if (first) {
        repeatsInCall.push({ index, first })
        continue
      }
    }
    const row: UsageInsertRow = {
      id: randomUUID(),
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      billAccountId: record.billAccountId,
      uomCode: record.uomCode,
      quantity: record.quantity.toFixed(4),
      periodStart: record.periodStart,
      periodEnd: record.periodEnd,
      lineDescription: record.lineDescription ?? null,
      sourceRef: record.sourceRef ?? null,
      createdAt: now,
      updatedAt: now,
    }
    rows.push(row)
    rowIndex.set(row.id, index)
    if (key) firstInCall.set(key, row)
  }

  let insertedIds: Set<string>
  try {
    insertedIds = await insertUsageRows(em, rows)
  } catch (err) {
    logger.error('Bulk usage insert failed', { tenantId: scope.tenantId, rows: rows.length, err })
    const message = 'The usage records could not be saved'
    for (const row of rows) {
      const index = rowIndex.get(row.id)!
      results[index] = failedResult(index, 'billing.usage.insert_failed', message)
    }
    for (const { index } of repeatsInCall) results[index] = failedResult(index, 'billing.usage.insert_failed', message)
    return 0
  }

  // Rows the insert skipped lost a `source_ref` race to a concurrent call:
  // report the winner's id, like the single create's dedupe hit.
  const skipped = rows.filter((row) => !insertedIds.has(row.id))
  const winners = await findExistingUsageSourceRefs(
    em,
    scope,
    skipped.flatMap((row) => (row.sourceRef ? [{ billAccountId: row.billAccountId, sourceRef: row.sourceRef }] : [])),
  )
  const finalIdByRow = new Map<string, string | null>()
  const dataEngine = getDataEngine(ctx)
  let created = 0
  for (const row of rows) {
    const index = rowIndex.get(row.id)!
    if (insertedIds.has(row.id)) {
      created += 1
      finalIdByRow.set(row.id, row.id)
      results[index] = { index, id: row.id, deduplicated: false }
      await emitCrudSideEffects({
        dataEngine,
        action: 'created',
        entity: { ...row, ratedInBillRunId: null, isActive: true, deletedAt: null },
        identifiers: { id: row.id, tenantId: row.tenantId, organizationId: row.organizationId },
        events: batchIndexedUsageEvents,
      })
      continue
    }
    const winnerId = row.sourceRef ? winners.get(usageSourceRefKey(row.billAccountId, row.sourceRef)) : undefined
    finalIdByRow.set(row.id, winnerId ?? null)
    results[index] = winnerId
      ? { index, id: winnerId, deduplicated: true }
      : failedResult(index, 'billing.usage.source_ref_conflict', 'A deleted usage record of this account already uses this sourceRef')
  }
  // One batch write to the query index for the rows created; a row it could
  // not index goes through the per-record path.
  const notIndexed = await indexUsageBatch(em, ctx.container, scope, [...insertedIds])
  const rowById = new Map(rows.map((row) => [row.id, row]))
  for (const id of notIndexed) {
    const row = rowById.get(id)
    if (!row) continue
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: { ...row, ratedInBillRunId: null, isActive: true, deletedAt: null },
      identifiers: { id: row.id, tenantId: row.tenantId, organizationId: row.organizationId },
      indexer: usageIndexer,
    })
  }
  for (const { index, first } of repeatsInCall) {
    const id = finalIdByRow.get(first.id) ?? null
    results[index] = id
      ? { index, id, deduplicated: true }
      : failedResult(index, 'billing.usage.source_ref_conflict', 'A deleted usage record of this account already uses this sourceRef')
  }
  return created
}

/**
 * `billing.usage.bulk_create`: 1 to 1,000 usage records in one call.
 *
 * Each record is validated by the single-record schema and gets its own
 * result in input order `{ index, id, deduplicated, error? }`; a bad record
 * never stops the others. Postpaid records are written set-based
 * (`createPostpaidUsage`); prepaid records go one by one, in input order,
 * through the same atomic consume as the single create, each on a fresh
 * EntityManager fork so 1,000 records do not grow one identity map. The usage
 * list cache (and the transactions list when a prepaid record was consumed)
 * is cleared once per call.
 */
const bulkCreateUsageCommand: CommandHandler<BillingUsageBulkCreateInput, BulkCreateUsageResult> = {
  id: 'billing.usage.bulk_create',

  async execute(rawInput, ctx) {
    const parsed = billingUsageBulkCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const scope: UsageScope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }

    const results: BulkUsageRecordResult[] = new Array(parsed.records.length)
    const valid: BulkEntry[] = []
    parsed.records.forEach((raw, index) => {
      const record = billingUsageRecordSchema.safeParse(raw)
      if (record.success) valid.push({ index, record: record.data })
      else results[index] = failedResult(index, 'billing.usage.invalid', describeIssues(record.error.issues))
    })

    const em = getEm(ctx)
    const accounts = await loadBulkAccounts(
      em,
      scope,
      Array.from(new Set(valid.map(({ record }) => record.billAccountId))),
    )
    const postpaid: BulkEntry[] = []
    const prepaid: Array<BulkEntry & { account: BillingAccount }> = []
    for (const entry of valid) {
      const account = accounts.get(entry.record.billAccountId)
      if (!account) {
        results[entry.index] = failedResult(entry.index, 'billing.usage.account_not_found', 'Billing account not found')
      } else if (account.billingMode === 'prepaid') {
        prepaid.push({ ...entry, account })
      } else {
        postpaid.push(entry)
      }
    }

    let created = await createPostpaidUsage(ctx, em, scope, postpaid, results)

    let consumedPrepaid = false
    for (const { index, record, account } of prepaid) {
      try {
        const result = await executePrepaidConsume(
          ctx,
          getEm(ctx),
          account,
          { ...scope, ...record },
          { invalidateCache: false },
        )
        if (!result.deduplicated) {
          created += 1
          consumedPrepaid = true
        }
        results[index] = {
          index,
          id: result.id,
          deduplicated: result.deduplicated,
          ratedAmount: result.ratedAmount,
          currencyCode: result.currencyCode,
          balance: result.balance,
          balanceStatus: result.balanceStatus,
          creditStatus: result.creditStatus,
          warning: result.warning ?? null,
        }
      } catch (err) {
        if (isCrudHttpError(err)) {
          const body = err.body as { code?: unknown; error?: unknown }
          results[index] = failedResult(
            index,
            typeof body.code === 'string' ? body.code : 'billing.usage.failed',
            typeof body.error === 'string' ? body.error : 'The usage record could not be saved',
          )
        } else {
          logger.error('Bulk usage: prepaid consume failed', { tenantId: scope.tenantId, index, err })
          results[index] = failedResult(index, 'billing.usage.failed', 'The usage record could not be saved')
        }
      }
    }

    // New rows are in no cached page's record tags: the scope's collection
    // tag is enough (`CachedRowRef` without id). One clear per call.
    if (created > 0) {
      await invalidateBillingListCache(
        ctx.container,
        consumedPrepaid
          ? [BILLING_CACHE_RESOURCES.usage, BILLING_CACHE_RESOURCES.transaction]
          : BILLING_CACHE_RESOURCES.usage,
        [{ tenantId: scope.tenantId, organizationId: scope.organizationId }],
        'usage.bulk_create',
      )
    }

    const failed = results.filter((result) => result.error).length
    return {
      created,
      deduplicated: results.length - created - failed,
      failed,
      results,
    }
  },
}

registerCommand(createUsageCommand)
registerCommand(bulkCreateUsageCommand)

export { createUsageCommand, bulkCreateUsageCommand }
