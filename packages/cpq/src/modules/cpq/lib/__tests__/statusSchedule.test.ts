/**
 * Review #2 / #3: effective-dated status actions (`lib/statusSchedule.ts`).
 */
import {
  addDays,
  applyScheduledNow,
  expiredStopResumed,
  planStatusAction,
  projectedStatusOn,
  readScheduledStatuses,
  statusOn,
  withScheduledStatuses,
  type StatusActionRequest,
  type StatusRowState,
} from '../statusSchedule'

const TODAY = '2026-12-01'

function row(overrides: Partial<StatusRowState> = {}): StatusRowState {
  return { status: 'active', statusFromDate: null, statusToDate: null, statusChargeBehavior: null, statusReason: null, scheduled: [], ...overrides }
}

function req(overrides: Partial<StatusActionRequest> & Pick<StatusActionRequest, 'action'>): StatusActionRequest {
  return { fromDate: TODAY, toDate: null, chargeBehavior: null, reason: null, ...overrides }
}

const pauseFeb = { action: 'pause' as const, status: 'paused' as const, fromDate: '2027-02-01', toDate: null, chargeBehavior: 'no_charge' as const, reason: 'Travel' }

describe('planStatusAction: stop actions', () => {
  it('dated today changes the status now', () => {
    const plan = planStatusAction(row(), req({ action: 'pause', chargeBehavior: 'no_charge', toDate: '2026-12-10' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'now', fromStatus: 'active', toStatus: 'paused' })
    if (plan.ok) expect(plan.next).toMatchObject({ status: 'paused', statusFromDate: TODAY, statusToDate: '2026-12-10', statusChargeBehavior: 'no_charge' })
  })

  it('dated after today is scheduled: the status stays', () => {
    const plan = planStatusAction(row(), req({ action: 'pause', fromDate: '2027-01-10', toDate: '2027-01-19', chargeBehavior: 'no_charge', reason: 'Travel' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'scheduled', toStatus: 'paused' })
    if (plan.ok) {
      expect(plan.next.status).toBe('active')
      expect(plan.next.scheduled).toEqual([{ action: 'pause', status: 'paused', fromDate: '2027-01-10', toDate: '2027-01-19', chargeBehavior: 'no_charge', reason: 'Travel' }])
    }
  })

  it('refuses what the state machine does not allow on the action date', () => {
    expect(planStatusAction(row({ status: 'suspended' }), req({ action: 'pause' }), TODAY)).toMatchObject({ ok: false, code: 'action_not_allowed', status: 'suspended' })
  })

  it('validates a future action against the status on its date (a stop that has ended by then)', () => {
    const paused = row({ status: 'paused', statusFromDate: '2026-11-20', statusToDate: '2026-12-15' })
    expect(planStatusAction(paused, req({ action: 'suspend', fromDate: '2027-01-05' }), TODAY)).toMatchObject({ ok: true, effect: 'scheduled' })
    expect(planStatusAction(paused, req({ action: 'suspend', fromDate: '2026-12-10' }), TODAY)).toMatchObject({ ok: false, code: 'action_not_allowed' })
  })

  it('an action dated on or before a scheduled stop replaces it and reports the cancelled stop', () => {
    const plan = planStatusAction(row({ scheduled: [pauseFeb] }), req({ action: 'suspend', fromDate: '2027-01-15' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'scheduled', cancelled: [{ status: 'paused', fromDate: '2027-02-01' }] })
    if (plan.ok) expect(plan.next.scheduled).toEqual([expect.objectContaining({ action: 'suspend', fromDate: '2027-01-15' })])
  })

  it('an action after a scheduled stop is checked on the status it will have then', () => {
    // Paused (open) from Feb 1: a suspension in March is not allowed from paused.
    expect(planStatusAction(row({ scheduled: [pauseFeb] }), req({ action: 'suspend', fromDate: '2027-03-01' }), TODAY))
      .toMatchObject({ ok: false, code: 'action_not_allowed', status: 'paused' })
    // A pause that ends Feb 10 leaves the row active in March: allowed, both stay scheduled.
    const plan = planStatusAction(row({ scheduled: [{ ...pauseFeb, toDate: '2027-02-10' }] }), req({ action: 'suspend', fromDate: '2027-03-01' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'scheduled', fromStatus: 'active', cancelled: [] })
    if (plan.ok) expect(plan.next.scheduled.map((entry) => entry.action)).toEqual(['pause', 'suspend'])
  })

  it('a terminate after a scheduled pause keeps both (pause in February, terminate in April)', () => {
    const plan = planStatusAction(row({ scheduled: [pauseFeb] }), req({ action: 'terminate', fromDate: '2027-04-01' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'scheduled', cancelled: [] })
    if (plan.ok) {
      expect(plan.next.scheduled.map((entry) => [entry.action, entry.fromDate, entry.toDate])).toEqual([
        ['pause', '2027-02-01', '2027-03-31'],
        ['terminate', '2027-04-01', null],
      ])
    }
  })

  it('a pause before a scheduled terminate keeps the terminate; a terminate replaces a later one', () => {
    const terminate = { ...pauseFeb, action: 'terminate' as const, status: 'terminated' as const, chargeBehavior: null }
    const pause = planStatusAction(row({ scheduled: [terminate] }), req({ action: 'pause', fromDate: '2027-01-10' }), TODAY)
    expect(pause).toMatchObject({ ok: true, cancelled: [] })
    if (pause.ok) expect(pause.next.scheduled.map((entry) => entry.action)).toEqual(['pause', 'terminate'])
    const earlier = planStatusAction(row({ scheduled: [terminate] }), req({ action: 'terminate', fromDate: '2027-01-10' }), TODAY)
    expect(earlier).toMatchObject({ ok: true, effect: 'scheduled', cancelled: [] })
    if (earlier.ok) expect(earlier.next.scheduled).toEqual([expect.objectContaining({ action: 'terminate', fromDate: '2027-01-10' })])
    expect(planStatusAction(row({ scheduled: [terminate] }), req({ action: 'pause', fromDate: '2027-03-01' }), TODAY))
      .toMatchObject({ ok: false, code: 'action_not_allowed', status: 'terminated' })
  })

  it('projectedStatusOn follows the schedule', () => {
    const scheduled = [{ ...pauseFeb, toDate: '2027-02-10' }]
    expect(projectedStatusOn(row({ scheduled }), '2027-02-05')).toBe('paused')
    expect(projectedStatusOn(row({ scheduled }), '2027-02-11')).toBe('active')
  })
})

describe('planStatusAction: resume', () => {
  it('resume dated before a future pause cancels it (CPQ and billing)', () => {
    const plan = planStatusAction(row({ scheduled: [pauseFeb] }), req({ action: 'resume' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'dates_only', toStatus: 'active', cancelled: [{ status: 'paused', fromDate: '2027-02-01' }] })
    if (plan.ok) {
      expect(plan.next.scheduled).toEqual([])
      expect(plan.next.status).toBe('active')
    }
  })

  it('resume dated on the scheduled start also cancels it', () => {
    const plan = planStatusAction(row({ scheduled: [pauseFeb] }), req({ action: 'resume', fromDate: '2027-02-01' }), TODAY)
    expect(plan).toMatchObject({ ok: true, cancelled: [{ fromDate: '2027-02-01' }] })
  })

  it('resume dated inside a scheduled open pause gives it an end date', () => {
    const plan = planStatusAction(row({ scheduled: [pauseFeb] }), req({ action: 'resume', fromDate: '2027-03-01' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'dates_only', cancelled: [] })
    if (plan.ok) expect(plan.next.scheduled).toEqual([expect.objectContaining({ fromDate: '2027-02-01', toDate: '2027-02-28' })])
  })

  it('resume today of a paused row runs it again now', () => {
    const plan = planStatusAction(row({ status: 'paused', statusFromDate: '2026-11-01', statusChargeBehavior: 'no_charge' }), req({ action: 'resume' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'now', fromStatus: 'paused', toStatus: 'active' })
    if (plan.ok) expect(plan.next).toMatchObject({ status: 'active', statusFromDate: TODAY, statusToDate: null, statusChargeBehavior: null })
  })

  it('a future resume of a paused row ends the pause the day before (status stays until then)', () => {
    const plan = planStatusAction(row({ status: 'paused', statusFromDate: '2026-11-01' }), req({ action: 'resume', fromDate: '2026-12-20' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'dates_only' })
    if (plan.ok) expect(plan.next).toMatchObject({ status: 'paused', statusToDate: '2026-12-19' })
  })

  it('a paused row recorded with a start after the resume date (legacy data) cancels that period in billing', () => {
    const plan = planStatusAction(row({ status: 'paused', statusFromDate: '2027-02-01' }), req({ action: 'resume' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'now', cancelled: [{ status: 'paused', fromDate: '2027-02-01' }] })
  })

  it('refuses a resume of a running row with nothing scheduled', () => {
    expect(planStatusAction(row(), req({ action: 'resume' }), TODAY)).toMatchObject({ ok: false, code: 'action_not_allowed' })
  })

  it('refuses a resume after the scheduled stop has already ended', () => {
    const scheduled = { ...pauseFeb, toDate: '2027-02-10' }
    expect(planStatusAction(row({ scheduled: [scheduled] }), req({ action: 'resume', fromDate: '2027-03-01' }), TODAY)).toMatchObject({ ok: false, code: 'nothing_to_resume' })
  })
})

describe('daily job helpers', () => {
  it('a stop past its end date runs again the next day', () => {
    expect(expiredStopResumed(row({ status: 'paused', statusFromDate: '2026-11-01', statusToDate: '2026-11-30' }), TODAY))
      .toMatchObject({ status: 'active', statusFromDate: '2026-12-01', statusToDate: null, statusChargeBehavior: null })
    expect(expiredStopResumed(row({ status: 'paused', statusToDate: '2026-12-01' }), TODAY)).toBeNull()
    expect(expiredStopResumed(row({ status: 'paused', statusToDate: null }), TODAY)).toBeNull()
  })

  it('applies a scheduled change and clears it', () => {
    expect(applyScheduledNow(row({ scheduled: [pauseFeb] }))).toMatchObject({ status: 'paused', statusFromDate: '2027-02-01', statusChargeBehavior: 'no_charge', statusReason: 'Travel', scheduled: [] })
    expect(applyScheduledNow(row())).toBeNull()
  })

  it('statusOn reads an ended stop as active', () => {
    expect(statusOn({ status: 'paused', statusToDate: '2026-11-30' }, TODAY)).toBe('active')
    expect(statusOn({ status: 'paused', statusToDate: null }, TODAY)).toBe('paused')
  })
})

describe('metadata storage', () => {
  it('round-trips the schedule in date order, with the first date for the daily job, and keeps other metadata', () => {
    const later = { ...pauseFeb, action: 'terminate' as const, status: 'terminated' as const, fromDate: '2027-04-01', chargeBehavior: null }
    const metadata = withScheduledStatuses({ source: 'order' }, [later, pauseFeb])
    expect(metadata).toMatchObject({ source: 'order', nextScheduledStatusDate: '2027-02-01' })
    expect(readScheduledStatuses(metadata)).toEqual([pauseFeb, later])
    expect(withScheduledStatuses(metadata, [])).toEqual({ source: 'order' })
    expect(withScheduledStatuses({ scheduledStatuses: [pauseFeb] }, [])).toBeNull()
  })

  it('ignores malformed entries', () => {
    expect(readScheduledStatuses({ scheduledStatuses: [{ action: 'explode', fromDate: '2027-01-01' }] })).toEqual([])
    expect(readScheduledStatuses(null)).toEqual([])
  })

  it('addDays crosses months', () => {
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28')
  })
})
