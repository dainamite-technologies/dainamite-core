/**
 * `indexUsageBatch` (perf spec 2026-12-08, Phase 10): one batch write to the
 * query index for the usage rows a bulk call created, with the framework's
 * batch writer mocked.
 */

jest.mock('@open-mercato/core/modules/query_index/lib/batch', () => ({ upsertIndexBatch: jest.fn() }))
jest.mock('@open-mercato/core/modules/query_index/lib/coverage', () => ({
  applyCoverageAdjustments: jest.fn(async () => undefined),
  createCoverageAdjustments: jest.fn((input: Record<string, unknown>) => [{ ...input }]),
}))
jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({ resolveTenantEncryptionService: jest.fn(() => null) }))

import { upsertIndexBatch } from '@open-mercato/core/modules/query_index/lib/batch'
import { applyCoverageAdjustments, createCoverageAdjustments } from '@open-mercato/core/modules/query_index/lib/coverage'
import { indexUsageBatch } from '../../lib/usageBatchIndex'

const upsert = upsertIndexBatch as jest.MockedFunction<typeof upsertIndexBatch>
const scope = { tenantId: 't-1', organizationId: 'o-1' }
const ENTITY = 'billing:billing_account_usage'

function env(rows: Array<{ id: string }>) {
  const wheres: Array<[string, string, unknown]> = []
  const query = {
    selectAll: () => query,
    where: (column: string, op: string, value: unknown) => {
      wheres.push([column, op, value])
      return query
    },
    execute: async () => rows,
  }
  const db = { selectFrom: jest.fn(() => query) }
  const em = { getKysely: () => db }
  const emitted: Array<[string, unknown]> = []
  const container = {
    resolve: (name: string) => {
      if (name !== 'eventBus') throw new Error(name)
      return { emitEvent: async (event: string, payload: unknown) => { emitted.push([event, payload]) } }
    },
  }
  return { em, db, wheres, emitted, container }
}

beforeEach(() => jest.clearAllMocks())

describe('indexUsageBatch', () => {
  it('reads the rows once, writes them in one batch, adjusts coverage once and emits the follow-up events per record', async () => {
    const e = env([{ id: 'u1' }, { id: 'u2' }])
    upsert.mockResolvedValueOnce({ attempted: 2, written: 2, failedRecordIds: [], searchTokenFailures: 0 })

    const notIndexed = await indexUsageBatch(e.em as never, e.container as never, scope, ['u1', 'u2'])

    expect(notIndexed).toEqual([])
    expect(e.db.selectFrom).toHaveBeenCalledWith('billing_account_usage')
    expect(e.wheres).toEqual([
      ['tenant_id', '=', 't-1'],
      ['organization_id', '=', 'o-1'],
      ['id', 'in', ['u1', 'u2']],
    ])
    expect(upsert).toHaveBeenCalledTimes(1)
    expect(upsert.mock.calls[0][1]).toBe(ENTITY)
    expect(upsert.mock.calls[0][3]).toEqual({ tenantId: 't-1', orgId: 'o-1' })
    expect(createCoverageAdjustments).toHaveBeenCalledWith({ entityType: ENTITY, tenantId: 't-1', organizationId: 'o-1', baseDelta: 2, indexDelta: 2 })
    expect(applyCoverageAdjustments).toHaveBeenCalledTimes(1)
    expect(e.emitted.map(([event]) => event)).toEqual([
      'query_index.vectorize_one',
      'search.index_record',
      'query_index.vectorize_one',
      'search.index_record',
      'query_index.coverage.refresh',
    ])
    expect(e.emitted[4][1]).toEqual({ entityType: ENTITY, tenantId: 't-1', organizationId: null, delayMs: 0 })
  })

  it('asks for the tenant-wide coverage refresh at most once per 5 minutes, as the per-record path does', async () => {
    const e = env([{ id: 'u9' }])
    upsert.mockResolvedValue({ attempted: 1, written: 1, failedRecordIds: [], searchTokenFailures: 0 })
    const other = { tenantId: 't-refresh', organizationId: 'o-1' }
    await indexUsageBatch(e.em as never, e.container as never, other, ['u9'])
    await indexUsageBatch(e.em as never, e.container as never, other, ['u9'])
    expect(e.emitted.filter(([event]) => event === 'query_index.coverage.refresh')).toHaveLength(1)
  })

  it('returns the rows the batch failed or could not find, and counts only the written ones', async () => {
    const e = env([{ id: 'u1' }, { id: 'u2' }])
    upsert.mockResolvedValueOnce({ attempted: 2, written: 1, failedRecordIds: ['u2'], searchTokenFailures: 0 })

    const notIndexed = await indexUsageBatch(e.em as never, e.container as never, scope, ['u1', 'u2', 'u3'])

    expect(notIndexed).toEqual(['u2', 'u3'])
    expect(createCoverageAdjustments).toHaveBeenCalledWith(expect.objectContaining({ baseDelta: 1, indexDelta: 1 }))
  })

  it('never throws: a failing batch hands every id back for the per-record path', async () => {
    const e = env([{ id: 'u1' }])
    upsert.mockRejectedValueOnce(new Error('index down'))
    await expect(indexUsageBatch(e.em as never, e.container as never, scope, ['u1'])).resolves.toEqual(['u1'])
    expect(applyCoverageAdjustments).not.toHaveBeenCalled()
  })

  it('keeps the written rows indexed when only the coverage adjustment fails', async () => {
    const e = env([{ id: 'u1' }])
    upsert.mockResolvedValueOnce({ attempted: 1, written: 1, failedRecordIds: [], searchTokenFailures: 0 })
    ;(applyCoverageAdjustments as jest.Mock).mockRejectedValueOnce(new Error('coverage locked'))

    await expect(indexUsageBatch(e.em as never, e.container as never, scope, ['u1'])).resolves.toEqual([])
    expect(e.emitted.map(([event]) => event)).toEqual(
      expect.arrayContaining(['query_index.vectorize_one', 'search.index_record']),
    )
  })

  it('emits the follow-up events only for the rows it wrote, not for the ones handed back', async () => {
    const e = env([{ id: 'u1' }, { id: 'u2' }])
    upsert.mockResolvedValueOnce({ attempted: 2, written: 1, failedRecordIds: ['u2'], searchTokenFailures: 0 })

    await indexUsageBatch(e.em as never, e.container as never, scope, ['u1', 'u2', 'u3'])

    const perRecord = e.emitted.filter(([event]) => event !== 'query_index.coverage.refresh')
    expect(perRecord).toEqual([
      ['query_index.vectorize_one', { entityType: ENTITY, recordId: 'u1', organizationId: 'o-1', tenantId: 't-1' }],
      ['search.index_record', { entityId: ENTITY, recordId: 'u1', organizationId: 'o-1', tenantId: 't-1' }],
    ])
  })

  it('hands every id back when reading the rows fails, before any write', async () => {
    const e = env([])
    ;(e.db.selectFrom as jest.Mock).mockImplementationOnce(() => {
      throw new Error('connection reset')
    })
    await expect(indexUsageBatch(e.em as never, e.container as never, scope, ['u1', 'u2'])).resolves.toEqual(['u1', 'u2'])
    expect(upsert).not.toHaveBeenCalled()
    expect(applyCoverageAdjustments).not.toHaveBeenCalled()
  })

  it('keeps the rows indexed when no event bus is registered', async () => {
    const e = env([{ id: 'u1' }])
    upsert.mockResolvedValueOnce({ attempted: 1, written: 1, failedRecordIds: [], searchTokenFailures: 0 })
    const noBus = {
      resolve: () => {
        throw new Error('eventBus not registered')
      },
    }
    await expect(indexUsageBatch(e.em as never, noBus as never, scope, ['u1'])).resolves.toEqual([])
    expect(applyCoverageAdjustments).toHaveBeenCalledTimes(1)
  })

  it('a follow-up event that fails to emit does not hand the row back', async () => {
    const e = env([{ id: 'u1' }])
    upsert.mockResolvedValueOnce({ attempted: 1, written: 1, failedRecordIds: [], searchTokenFailures: 0 })
    const attempted: string[] = []
    const failingBus = {
      resolve: () => ({
        emitEvent: async (event: string) => {
          attempted.push(event)
          throw new Error('bus down')
        },
      }),
    }
    const other = { tenantId: 't-bus-down', organizationId: 'o-1' }
    await expect(indexUsageBatch(e.em as never, failingBus as never, other, ['u1'])).resolves.toEqual([])
    expect(attempted).toEqual(['query_index.vectorize_one', 'search.index_record', 'query_index.coverage.refresh'])
  })

  it('does nothing for an empty call', async () => {
    const e = env([])
    await expect(indexUsageBatch(e.em as never, e.container as never, scope, [])).resolves.toEqual([])
    expect(e.db.selectFrom).not.toHaveBeenCalled()
  })
})
