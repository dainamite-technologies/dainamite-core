/**
 * Review #2 / #3: effective-dated status actions in the service. A future
 * action is scheduled (status unchanged, event sent now), a resume before a
 * scheduled pause cancels it end-to-end, refusals carry a translatable code,
 * and the daily job applies due changes and ends expired stops (idempotent).
 */
jest.mock('../../events', () => ({ emitCpqEvent: jest.fn().mockResolvedValue(undefined) }))

import { emitCpqEvent } from '../../events'
import { DefaultCpqInventoryService, STATUS_CHANGE_APPLIED_REASON, dueStatusSteps } from '../cpqInventoryService'
import { CpqInventoryAsset, CpqInventorySubscription, CpqInventorySubscriptionItem, CpqSubscriptionChangeLog } from '../../data/entities'
import { createMockEm, TEST_SCOPE as SCOPE } from './_helpers/mockEm'
import { runStatusScheduleAsOf } from '../../lib/statusScheduleRun'

type Row = Record<string, unknown> & { id: string; status: string }

const emitted = jest.mocked(emitCpqEvent)
const pauseFeb = { action: 'pause', status: 'paused', fromDate: '2027-02-01', toDate: null, chargeBehavior: 'no_charge', reason: 'Travel' }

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

describe('applyStatusAction: a future date schedules the change', () => {
  it('a pause from 2027-01-10 keeps the item active, stores the schedule and tells billing now', async () => {
    const { items, sub, service } = setup('active', [{ id: 'i1', status: 'active' }])
    const result = await service.applyStatusAction({ subscriptionId: 'sub-1', action: 'pause', fromDate: '2027-01-10', toDate: '2027-01-19' }, SCOPE)
    expect(result.effect).toBe('scheduled')
    expect(sub.status).toBe('active')
    expect(items[0].status).toBe('active')
    expect(items[0].metadata).toEqual({
      scheduledStatuses: [{ action: 'pause', status: 'paused', fromDate: '2027-01-10', toDate: '2027-01-19', chargeBehavior: 'no_charge', reason: null }],
      nextScheduledStatusDate: '2027-01-10',
    })
    expect(emitted).toHaveBeenCalledWith('cpq.subscription_item.status_changed', expect.objectContaining({
      subscriptionItemIds: ['i1'], status: 'paused', fromDate: '2027-01-10', toDate: '2027-01-19', chargeBehavior: 'no_charge',
    }))
  })

  it('resume today before a scheduled pause cancels it, in CPQ and in the event (review #2)', async () => {
    const { items, sub, service } = setup('active', [{ id: 'i1', status: 'active', metadata: { scheduledStatuses: [pauseFeb], nextScheduledStatusDate: '2027-02-01' } }], { metadata: { scheduledStatuses: [pauseFeb], nextScheduledStatusDate: '2027-02-01' } })
    const result = await service.applyStatusAction({ subscriptionId: 'sub-1', action: 'resume' }, SCOPE)
    expect(result.effect).toBe('dates_only')
    expect(sub.metadata).toBeNull()
    expect(items[0].metadata).toBeNull()
    expect(items[0].status).toBe('active')
    expect(emitted).toHaveBeenCalledWith('cpq.subscription_item.status_changed', expect.objectContaining({
      status: 'active',
      fromDate: '2026-12-01',
      cancelledScheduled: [{ subscriptionItemId: 'i1', status: 'paused', fromDate: '2027-02-01' }],
    }))
  })

  it('a change after a scheduled pause is checked on the status it will have then', async () => {
    const { service } = setup('active', [{ id: 'i1', status: 'active', metadata: { scheduledStatuses: [pauseFeb], nextScheduledStatusDate: '2027-02-01' } }])
    await expect(service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'suspend', fromDate: '2027-03-01' }, SCOPE))
      .rejects.toMatchObject({ status: 409, details: { code: 'action_not_allowed', currentStatus: 'paused' } })
    expect(emitted).not.toHaveBeenCalled()
  })

  it('refusals carry a code and the current status for the UI', async () => {
    const { service } = setup('active', [{ id: 'i1', status: 'suspended' }])
    await expect(service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'pause' }, SCOPE))
      .rejects.toMatchObject({ status: 409, details: { code: 'action_not_allowed', action: 'pause', currentStatus: 'suspended' } })
    const ended = setup('terminated', [{ id: 'i1', status: 'active' }])
    await expect(ended.service.applyStatusAction({ subscriptionId: 'sub-1', subscriptionItemId: 'i1', action: 'pause' }, SCOPE))
      .rejects.toMatchObject({ status: 409, details: { code: 'subscription_not_running', currentStatus: 'terminated' } })
  })

  it('a whole-subscription terminate after a scheduled pause keeps the pause and schedules the end', async () => {
    const { items, sub, service } = setup('active', [{ id: 'i1', name: 'Router', status: 'active', metadata: { scheduledStatuses: [pauseFeb], nextScheduledStatusDate: '2027-02-01' } }])
    const result = await service.applyStatusAction({ subscriptionId: 'sub-1', action: 'terminate', fromDate: '2027-04-01' }, SCOPE)
    expect(result.effect).toBe('scheduled')
    expect(sub.status).toBe('active')
    expect((items[0].metadata as { scheduledStatuses: Array<{ action: string; toDate: string | null }> }).scheduledStatuses.map((entry) => [entry.action, entry.toDate]))
      .toEqual([['pause', '2027-03-31'], ['terminate', null]])
    expect(emitted).toHaveBeenCalledWith('cpq.subscription.terminated', expect.objectContaining({ effectiveDate: '2027-04-01', wholeSubscription: true }))
  })
})

describe('applyDueStatusChanges (daily job)', () => {
  function jobEm(sub: Row, items: Row[]) {
    const { em, service, logs } = setup(sub.status, items, sub)
    let served = false
    em.find.mockImplementation(async (entity, where) => {
      if (entity === CpqInventorySubscriptionItem && !('subscriptionId' in where)) {
        // The four due / expired queries: answer once, then nothing (rows processed).
        if (served) return []
        served = true
        return items
      }
      if (entity === CpqInventorySubscriptionItem) {
        const excluded = ((where.status as { $nin?: string[] } | undefined)?.$nin) ?? []
        return items.filter((item) => !excluded.includes(item.status))
      }
      return []
    })
    return { em, service, logs }
  }

  it('applies a due scheduled pause and ends an expired one, emitting the events again', async () => {
    const sub: Row = { id: 'sub-1', name: 'Fleet', status: 'active', metadata: null }
    const items: Row[] = [
      { id: 'i1', subscriptionId: 'sub-1', status: 'active', metadata: { scheduledStatuses: [{ ...pauseFeb, fromDate: '2026-12-01' }], nextScheduledStatusDate: '2026-12-01' } },
      { id: 'i2', subscriptionId: 'sub-1', status: 'paused', statusFromDate: '2026-11-01', statusToDate: '2026-11-30', statusChargeBehavior: 'no_charge', metadata: null },
    ]
    const { service, logs } = jobEm(sub, items)
    const result = await service.applyDueStatusChanges(SCOPE, '2026-12-01')
    expect(result).toEqual({ subscriptions: 1, items: 2 })
    expect(items[0]).toMatchObject({ status: 'paused', statusFromDate: '2026-12-01', statusChargeBehavior: 'no_charge', metadata: null })
    expect(items[1]).toMatchObject({ status: 'active', statusFromDate: '2026-12-01', statusToDate: null, statusChargeBehavior: null })
    expect(logs[0]).toMatchObject({ changeType: 'status', reasonCode: STATUS_CHANGE_APPLIED_REASON })
    const ids = emitted.mock.calls.map(([id, payload]) => [id, (payload as { status: string }).status])
    expect(ids).toEqual(expect.arrayContaining([['cpq.subscription_item.status_changed', 'paused'], ['cpq.subscription_item.status_changed', 'active']]))
  })

  it('a second run finds nothing to do', async () => {
    const sub: Row = { id: 'sub-1', name: 'Fleet', status: 'active', metadata: null }
    const { service } = jobEm(sub, [])
    expect(await service.applyDueStatusChanges(SCOPE, '2026-12-01')).toEqual({ subscriptions: 0, items: 0 })
    expect(emitted).not.toHaveBeenCalled()
  })

  describe('as of a date (spec 2026-12-10, UC-C10)', () => {
    const suspendJan6 = { action: 'suspend', status: 'suspended', fromDate: '2027-01-06', toDate: null, chargeBehavior: 'no_charge', reason: 'Non-payment' }
    const NOW = new Date('2026-12-10T10:00:00Z')
    const settingsEm = (allowFutureProcessingDates: boolean) => ({
      findOne: jest.fn().mockResolvedValue({ id: 'settings-1', allowFutureProcessingDates, statusScheduleTime: '00:15' }),
      execute: jest.fn(),
    })
    const scheduled = (): Row[] => [
      { id: 'i1', subscriptionId: 'sub-1', status: 'active', metadata: { scheduledStatuses: [suspendJan6], nextScheduledStatusDate: '2027-01-06' } },
    ]

    it('runs the job as of the given day instead of today', async () => {
      const items = scheduled()
      const { em, service } = jobEm({ id: 'sub-1', name: 'Fleet', status: 'active', metadata: null }, items)
      await service.applyDueStatusChanges(SCOPE, '2027-01-06')
      const dueQuery = em.find.mock.calls.find(([, where]) => (where as { metadata?: unknown }).metadata !== undefined)
      expect(dueQuery?.[1]).toMatchObject({ metadata: { nextScheduledStatusDate: { $lte: '2027-01-06' } } })
    })

    it('applies a suspension scheduled from 2027-01-06 when run as of 2027-01-06 (future dates allowed)', async () => {
      const items = scheduled()
      const { service, logs } = jobEm({ id: 'sub-1', name: 'Fleet', status: 'active', metadata: null }, items)
      const result = await runStatusScheduleAsOf(settingsEm(true) as never, service, SCOPE, '2027-01-06', NOW)
      expect(result).toEqual({ asOfDate: '2027-01-06', subscriptions: 1, items: 1 })
      expect(items[0]).toMatchObject({ status: 'suspended', statusFromDate: '2027-01-06', statusChargeBehavior: 'no_charge', metadata: null })
      expect(logs[0]).toMatchObject({ changeType: 'status', reasonCode: STATUS_CHANGE_APPLIED_REASON })
      expect(emitted).toHaveBeenCalledWith('cpq.subscription_item.status_changed', expect.objectContaining({ status: 'suspended', fromDate: '2027-01-06' }))
    })

    it('refuses a day after today without allowFutureProcessingDates and applies nothing', async () => {
      const items = scheduled()
      const { service } = jobEm({ id: 'sub-1', name: 'Fleet', status: 'active', metadata: null }, items)
      const apply = jest.spyOn(service, 'applyDueStatusChanges')
      await expect(runStatusScheduleAsOf(settingsEm(false) as never, service, SCOPE, '2027-01-06', NOW)).rejects.toMatchObject({
        code: 'cpq.status_schedule.future_not_allowed',
        status: 422,
        params: { date: '2027-01-06', today: '2026-12-10' },
      })
      expect(apply).not.toHaveBeenCalled()
      expect(items[0].status).toBe('active')
      expect(emitted).not.toHaveBeenCalled()
    })

    it('runs as of today without a date, and allows today or a past day without reading the settings', async () => {
      const { service } = jobEm({ id: 'sub-1', name: 'Fleet', status: 'active', metadata: null }, [])
      const apply = jest.spyOn(service, 'applyDueStatusChanges')
      const em = settingsEm(false)
      await expect(runStatusScheduleAsOf(em as never, service, SCOPE, undefined, NOW)).resolves.toEqual({ asOfDate: '2026-12-10', subscriptions: 0, items: 0 })
      await runStatusScheduleAsOf(em as never, service, SCOPE, '2026-12-01', NOW)
      expect(apply.mock.calls.map(([, day]) => day)).toEqual(['2026-12-10', '2026-12-01'])
      expect(em.findOne).not.toHaveBeenCalled()
    })
  })

  it('dueStatusSteps orders an ended stop before a later scheduled change', () => {
    const steps = dueStatusSteps({
      status: 'paused', statusFromDate: '2026-11-01', statusToDate: '2026-11-20', statusChargeBehavior: 'no_charge', statusReason: null,
      scheduled: [{ action: 'suspend', status: 'suspended', fromDate: '2026-11-25', toDate: null, chargeBehavior: 'charge', reason: null }],
    }, '2026-12-01')
    expect(steps.map((step) => [step.request.action, step.next.status])).toEqual([['resume', 'active'], ['suspend', 'suspended']])
  })
})
