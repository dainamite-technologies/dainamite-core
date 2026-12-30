/**
 * Walix iteration 6, item 4: every write that changes item statuses leaves the
 * subscription with the status its items give it. The rule itself is tested in
 * `lib/__tests__/subscriptionStatusRollup.test.ts`, item actions in
 * `cpqInventoryService.statusActions.test.ts`; here the other callers.
 */
jest.mock('../../events', () => ({ emitCpqEvent: jest.fn().mockResolvedValue(undefined) }))

import { DefaultCpqInventoryService } from '../cpqInventoryService'
import { CpqInventorySubscription, CpqInventorySubscriptionItem } from '../../data/entities'
import { createMockEm, TEST_SCOPE as SCOPE } from './_helpers/mockEm'

type Row = Record<string, unknown> & { id: string; status: string }

/** The operators the service uses in its `where` objects. */
function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'metadata') return false
    const value = row[key] ?? null
    if (expected && typeof expected === 'object') {
      const op = expected as { $in?: unknown[]; $nin?: unknown[]; $lt?: string }
      if (op.$in && !op.$in.includes(value)) return false
      if (op.$nin && op.$nin.includes(value)) return false
      if (op.$lt !== undefined && !(typeof value === 'string' && value < op.$lt)) return false
      return true
    }
    return value === expected
  })
}

function setup(status: string, items: Array<Partial<Row> & { id: string; status: string }>) {
  const scope = { organizationId: SCOPE.organizationId, tenantId: SCOPE.tenantId, deletedAt: null }
  const sub: Row = { id: 'sub-1', name: 'Internet', status, mrcAmount: '0', nrcAmount: '0', metadata: null, ...scope }
  const rows = items.map((item) => ({ subscriptionId: 'sub-1', name: item.id, mrcAmount: '10', nrcAmount: '0', quantity: 1, parentItemId: null, metadata: null, ...scope, ...item })) as Row[]
  const table = (entity: unknown): Row[] => (entity === CpqInventorySubscription ? [sub] : entity === CpqInventorySubscriptionItem ? rows : [])
  const em = createMockEm()
  em.findOne.mockImplementation(async (entity, where) => table(entity).find((row) => matches(row, where)) ?? null)
  em.find.mockImplementation(async (entity, where) => table(entity).filter((row) => matches(row, where)))
  return { sub, rows, service: new DefaultCpqInventoryService(em as unknown as never) }
}

const suspended = (id: string, extra: Partial<Row> = {}) => ({
  id, status: 'suspended', statusFromDate: '2026-12-06', statusToDate: null, statusChargeBehavior: 'no_charge', statusReason: 'Insufficient funds', ...extra,
})

describe('the subscription follows its items', () => {
  it.each([
    ['grace', 'grace'],
    ['suspended', 'suspended'],
  ])('a whole pause that leaves an item in %s gives %s', async (other, expected) => {
    const { sub, rows, service } = setup('active', [{ id: 'i1', status: 'active' }, { id: 'i2', status: other, statusFromDate: '2026-12-01' }])
    await service.applyStatusAction({ subscriptionId: 'sub-1', action: 'pause' }, SCOPE)
    expect(rows.map((row) => row.status)).toEqual(['paused', other])
    expect(sub.status).toBe(expected)
  })

  it('a whole pause of running items pauses the subscription, a terminate ends it', async () => {
    const { sub, service } = setup('active', [{ id: 'i1', status: 'active' }, { id: 'i2', status: 'active' }])
    await service.applyStatusAction({ subscriptionId: 'sub-1', action: 'pause', reason: 'Travel' }, SCOPE)
    expect(sub).toMatchObject({ status: 'paused', statusReason: 'Travel' })
    await service.applyStatusAction({ subscriptionId: 'sub-1', action: 'terminate' }, SCOPE)
    expect(sub.status).toBe('terminated')
  })

  it('the daily job: suspended until the first item runs again', async () => {
    const { sub, rows, service } = setup('suspended', [suspended('i1', { statusToDate: '2026-12-20' }), suspended('i2', { statusToDate: '2026-12-10' })])
    Object.assign(sub, { statusFromDate: '2026-12-06', statusToDate: '2026-12-10' })
    await service.applyDueStatusChanges(SCOPE, '2026-12-10')
    expect(sub.status).toBe('suspended')
    await service.applyDueStatusChanges(SCOPE, '2026-12-11')
    expect(rows.map((row) => row.status)).toEqual(['suspended', 'active'])
    expect(sub).toMatchObject({ status: 'active', statusToDate: null, statusReason: null })
  })

  it('deleting the last running item leaves the status of the rest', async () => {
    const { sub, service } = setup('active', [suspended('i1'), { id: 'i2', status: 'active' }])
    await service.deleteSubscriptionItem('i2', SCOPE)
    expect(sub).toMatchObject({ status: 'suspended', statusFromDate: '2026-12-06', statusReason: 'Insufficient funds' })
  })

  it.each(['applyAmendment', 'applyRenewal'] as const)('%s that ends the last running item leaves the status of the rest', async (method) => {
    const { sub, rows, service } = setup('active', [suspended('i1'), { id: 'i2', status: 'active' }])
    await service[method]({
      subscriptionId: 'sub-1', sourceQuoteId: 'q', sourceOrderId: 'o', performedByUserId: null,
      term: { newTermStart: new Date('2027-01-01'), newTermEnd: new Date('2028-01-01') },
      lineChanges: [{ action: 'cancel', sourceSubscriptionItemId: 'i2', quoteLineId: 'ql' }],
    } as never, SCOPE)
    expect(rows[1].status).toBe('terminated')
    expect(sub.status).toBe('suspended')
  })
})
