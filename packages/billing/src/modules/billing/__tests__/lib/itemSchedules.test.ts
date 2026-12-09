/**
 * `loadRecurringSchedules` with the Bill Run chunk preload (perf spec
 * 2026-12-08, Phase 5): rows handed in are used as is, nothing is re-read,
 * and the applied ranges are written to the very rows the caller manages.
 */
import { BillingItemPhase, BillingItemStatusPeriod, type BillingItem } from '../../data/entities'
import { loadRecurringSchedules } from '../../lib/itemSchedules'

const scope = { tenantId: 't-1', organizationId: 'o-1' }

function item(id: string): BillingItem {
  return {
    id,
    billStartDate: new Date('2026-01-01T00:00:00Z'),
    billEndDate: null,
    chargeTiming: 'in_advance',
    prorate: true,
    isActive: true,
    deletedAt: null,
    phasesEnabled: false,
    billingPeriodUnit: null,
    billingPeriodInterval: null,
  } as unknown as BillingItem
}

function statusRow(id: string, billingItemId: string): BillingItemStatusPeriod {
  return {
    id,
    billingItemId,
    status: 'suspended',
    fromDate: '2026-02-01',
    toDate: '2026-02-28',
    chargeBehavior: 'no_charge',
    reason: null,
    appliedFrom: null,
    appliedTo: null,
    deletedAt: null,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  } as unknown as BillingItemStatusPeriod
}

function makeEm() {
  return { find: jest.fn(async () => [] as unknown[]) }
}

describe('loadRecurringSchedules', () => {
  it('reads phases and status periods for the items when nothing is preloaded', async () => {
    const em = makeEm()
    await loadRecurringSchedules(em as never, scope, [item('i-1')])
    expect(em.find).toHaveBeenCalledTimes(2)
    expect(em.find.mock.calls.map((call: unknown[]) => call[0])).toEqual([BillingItemPhase, BillingItemStatusPeriod])
  })

  it('uses the preloaded rows and reads nothing', async () => {
    const em = makeEm()
    const row = statusRow('sp-1', 'i-1')
    const schedules = await loadRecurringSchedules(em as never, scope, [item('i-1'), item('i-2')], {
      phases: new Map(),
      statuses: new Map([['i-1', [row]]]),
    })
    expect(em.find).not.toHaveBeenCalled()
    const state = schedules.toState(item('i-1'), null, 10)
    expect(state.statusPeriods).toEqual([expect.objectContaining({ id: 'sp-1', status: 'suspended', appliedFrom: null, appliedTo: null })])
    expect(schedules.toState(item('i-2'), null, 10).statusPeriods).toEqual([])
  })

  it('remember advances the in-memory applied range; persist writes it on the preloaded row', async () => {
    const row = statusRow('sp-1', 'i-1')
    const schedules = await loadRecurringSchedules(makeEm() as never, scope, [item('i-1')], {
      phases: new Map(),
      statuses: new Map([['i-1', [row]]]),
    })
    const update = { id: 'sp-1', appliedFrom: new Date('2026-02-01T00:00:00Z'), appliedTo: new Date('2026-02-28T00:00:00Z') }
    schedules.remember([update])
    expect(schedules.toState(item('i-1'), null, 10).statusPeriods?.[0]).toMatchObject({ appliedFrom: update.appliedFrom, appliedTo: update.appliedTo })
    // remember alone never touches the managed row.
    expect(row.appliedFrom).toBeNull()

    const now = new Date('2026-03-01T00:00:00Z')
    schedules.persist([update, { id: 'unknown', appliedFrom: null, appliedTo: null }], now)
    expect(row.appliedFrom).toBe('2026-02-01')
    expect(row.appliedTo).toBe('2026-02-28')
    expect(row.updatedAt).toBe(now)
  })
})
