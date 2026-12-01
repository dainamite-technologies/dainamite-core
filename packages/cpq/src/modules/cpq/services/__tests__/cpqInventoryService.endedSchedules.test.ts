/**
 * Review round 2, #1: a subscription or item that ends (ARC cancel, merge
 * renew, ARC item cancel, status-action terminate) drops its scheduled status
 * changes, and the daily job never pauses or resumes an ended row again.
 */
jest.mock('../../events', () => ({ emitCpqEvent: jest.fn().mockResolvedValue(undefined) }))

import { emitCpqEvent } from '../../events'
import { DefaultCpqInventoryService } from '../cpqInventoryService'
import { CpqInventorySubscription, CpqInventorySubscriptionItem } from '../../data/entities'
import { INVENTORY_TERMINAL_STATUSES } from '../types'
import { createMockEm, TEST_SCOPE as SCOPE } from './_helpers/mockEm'

type Row = Record<string, unknown> & { id: string; status: string; subscriptionId?: string }

const emitted = jest.mocked(emitCpqEvent)
const pause = { action: 'pause', status: 'paused', fromDate: '2027-02-01', toDate: null, chargeBehavior: 'no_charge', reason: null }
const scheduled = (extra: Record<string, unknown> = {}) => ({ ...extra, scheduledStatuses: [pause], nextScheduledStatusDate: '2027-02-01' })

function sub(id: string, extra: Record<string, unknown> = {}): Row {
  return {
    id, customerId: 'cust-1', currencyCode: 'USD', billingCycle: 'monthly', code: id, name: id, status: 'active',
    mrcAmount: '10', nrcAmount: '0', suspendedAt: null, terminatedAt: null, metadata: scheduled(), ...extra,
  }
}

function item(id: string, subscriptionId: string, extra: Record<string, unknown> = {}): Row {
  return {
    id, subscriptionId, name: id, status: 'active', configuration: {}, charges: null, mrcAmount: '10', nrcAmount: '0',
    currencyCode: 'USD', quantity: 1, parentItemId: null, metadata: scheduled(), ...extra,
  }
}

/** An EM that answers from in-memory rows, honouring `id`, `subscriptionId` and `status.$nin`. */
function memoryEm(subs: Row[], items: Row[]) {
  const em = createMockEm()
  const matches = (row: Row, where: Record<string, unknown>) => {
    const id = where.id as unknown
    if (typeof id === 'string' && row.id !== id) return false
    if (id && typeof id === 'object' && '$in' in (id as object) && !(id as { $in: string[] }).$in.includes(row.id)) return false
    if (typeof where.subscriptionId === 'string' && row.subscriptionId !== where.subscriptionId) return false
    const excluded = (where.status as { $nin?: string[] } | undefined)?.$nin ?? []
    return !excluded.includes(row.status)
  }
  const table = (entity: unknown) => entity === CpqInventorySubscription ? subs : entity === CpqInventorySubscriptionItem ? items : null
  em.findOne.mockImplementation(async (entity, where) => table(entity)?.find((row) => matches(row, where)) ?? null)
  em.find.mockImplementation(async (entity, where) => table(entity)?.filter((row) => matches(row, where)) ?? [])
  return { em, service: new DefaultCpqInventoryService(em as unknown as never) }
}

beforeEach(() => emitted.mockReset())
beforeAll(() => { jest.useFakeTimers({ now: new Date('2026-12-01T10:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }) })
afterAll(() => { jest.useRealTimers() })

describe('an ended row drops its scheduled status changes', () => {
  it('ARC cancel: the terminated subscription and its items keep no schedule (other metadata stays)', async () => {
    const s = sub('sub-1', { metadata: scheduled({ note: 'keep' }) })
    const i = item('i1', 'sub-1')
    const { service } = memoryEm([s], [i])
    await service.applyCancel({ subscriptionId: 'sub-1', sourceQuoteId: 'q', sourceOrderId: 'o', performedByUserId: null }, SCOPE)
    expect(s.status).toBe('terminated')
    expect(s.metadata).toEqual({ note: 'keep' })
    expect(i).toMatchObject({ status: 'terminated', metadata: null })
  })

  it('merge renew: superseded sources and their items keep no schedule', async () => {
    const s1 = sub('s1')
    const s2 = sub('s2')
    const items = [item('a', 's1'), item('b', 's2')]
    const { service } = memoryEm([s1, s2], items)
    await service.applyMergeRenewal({
      sourceIds: ['s1', 's2'],
      term: { newTermStart: new Date('2027-01-01'), newTermEnd: new Date('2028-01-01') },
      mergeMeta: { newSubCode: 'SUB-M', newSubName: 'Merged' },
      lineChanges: [],
      sourceQuoteId: 'q',
      sourceOrderId: 'o',
      performedByUserId: null,
    }, SCOPE)
    for (const source of [s1, s2]) expect(source).toMatchObject({ status: 'superseded', metadata: null })
    for (const row of items) expect(row).toMatchObject({ status: 'superseded', metadata: null })
  })

  it('ARC item cancel: the terminated item keeps no schedule, the kept item keeps its own', async () => {
    const s = sub('sub-1', { metadata: null })
    const kept = item('keep', 'sub-1')
    const cancelled = item('gone', 'sub-1')
    const { service } = memoryEm([s], [kept, cancelled])
    await service.applyAmendment({
      subscriptionId: 'sub-1', sourceQuoteId: 'q', sourceOrderId: 'o', performedByUserId: null,
      lineChanges: [{ action: 'cancel', sourceSubscriptionItemId: 'gone', quoteLineId: 'ql' }],
    }, SCOPE)
    expect(cancelled).toMatchObject({ status: 'terminated', metadata: null })
    expect(kept.metadata).toEqual(scheduled())
  })

  it('status-action terminate today also drops a change the job has not applied yet', async () => {
    const overdue = { ...pause, fromDate: '2026-11-25' }
    const s = sub('sub-1', { metadata: null })
    const i = item('i1', 'sub-1', { metadata: { scheduledStatuses: [overdue], nextScheduledStatusDate: '2026-11-25' } })
    const { service } = memoryEm([s], [i])
    await service.applyStatusAction({ subscriptionId: 'sub-1', action: 'terminate' }, SCOPE)
    expect(s.status).toBe('terminated')
    expect(i).toMatchObject({ status: 'terminated', metadata: null })
  })
})

describe('applyDueStatusChanges skips ended rows', () => {
  it('asks only for rows that have not ended', async () => {
    const { em, service } = memoryEm([], [])
    await service.applyDueStatusChanges(SCOPE, '2027-02-01')
    const dueQueries = em.find.mock.calls.filter(([, where]) => 'metadata' in where)
    expect(dueQueries).toHaveLength(2)
    for (const [, where] of dueQueries) {
      expect(where.status).toEqual({ $nin: [...INVENTORY_TERMINAL_STATUSES] })
    }
  })

  it('never pauses a terminated subscription and clears what is left on it, so it stops matching', async () => {
    // Data written before the fix: a terminated subscription with a live item still scheduled.
    const s = sub('sub-1', { status: 'terminated' })
    const i = item('i1', 'sub-1', { metadata: { scheduledStatuses: [pause], nextScheduledStatusDate: '2027-02-01' } })
    const { em, service } = memoryEm([s], [i])
    let served = false
    const answer = em.find.getMockImplementation()!
    em.find.mockImplementation(async (entity, where, options) => {
      if (entity === CpqInventorySubscriptionItem && 'metadata' in where) {
        if (served) return []
        served = true
        return [i]
      }
      if ('metadata' in where || 'statusToDate' in where) return []
      return answer(entity, where, options)
    })
    expect(await service.applyDueStatusChanges(SCOPE, '2027-02-01')).toEqual({ subscriptions: 0, items: 0 })
    expect(s).toMatchObject({ status: 'terminated', metadata: null })
    expect(i).toMatchObject({ status: 'active', metadata: null })
    expect(emitted).not.toHaveBeenCalled()
  })
})
