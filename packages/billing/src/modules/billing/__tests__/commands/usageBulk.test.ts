/**
 * `billing.usage.bulk_create` (perf spec 2026-12-08, Phase 4).
 *
 * The EntityManager is faked with an in-memory `billing_account_usage` table
 * behind `em.execute` (the command's SELECT and multi-row INSERT ... ON
 * CONFLICT DO NOTHING RETURNING id), so the tests check the batching contract
 * (one account query, one existing-sourceRef query, one insert), the per-record
 * results in input order, dedupe in the call / vs the DB / after a lost race,
 * prepaid records through the consume in input order, side effects per created
 * record and one list-cache clear per call.
 */

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return { ...actual, emitCrudSideEffects: jest.fn(async () => undefined) }
})
jest.mock('../../lib/crudListCache', () => {
  const actual = jest.requireActual('../../lib/crudListCache')
  return { ...actual, invalidateBillingListCache: jest.fn(async () => undefined) }
})
jest.mock('../../lib/prepaidConsume', () => {
  const actual = jest.requireActual('../../lib/prepaidConsume')
  return { ...actual, consumePrepaidUsage: jest.fn() }
})
jest.mock('../../lib/usageBatchIndex', () => ({ indexUsageBatch: jest.fn(async () => []) }))
jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitBillingEvent: jest.fn(async () => undefined) }
})

import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { invalidateBillingListCache } from '../../lib/crudListCache'
import { consumePrepaidUsage } from '../../lib/prepaidConsume'
import { indexUsageBatch } from '../../lib/usageBatchIndex'
import { CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY } from '@open-mercato/shared/lib/crud/types'
import { bulkCreateUsageCommand, type BulkCreateUsageResult } from '../../commands/usage'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const POSTPAID = '33333333-3333-4333-8333-333333333333'
const PREPAID = '44444444-4444-4444-8444-444444444444'
const FOREIGN = '55555555-5555-4555-8555-555555555555'
const DELETED = '66666666-6666-4666-8666-666666666666'
const UNKNOWN = '77777777-7777-4777-8777-777777777777'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const sideEffects = emitCrudSideEffects as jest.MockedFunction<typeof emitCrudSideEffects>
const clearCache = invalidateBillingListCache as jest.MockedFunction<typeof invalidateBillingListCache>
const consume = consumePrepaidUsage as jest.MockedFunction<typeof consumePrepaidUsage>
const batchIndex = indexUsageBatch as jest.MockedFunction<typeof indexUsageBatch>

type UsageRow = { id: string; tenant_id: string; bill_account_id: string; source_ref: string | null; deleted_at: Date | null }

const ACCOUNTS = [
  { id: POSTPAID, tenantId: TENANT, organizationId: ORG, billingMode: 'postpaid', currencyCode: 'EUR', deletedAt: null },
  { id: PREPAID, tenantId: TENANT, organizationId: ORG, billingMode: 'prepaid', currencyCode: 'EUR', deletedAt: null },
  { id: FOREIGN, tenantId: OTHER_TENANT, organizationId: ORG, billingMode: 'postpaid', currencyCode: 'EUR', deletedAt: null },
  { id: DELETED, tenantId: TENANT, organizationId: ORG, billingMode: 'postpaid', currencyCode: 'EUR', deletedAt: new Date() },
]

function createEnv(options: { existing?: UsageRow[]; concurrent?: UsageRow[]; failInsert?: boolean } = {}) {
  const table: UsageRow[] = [...(options.existing ?? [])]
  const sql: string[] = []
  const insertedRows: unknown[][] = []
  const em = {
    find: jest.fn(async (_entity: unknown, where: { id: { $in: string[] }; tenantId: string; organizationId: string }) =>
      ACCOUNTS.filter(
        (account) =>
          where.id.$in.includes(account.id) &&
          account.tenantId === where.tenantId &&
          account.organizationId === where.organizationId &&
          account.deletedAt === null,
      ),
    ),
    execute: jest.fn(async (query: string, params: unknown[]) => {
      sql.push(query)
      if (query.trim().startsWith('SELECT')) {
        const [tenantId, ...values] = params as string[]
        return table
          .filter(
            (row) =>
              row.tenant_id === tenantId &&
              row.deleted_at === null &&
              values.includes(row.bill_account_id) &&
              row.source_ref !== null &&
              values.includes(row.source_ref),
          )
          .map(({ id, bill_account_id, source_ref }) => ({ id, bill_account_id, source_ref }))
      }
      if (options.failInsert) throw new Error('connection reset')
      table.push(...(options.concurrent ?? []))
      const returned: Array<{ id: string }> = []
      for (let at = 0; at < params.length; at += 12) {
        const [id, , tenantId, billAccountId, , , , , , sourceRef] = params.slice(at, at + 12) as Array<string | null>
        insertedRows.push(params.slice(at, at + 12))
        const conflict = table.some(
          (row) =>
            row.id === id ||
            (sourceRef !== null &&
              row.tenant_id === tenantId &&
              row.bill_account_id === billAccountId &&
              row.source_ref === sourceRef),
        )
        if (conflict) continue
        table.push({ id: id!, tenant_id: tenantId!, bill_account_id: billAccountId!, source_ref: sourceRef, deleted_at: null })
        returned.push({ id: id! })
      }
      return returned
    }),
    findOne: jest.fn(async (_entity: unknown, where: { id: string }) => ({ id: where.id, tenantId: TENANT, organizationId: ORG })),
    transactional: jest.fn(async (fn: (tem: unknown) => Promise<unknown>): Promise<unknown> => fn(em)),
    fork: jest.fn((): unknown => em),
  }
  const container = { resolve: jest.fn((name: string) => (name === 'dataEngine' ? {} : em)) }
  const ctx = { container, auth: null }
  const inserts = () => sql.filter((query) => query.trim().startsWith('INSERT')).length
  const selects = () => sql.filter((query) => query.trim().startsWith('SELECT')).length
  return { ctx, container, em, table, inserts, selects, insertedRows }
}

const record = (overrides: Record<string, unknown> = {}) => ({
  billAccountId: POSTPAID,
  uomCode: 'GB',
  quantity: 3,
  periodStart: '2026-12-01',
  periodEnd: '2026-12-01',
  ...overrides,
})

async function run(env: ReturnType<typeof createEnv>, records: unknown[]): Promise<BulkCreateUsageResult> {
  return bulkCreateUsageCommand.execute(
    { tenantId: TENANT, organizationId: ORG, records } as never,
    env.ctx as never,
  )
}

let consumeSeq = 0
function consumeOutcome(deduplicated = false) {
  consumeSeq += 1
  const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(consumeSeq).padStart(12, '0')}`
  return {
    result: { id, deduplicated, ratedAmount: '3.0000', currencyCode: 'EUR', balance: '7.0000', balanceStatus: 'ok', creditStatus: 'within_limit', tierBreakdown: [], warning: null },
    events: [],
  } as never
}

beforeEach(() => {
  sideEffects.mockClear()
  clearCache.mockClear()
  batchIndex.mockClear()
  consume.mockReset()
  consume.mockImplementation(async () => consumeOutcome())
})

describe('billing.usage.bulk_create - batch size', () => {
  it('creates one record', async () => {
    const env = createEnv()
    const result = await run(env, [record({ sourceRef: 'm-1' })])
    expect(result).toMatchObject({ created: 1, deduplicated: 0, failed: 0 })
    expect(result.results).toEqual([{ index: 0, id: expect.stringMatching(UUID_RE), deduplicated: false }])
    expect(env.inserts()).toBe(1)
    expect(env.insertedRows[0]).toEqual([
      result.results[0].id, ORG, TENANT, POSTPAID, 'GB', '3.0000',
      new Date('2026-12-01'), new Date('2026-12-01'), null, 'm-1', expect.any(Date), expect.any(Date),
    ])
  })

  it('creates 1,000 records with one account query, one sourceRef query and one insert', async () => {
    const env = createEnv()
    const records = Array.from({ length: 1000 }, (_, i) => record({ sourceRef: `m-${i}`, quantity: i }))
    const result = await run(env, records)
    expect(result).toMatchObject({ created: 1000, deduplicated: 0, failed: 0 })
    expect(result.results.map((entry) => entry.index)).toEqual(records.map((_, i) => i))
    expect(new Set(result.results.map((entry) => entry.id)).size).toBe(1000)
    expect(env.em.find).toHaveBeenCalledTimes(1)
    expect(env.selects()).toBe(1)
    expect(env.inserts()).toBe(1)
    expect(sideEffects).toHaveBeenCalledTimes(1000)
    expect(clearCache).toHaveBeenCalledTimes(1)
  })

  it('refuses 0 and 1,001 records before touching the database', async () => {
    const env = createEnv()
    await expect(run(env, [])).rejects.toThrow()
    await expect(run(env, Array.from({ length: 1001 }, () => record()))).rejects.toThrow()
    expect(env.em.find).not.toHaveBeenCalled()
    expect(env.em.execute).not.toHaveBeenCalled()
  })

  it('skips the sourceRef query when no record has one', async () => {
    const env = createEnv()
    await run(env, [record(), record({ quantity: 4 })])
    expect(env.selects()).toBe(0)
    expect(env.inserts()).toBe(1)
  })
})

describe('billing.usage.bulk_create - per-record results', () => {
  it('reports a validation error at its index and still writes the others', async () => {
    const env = createEnv()
    const result = await run(env, [
      record({ sourceRef: 'a' }),
      record({ quantity: -1 }),
      record({ periodStart: '2026-12-05', periodEnd: '2026-12-01' }),
      { nonsense: true },
      record({ sourceRef: 'b' }),
    ])
    expect(result).toMatchObject({ created: 2, deduplicated: 0, failed: 3 })
    expect(result.results[0]).toMatchObject({ index: 0, deduplicated: false, id: expect.stringMatching(UUID_RE) })
    expect(result.results[1]).toEqual({
      index: 1,
      id: null,
      deduplicated: false,
      error: { code: 'billing.usage.invalid', message: expect.stringContaining('quantity') },
    })
    expect(result.results[2].error).toEqual({ code: 'billing.usage.invalid', message: expect.stringContaining('periodEnd') })
    expect(result.results[3].error?.code).toBe('billing.usage.invalid')
    expect(result.results[4]).toMatchObject({ index: 4, deduplicated: false, id: expect.stringMatching(UUID_RE) })
  })

  it('refuses unknown, other-tenant and deleted accounts per record', async () => {
    const env = createEnv()
    const result = await run(env, [
      record({ billAccountId: UNKNOWN }),
      record({ billAccountId: FOREIGN }),
      record({ billAccountId: DELETED }),
      record(),
    ])
    expect(result).toMatchObject({ created: 1, failed: 3 })
    for (const index of [0, 1, 2]) {
      expect(result.results[index]).toEqual({
        index,
        id: null,
        deduplicated: false,
        error: { code: 'billing.usage.account_not_found', message: 'Billing account not found' },
      })
    }
    expect(env.em.find).toHaveBeenCalledWith(
      expect.anything(),
      { id: { $in: [UNKNOWN, FOREIGN, DELETED, POSTPAID] }, tenantId: TENANT, organizationId: ORG, deletedAt: null },
      { disableIdentityMap: true },
    )
    expect(env.insertedRows).toHaveLength(1)
  })
})

describe('billing.usage.bulk_create - idempotency', () => {
  it('dedupes a sourceRef repeated inside the call to the first record', async () => {
    const env = createEnv()
    const result = await run(env, [record({ sourceRef: 'same' }), record({ sourceRef: 'same', quantity: 9 })])
    expect(result).toMatchObject({ created: 1, deduplicated: 1, failed: 0 })
    expect(result.results[1]).toEqual({ index: 1, id: result.results[0].id, deduplicated: true })
    expect(env.insertedRows).toHaveLength(1)
    expect(sideEffects).toHaveBeenCalledTimes(1)
  })

  it('returns the stored record for a sourceRef that already exists and inserts nothing', async () => {
    const stored = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const env = createEnv({
      existing: [{ id: stored, tenant_id: TENANT, bill_account_id: POSTPAID, source_ref: 'old', deleted_at: null }],
    })
    const result = await run(env, [record({ sourceRef: 'old' }), record({ sourceRef: 'old' })])
    expect(result).toMatchObject({ created: 0, deduplicated: 2, failed: 0 })
    expect(result.results).toEqual([
      { index: 0, id: stored, deduplicated: true },
      { index: 1, id: stored, deduplicated: true },
    ])
    expect(env.inserts()).toBe(0)
    expect(sideEffects).not.toHaveBeenCalled()
    expect(clearCache).not.toHaveBeenCalled()
  })

  it('reports the winner of a concurrent insert as deduplicated, with no side effects for it', async () => {
    const winner = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const env = createEnv({
      concurrent: [{ id: winner, tenant_id: TENANT, bill_account_id: POSTPAID, source_ref: 'race', deleted_at: null }],
    })
    const result = await run(env, [record({ sourceRef: 'race' }), record({ sourceRef: 'race' }), record({ sourceRef: 'free' })])
    expect(result).toMatchObject({ created: 1, deduplicated: 2, failed: 0 })
    expect(result.results[0]).toEqual({ index: 0, id: winner, deduplicated: true })
    expect(result.results[1]).toEqual({ index: 1, id: winner, deduplicated: true })
    expect(sideEffects).toHaveBeenCalledTimes(1)
    expect(sideEffects.mock.calls[0][0].identifiers.id).toBe(result.results[2].id)
  })

  it('fails a record whose sourceRef is taken by a deleted row', async () => {
    const env = createEnv({
      existing: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', tenant_id: TENANT, bill_account_id: POSTPAID, source_ref: 'gone', deleted_at: new Date() }],
    })
    const result = await run(env, [record({ sourceRef: 'gone' })])
    expect(result.results[0].error?.code).toBe('billing.usage.source_ref_conflict')
    expect(result).toMatchObject({ created: 0, failed: 1 })
  })
})

describe('billing.usage.bulk_create - prepaid', () => {
  it('consumes prepaid records one by one in input order, between postpaid ones', async () => {
    const env = createEnv()
    const result = await run(env, [
      record({ billAccountId: PREPAID, quantity: 1 }),
      record({ quantity: 2 }),
      record({ billAccountId: PREPAID, quantity: 3 }),
      record({ quantity: 4 }),
      record({ billAccountId: PREPAID, quantity: 5 }),
    ])
    expect(consume.mock.calls.map((call) => (call[2] as { quantity: number }).quantity)).toEqual([1, 3, 5])
    expect(consume.mock.calls[0][2]).toMatchObject({ tenantId: TENANT, organizationId: ORG, billAccountId: PREPAID })
    expect(result).toMatchObject({ created: 5, deduplicated: 0, failed: 0 })
    expect(result.results.map((entry) => entry.index)).toEqual([0, 1, 2, 3, 4])
    expect(result.results[0]).toMatchObject({ balance: '7.0000', balanceStatus: 'ok', currencyCode: 'EUR' })
    expect(result.results[1].balance).toBeUndefined()
    expect(env.insertedRows.map((row) => row[5])).toEqual(['2.0000', '4.0000'])
    // one fresh fork per prepaid record, never one growing EntityManager
    expect(env.em.fork).toHaveBeenCalledTimes(4)
  })

  it('keeps going when one prepaid consume fails', async () => {
    const env = createEnv()
    consume
      .mockImplementationOnce(async () => {
        throw new CrudHttpError(409, { error: 'No usage price', code: 'billing.usage.no_price' })
      })
      .mockImplementationOnce(async () => {
        throw new Error('boom')
      })
    const result = await run(env, [
      record({ billAccountId: PREPAID }),
      record({ billAccountId: PREPAID }),
      record({ billAccountId: PREPAID }),
    ])
    expect(result.results[0].error).toEqual({ code: 'billing.usage.no_price', message: 'No usage price' })
    expect(result.results[1].error).toEqual({ code: 'billing.usage.failed', message: 'The usage record could not be saved' })
    expect(result.results[2]).toMatchObject({ index: 2, deduplicated: false, balance: '7.0000' })
    expect(result).toMatchObject({ created: 1, failed: 2 })
  })

  it('counts a prepaid dedupe hit as deduplicated and clears no transaction list for it', async () => {
    const env = createEnv()
    consume.mockImplementation(async () => consumeOutcome(true))
    const result = await run(env, [record({ billAccountId: PREPAID, sourceRef: 'p-1' })])
    expect(result).toMatchObject({ created: 0, deduplicated: 1, failed: 0 })
    expect(clearCache).not.toHaveBeenCalled()
  })
})

describe('billing.usage.bulk_create - side effects', () => {
  it('indexes the created postpaid records in one batch and queues billing.usage.created per record, marked as index-managed', async () => {
    const env = createEnv()
    const result = await run(env, [record({ sourceRef: 'x' }), record({ sourceRef: 'x' }), record()])
    const createdIds = [result.results[0].id, result.results[2].id]
    expect(batchIndex).toHaveBeenCalledTimes(1)
    expect(batchIndex.mock.calls[0][2]).toEqual({ tenantId: TENANT, organizationId: ORG })
    expect([...batchIndex.mock.calls[0][3]].sort()).toEqual([...createdIds].sort())
    expect(sideEffects).toHaveBeenCalledTimes(2)
    for (const [call] of sideEffects.mock.calls) {
      expect(call).toMatchObject({
        action: 'created',
        events: { module: 'billing', entity: 'usage', persistent: true },
        identifiers: { tenantId: TENANT, organizationId: ORG },
      })
      // No per-record index upsert; the event payload tells the CRUD bridge the index is handled.
      expect(call.indexer).toBeUndefined()
      const payload = call.events!.buildPayload!({ action: 'created', entity: {}, identifiers: call.identifiers } as never) as Record<string, unknown>
      expect(payload).toEqual({ id: call.identifiers.id, organizationId: ORG, tenantId: TENANT })
      expect(payload[CRUD_QUERY_INDEX_MANAGED_PAYLOAD_KEY]).toBe(true)
    }
    expect(sideEffects.mock.calls.map(([call]) => call.identifiers.id)).toEqual(createdIds)
  })

  it('sends a record the batch could not index through the per-record index upsert', async () => {
    const env = createEnv()
    batchIndex.mockImplementationOnce(async (_em, _container, _scope, ids) => [ids[0]])
    await run(env, [record(), record()])
    const indexed = sideEffects.mock.calls.filter(([call]) => call.indexer)
    expect(indexed).toHaveLength(1)
    expect(indexed[0][0]).toMatchObject({ indexer: { entityType: 'billing:billing_account_usage' } })
    expect(indexed[0][0].identifiers.id).toBe(batchIndex.mock.calls[0][3][0])
  })

  it('the per-record fallback only indexes: billing.usage.created stays one per record', async () => {
    const env = createEnv()
    // The whole batch failed: every created id comes back.
    batchIndex.mockImplementationOnce(async (_em, _container, _scope, ids) => [...ids])
    const result = await run(env, [record(), record()])
    const fallback = sideEffects.mock.calls.filter(([call]) => call.indexer)
    const withEvents = sideEffects.mock.calls.filter(([call]) => call.events)
    expect(fallback).toHaveLength(2)
    expect(fallback.every(([call]) => call.events === undefined)).toBe(true)
    expect(withEvents.map(([call]) => call.identifiers.id)).toEqual([result.results[0].id, result.results[1].id])
    expect(fallback.map(([call]) => call.identifiers.id).sort()).toEqual([result.results[0].id, result.results[1].id].sort())
  })

  it('indexes with the command EntityManager and container, only the rows this call inserted (not a concurrent winner)', async () => {
    const winner = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const env = createEnv({
      concurrent: [{ id: winner, tenant_id: TENANT, bill_account_id: POSTPAID, source_ref: 'race', deleted_at: null }],
    })
    const result = await run(env, [record({ sourceRef: 'race' }), record({ sourceRef: 'free' })])
    expect(batchIndex).toHaveBeenCalledTimes(1)
    const [em, container, , ids] = batchIndex.mock.calls[0]
    expect(em).toBe(env.em)
    expect(container).toBe(env.container)
    expect([...ids]).toEqual([result.results[1].id])
    expect(ids).not.toContain(winner)
  })

  it('does not call the batch index when the insert failed', async () => {
    const env = createEnv({ failInsert: true })
    await run(env, [record(), record()])
    expect(batchIndex).not.toHaveBeenCalled()
  })

  it('clears the usage list once per call', async () => {
    const env = createEnv()
    await run(env, [record(), record(), record()])
    expect(clearCache).toHaveBeenCalledTimes(1)
    expect(clearCache).toHaveBeenCalledWith(env.container, 'billing.usage', [{ tenantId: TENANT, organizationId: ORG }], 'usage.bulk_create')
  })

  it('clears the usage and transactions lists once when a prepaid record was consumed', async () => {
    const env = createEnv()
    await run(env, [record(), record({ billAccountId: PREPAID }), record({ billAccountId: PREPAID })])
    expect(clearCache).toHaveBeenCalledTimes(1)
    expect(clearCache).toHaveBeenCalledWith(
      env.container,
      ['billing.usage', 'billing.account.transaction'],
      [{ tenantId: TENANT, organizationId: ORG }],
      'usage.bulk_create',
    )
  })

  it('clears nothing when no record was created', async () => {
    const env = createEnv()
    await run(env, [record({ billAccountId: UNKNOWN }), record({ quantity: -1 })])
    expect(clearCache).not.toHaveBeenCalled()
    expect(env.em.execute).not.toHaveBeenCalled()
  })

  it('fails the postpaid records of a failed insert and still consumes the prepaid ones', async () => {
    const env = createEnv({ failInsert: true })
    const result = await run(env, [record({ sourceRef: 'r' }), record({ sourceRef: 'r' }), record({ billAccountId: PREPAID })])
    expect(result.results[0].error?.code).toBe('billing.usage.insert_failed')
    expect(result.results[1].error?.code).toBe('billing.usage.insert_failed')
    expect(result.results[2]).toMatchObject({ deduplicated: false, balance: '7.0000' })
    expect(result).toMatchObject({ created: 1, failed: 2 })
    expect(sideEffects).toHaveBeenCalledTimes(1) // the prepaid record's index upsert
  })
})
