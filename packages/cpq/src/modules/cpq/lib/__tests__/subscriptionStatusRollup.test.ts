import type { StatusRowState } from '../statusSchedule'
import { rollUpSubscriptionStatus, type RollupItem } from '../subscriptionStatusRollup'

const sub = (status: string, extra: Partial<StatusRowState> = {}): StatusRowState => ({
  status,
  statusFromDate: null,
  statusToDate: null,
  statusChargeBehavior: null,
  statusReason: null,
  statusReasonCode: null,
  scheduled: [],
  ...extra,
})
let seq = 0
const item = (status: string, extra: Partial<RollupItem> = {}): RollupItem => ({
  id: `i-${++seq}`,
  parentItemId: null,
  status,
  statusFromDate: null,
  statusToDate: null,
  statusChargeBehavior: null,
  statusReason: null,
  statusReasonCode: null,
  ...extra,
})

describe('rollUpSubscriptionStatus (Walix iteration 6, item 4)', () => {
  it.each([
    [['suspended'], 'suspended'],
    [['suspended', 'suspended'], 'suspended'],
    [['suspended', 'paused'], 'suspended'],
    [['suspended', 'grace'], 'grace'],
    [['paused'], 'paused'],
    [['suspended', 'pending'], 'suspended'],
    [['suspended', 'terminated'], 'suspended'],
  ])('active subscription with items %j becomes %s', (statuses, expected) => {
    expect(rollUpSubscriptionStatus(sub('active'), statuses.map((status) => item(status)))?.status).toBe(expected)
  })

  it.each([
    ['active', ['active', 'suspended']],
    ['active', ['pending']],
    ['active', []],
    ['pending', ['suspended']],
    ['terminated', ['suspended']],
  ])('a %s subscription with items %j stays', (status, statuses) => {
    expect(rollUpSubscriptionStatus(sub(status), (statuses as string[]).map((entry) => item(entry)))).toBeNull()
  })

  it('a running item makes a stopped subscription active from the day it resumed', () => {
    const next = rollUpSubscriptionStatus(
      sub('suspended', { statusFromDate: '2027-01-01', statusToDate: '2027-02-01', statusReason: 'Unpaid', statusReasonCode: 'x.unpaid', statusChargeBehavior: 'no_charge' }),
      [item('active', { statusFromDate: '2027-01-10' }), item('suspended', { statusFromDate: '2027-01-01' })],
    )
    expect(next).toMatchObject({ status: 'active', statusFromDate: '2027-01-10', statusToDate: null, statusReason: null, statusReasonCode: null, statusChargeBehavior: null })
  })

  it('takes the latest start, the earliest end and what the items agree on; keeps the scheduled changes', () => {
    const scheduled = [{ action: 'terminate' as const, status: 'terminated' as const, fromDate: '2027-06-01', toDate: null, chargeBehavior: null, reason: null }]
    const next = rollUpSubscriptionStatus(sub('active', { scheduled }), [
      item('suspended', { statusFromDate: '2027-01-01', statusToDate: '2027-03-01', statusReason: 'Unpaid', statusReasonCode: 'x.unpaid', statusChargeBehavior: 'no_charge' }),
      item('suspended', { statusFromDate: '2027-01-05', statusToDate: '2027-02-01', statusReason: 'Unpaid', statusReasonCode: 'x.other', statusChargeBehavior: 'no_charge' }),
    ])
    expect(next).toEqual({
      status: 'suspended',
      statusFromDate: '2027-01-05',
      statusToDate: '2027-02-01',
      statusReason: 'Unpaid',
      statusReasonCode: null,
      statusChargeBehavior: 'no_charge',
      scheduled,
    })
  })

  it('a child follows its parent and counts only when the parent ended', () => {
    const parent = item('suspended')
    expect(rollUpSubscriptionStatus(sub('active'), [parent, item('active', { parentItemId: parent.id })])?.status).toBe('suspended')
    expect(rollUpSubscriptionStatus(sub('active'), [item('suspended'), item('active', { parentItemId: 'ended-parent' })])).toBeNull()
  })
})
