/**
 * Walix manual-test findings on subscription status actions (service level):
 *   - L3: a structured `reasonCode` beside the free-text reason, kept on the
 *     rows, the scheduled stops, the change log and the events;
 *   - L4: `keepLaterStops`, an opt-in resume that keeps later scheduled stops;
 *   - item 6: a resume dated on a stop's own start ends it now.
 */
jest.mock('../../events', () => ({ emitCpqEvent: jest.fn().mockResolvedValue(undefined) }))

import { emitCpqEvent } from '../../events'
import { DefaultCpqInventoryService, dueStatusSteps } from '../cpqInventoryService'
import { CpqInventoryAsset, CpqInventorySubscription, CpqInventorySubscriptionItem, CpqSubscriptionChangeLog } from '../../data/entities'
import { createMockEm, TEST_SCOPE as SCOPE } from './_helpers/mockEm'

type Row = Record<string, unknown> & { id: string; status: string }

const emitted = jest.mocked(emitCpqEvent)
const pauseFeb = { action: 'pause', status: 'paused', fromDate: '2027-02-01', toDate: null, chargeBehavior: 'no_charge', reason: 'Travel' }
const pauseJan = { action: 'pause', status: 'paused', fromDate: '2027-01-10', toDate: '2027-01-19', chargeBehavior: 'no_charge', reason: 'Travel' }

function setup(subStatus: string, items: Array<Partial<Row> & { id: string; status: string }>, subExtra: Record<string, unknown> = {}) {
  const em = createMockEm()
  const sub: Row = { id: 'sub-1', name: 'Fleet', status: subStatus, mrcAmount: '0', nrcAmount: '0', suspendedAt: null, terminatedAt: null, metadata: null, ...subExtra }
  const itemRows = items.map((item) => ({ subscriptionId: 'sub-1', mrcAmount: '10', nrcAmount: '0', metadata: null, ...item })) as Row[]
  const logs: Array<Record<string, unknown>> = []
  em.create.mockImplementation((entity: unknown, data: Record<string, unknown>) => {
    const created = { id: `new-${logs.length}`, ...data }
    if (entity === CpqSubscriptionChangeLog) logs.push(created)
    return created
  })
  em.findOne.mockImplementation(async (entity, where) => {
    if (entity === CpqInventorySubscription) return where.id === sub.id ? sub : null
    if (entity === CpqInventorySubscriptionItem) return itemRows.find((item) => item.id === where.id) ?? null
    return null
  })
  em.find.mockImplementation(async (entity, where) => {
    if (entity === CpqInventorySubscriptionItem) {
      const excluded = ((where.status as { $nin?: string[] } | undefined)?.$nin) ?? []
      return itemRows.filter((item) => !excluded.includes(item.status))
    }
    if (entity === CpqInventoryAsset) return []
    return []
  })
  const service = new DefaultCpqInventoryService(em as unknown as never)
  return { em, sub, items: itemRows, service, logs }
}

beforeEach(() => emitted.mockReset())
beforeAll(() => { jest.useFakeTimers({ now: new Date('2026-12-01T10:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }) })
afterAll(() => { jest.useRealTimers() })

describe('reasonCode (Walix L3)', () => {
  it('an item grace dated today keeps the code on the row, the change log and the event', async () => {
    const { items, service, logs } = setup('active', [{ id: 'i1', status: 'active', metadata: { source: 'order' } }])
    await service.applyStatusAction({
      subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'grace', reason: 'Prepaid balance too low', reasonCode: 'prepaid.insufficient_funds',
    }, SCOPE)
    expect(items[0]).toMatchObject({ status: 'grace', statusReason: 'Prepaid balance too low', metadata: { source: 'order', statusReasonCode: 'prepaid.insufficient_funds' } })
    expect(logs[0]).toMatchObject({ reasonCode: 'grace', reasonText: 'Prepaid balance too low' })
    expect((logs[0].lineChanges as Array<Record<string, unknown>>)[0]).toMatchObject({ action: 'status', statusReasonCode: 'prepaid.insufficient_funds' })
    expect(emitted).toHaveBeenCalledWith('cpq.subscription_item.status_changed', expect.objectContaining({
      status: 'grace', reason: 'Prepaid balance too low', reasonCode: 'prepaid.insufficient_funds',
    }))
  })

  it('a scheduled pause stores its own code; the daily job applies it with the code', async () => {
    const { items, service } = setup('active', [{ id: 'i1', status: 'active' }])
    await service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'pause', fromDate: '2027-01-10', reasonCode: 'customer.travel' }, SCOPE)
    const scheduled = (items[0].metadata as { scheduledStatuses: Array<Record<string, unknown>> }).scheduledStatuses
    expect(scheduled).toEqual([expect.objectContaining({ action: 'pause', fromDate: '2027-01-10', reasonCode: 'customer.travel' })])
    const [step] = dueStatusSteps({ status: 'active', statusFromDate: null, statusToDate: null, statusChargeBehavior: null, statusReason: null, scheduled: scheduled as never }, '2027-01-10')
    expect(step.request).toMatchObject({ action: 'pause', reasonCode: 'customer.travel' })
    expect(step.next.statusReasonCode).toBe('customer.travel')
  })

  it('a resume replaces the code of the stop it ends and reports the code of a cancelled stop', async () => {
    const { items, service } = setup('active', [{
      id: 'i1', status: 'grace', statusFromDate: '2026-11-20',
      metadata: { statusReasonCode: 'prepaid.insufficient_funds', scheduledStatuses: [{ ...pauseFeb, reasonCode: 'customer.travel' }], nextScheduledStatusDate: '2027-02-01' },
    }])
    await service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'resume', reasonCode: 'prepaid.topped_up' }, SCOPE)
    expect(items[0]).toMatchObject({ status: 'active', metadata: { statusReasonCode: 'prepaid.topped_up' } })
    expect(emitted).toHaveBeenCalledWith('cpq.subscription_item.status_changed', expect.objectContaining({
      status: 'active',
      reasonCode: 'prepaid.topped_up',
      cancelledScheduled: [{ subscriptionItemId: 'i1', status: 'paused', fromDate: '2027-02-01', reasonCode: 'customer.travel' }],
    }))
  })

  it('a resume without a code clears the stopped period code; no reasonCode key in the event', async () => {
    const { items, service } = setup('active', [{ id: 'i1', status: 'grace', statusFromDate: '2026-11-20', metadata: { statusReasonCode: 'prepaid.insufficient_funds' } }])
    await service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'resume' }, SCOPE)
    expect(items[0].metadata).toBeNull()
    expect(Object.keys(emitted.mock.calls[0][1] as object)).not.toContain('reasonCode')
  })

  it('a terminate sends its code in cpq.subscription.terminated', async () => {
    const { service } = setup('active', [{ id: 'i1', status: 'active' }])
    await service.applyStatusAction({ subscriptionId: 'sub-1', action: 'terminate', fromDate: '2027-04-01', reasonCode: 'customer.moved_away' }, SCOPE)
    expect(emitted).toHaveBeenCalledWith('cpq.subscription.terminated', expect.objectContaining({ reasonCode: 'customer.moved_away', wholeSubscription: true }))
  })

  it('refuses a malformed code before reading anything', async () => {
    const { service, em } = setup('active', [{ id: 'i1', status: 'active' }])
    await expect(service.applyStatusAction({ subscriptionId: 'sub-1', action: 'pause', reasonCode: 'not a code' }, SCOPE))
      .rejects.toMatchObject({ status: 400, details: { code: 'invalid_reason_code' } })
    expect(em.findOne).not.toHaveBeenCalled()
  })

  it('the subscription read model exposes statusReasonCode', async () => {
    const { service } = setup('grace', [{ id: 'i1', status: 'grace', statusFromDate: new Date('2026-11-20'), metadata: { statusReasonCode: 'prepaid.insufficient_funds' } }], {
      metadata: { statusReasonCode: 'prepaid.insufficient_funds' },
    })
    const sub = await service.getSubscription('sub-1', SCOPE) as unknown as { statusReasonCode?: string; items: Array<{ statusReasonCode?: string }> }
    expect(sub.statusReasonCode).toBe('prepaid.insufficient_funds')
    expect(sub.items[0].statusReasonCode).toBe('prepaid.insufficient_funds')
  })
})

describe('keepLaterStops (Walix L4)', () => {
  it('a resume ends only the stop in force and keeps the later scheduled stop, in CPQ and for billing', async () => {
    const { items, service } = setup('active', [{
      id: 'i1', status: 'paused', statusFromDate: '2026-11-01', statusChargeBehavior: 'no_charge',
      metadata: { scheduledStatuses: [pauseFeb], nextScheduledStatusDate: '2027-02-01' },
    }])
    const result = await service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'resume', keepLaterStops: true }, SCOPE)
    expect(result.effect).toBe('now')
    expect(items[0].status).toBe('active')
    expect(items[0].metadata).toEqual({ scheduledStatuses: [pauseFeb], nextScheduledStatusDate: '2027-02-01' })
    const payload = emitted.mock.calls[0][1] as Record<string, unknown>
    expect(payload).toMatchObject({ status: 'active', fromDate: '2026-12-01' })
    expect(payload.cancelledScheduled).toBeUndefined()
  })

  it('a future resume inside a scheduled stop cuts it and keeps the one after', async () => {
    const { items, service } = setup('active', [{ id: 'i1', status: 'active', metadata: { scheduledStatuses: [pauseJan, pauseFeb], nextScheduledStatusDate: '2027-01-10' } }])
    await service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'resume', fromDate: '2027-01-15', keepLaterStops: true }, SCOPE)
    expect((items[0].metadata as { scheduledStatuses: unknown[] }).scheduledStatuses).toEqual([{ ...pauseJan, toDate: '2027-01-14' }, pauseFeb])
  })

  it('default unchanged: the same resume without the flag cancels the later stop', async () => {
    const { items, service } = setup('active', [{
      id: 'i1', status: 'paused', statusFromDate: '2026-11-01',
      metadata: { scheduledStatuses: [pauseFeb], nextScheduledStatusDate: '2027-02-01' },
    }])
    await service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'resume' }, SCOPE)
    expect(items[0].metadata).toBeNull()
    expect(emitted).toHaveBeenCalledWith('cpq.subscription_item.status_changed', expect.objectContaining({
      cancelledScheduled: [{ subscriptionItemId: 'i1', status: 'paused', fromDate: '2027-02-01' }],
    }))
  })

  it('is refused on any other action', async () => {
    const { service } = setup('active', [{ id: 'i1', status: 'active' }])
    await expect(service.applyStatusAction({ subscriptionId: 'sub-1', action: 'pause', keepLaterStops: true }, SCOPE))
      .rejects.toMatchObject({ status: 400 })
  })
})

describe('resume dated on the stop start (Walix item 6)', () => {
  it('ends a grace applied for a later processing date now, with no end before its start', async () => {
    const { items, service } = setup('active', [{ id: 'i1', status: 'grace', statusFromDate: new Date('2027-01-11T00:00:00Z'), statusChargeBehavior: 'charge' }])
    const result = await service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'resume', fromDate: '2027-01-11' }, SCOPE)
    expect(result.effect).toBe('now')
    expect(items[0]).toMatchObject({ status: 'active', statusToDate: null, statusChargeBehavior: null })
    expect(emitted).toHaveBeenCalledWith('cpq.subscription_item.status_changed', expect.objectContaining({ status: 'active', fromDate: '2027-01-11' }))
  })
})
