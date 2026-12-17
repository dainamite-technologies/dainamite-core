/**
 * Walix manual-test findings on the status planner (`lib/statusSchedule.ts`):
 *   - item 6: a resume dated on a stop's own start ended it the day before it
 *     began ("Grace period from 11 Jan until 10 Jan");
 *   - L3: a structured `reasonCode` beside the free-text reason;
 *   - L4: an opt-in resume that keeps the stops scheduled after it.
 */
import {
  STATUS_REASON_CODE_METADATA_KEY,
  applyScheduledNow,
  expiredStopResumed,
  isReasonCode,
  planStatusAction,
  readScheduledStatuses,
  readStatusReasonCode,
  withScheduledStatuses,
  withStatusReasonCode,
  type ScheduledStatusChange,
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

const pauseJan: ScheduledStatusChange = { action: 'pause', status: 'paused', fromDate: '2027-01-10', toDate: '2027-01-19', chargeBehavior: 'no_charge', reason: 'Travel' }
const pauseFeb: ScheduledStatusChange = { action: 'pause', status: 'paused', fromDate: '2027-02-01', toDate: null, chargeBehavior: 'no_charge', reason: 'Travel' }

describe('resume of a stop that starts on or after the resume date (Walix item 6)', () => {
  it('a resume dated on the stop start ends it now, never with an end before its start', () => {
    // Grace applied by a status run for a later processing date (11 Jan), then
    // a resume dated 11 Jan: both after the real today.
    const grace = row({ status: 'grace', statusFromDate: '2027-01-11', statusChargeBehavior: 'charge', statusReason: 'Funding' })
    const plan = planStatusAction(grace, req({ action: 'resume', fromDate: '2027-01-11' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'now', fromStatus: 'grace', toStatus: 'active', cancelled: [] })
    if (plan.ok) {
      expect(plan.next).toMatchObject({ status: 'active', statusFromDate: '2027-01-11', statusToDate: null, statusChargeBehavior: null })
    }
  })

  it('a resume dated before the stop start cancels the stop in billing too', () => {
    const grace = row({ status: 'grace', statusFromDate: '2027-01-15', statusReasonCode: 'prepaid.insufficient_funds' })
    const plan = planStatusAction(grace, req({ action: 'resume', fromDate: '2027-01-11' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'now', cancelled: [{ status: 'grace', fromDate: '2027-01-15', reasonCode: 'prepaid.insufficient_funds' }] })
  })

  it('unchanged: a future resume of a stop that started earlier ends it the day before', () => {
    const grace = row({ status: 'grace', statusFromDate: '2026-11-20' })
    const plan = planStatusAction(grace, req({ action: 'resume', fromDate: '2027-01-11' }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'dates_only' })
    if (plan.ok) expect(plan.next).toMatchObject({ status: 'grace', statusFromDate: '2026-11-20', statusToDate: '2027-01-10' })
  })
})

describe('resume with keepLaterStops (Walix L4, opt-in)', () => {
  it('default: a resume cancels every scheduled stop dated on or after it', () => {
    const plan = planStatusAction(row({ scheduled: [pauseJan, pauseFeb] }), req({ action: 'resume', fromDate: '2027-01-15' }), TODAY)
    expect(plan).toMatchObject({ ok: true, cancelled: [{ status: 'paused', fromDate: '2027-02-01' }] })
    if (plan.ok) expect(plan.next.scheduled).toEqual([{ ...pauseJan, toDate: '2027-01-14' }])
  })

  it('ends only the stop in force on its date and keeps the later ones', () => {
    const plan = planStatusAction(row({ scheduled: [pauseJan, pauseFeb] }), req({ action: 'resume', fromDate: '2027-01-15', keepLaterStops: true }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'dates_only', cancelled: [] })
    if (plan.ok) expect(plan.next.scheduled).toEqual([{ ...pauseJan, toDate: '2027-01-14' }, pauseFeb])
  })

  it('runs a stopped row again now and keeps its scheduled stops', () => {
    const paused = row({ status: 'paused', statusFromDate: '2026-11-01', statusChargeBehavior: 'no_charge', scheduled: [pauseFeb] })
    const plan = planStatusAction(paused, req({ action: 'resume', keepLaterStops: true }), TODAY)
    expect(plan).toMatchObject({ ok: true, effect: 'now', toStatus: 'active', cancelled: [] })
    if (plan.ok) expect(plan.next).toMatchObject({ status: 'active', statusFromDate: TODAY, scheduled: [pauseFeb] })
  })

  it('still cancels a stop that starts on the resume date', () => {
    const plan = planStatusAction(row({ scheduled: [pauseFeb] }), req({ action: 'resume', fromDate: '2027-02-01', keepLaterStops: true }), TODAY)
    expect(plan).toMatchObject({ ok: true, cancelled: [{ fromDate: '2027-02-01' }] })
    if (plan.ok) expect(plan.next.scheduled).toEqual([])
  })

  it('refuses when no stop is in force and only later stops are scheduled (nothing to resume)', () => {
    const plan = planStatusAction(row({ scheduled: [pauseFeb] }), req({ action: 'resume', keepLaterStops: true }), TODAY)
    expect(plan).toMatchObject({ ok: false, code: 'nothing_to_resume' })
  })
})

describe('reason code (Walix L3)', () => {
  it('an action dated today keeps the code on the row', () => {
    const plan = planStatusAction(row(), req({ action: 'grace', chargeBehavior: 'charge', reasonCode: 'prepaid.insufficient_funds' }), TODAY)
    if (!plan.ok) throw new Error('expected a plan')
    expect(plan.next).toMatchObject({ status: 'grace', statusReasonCode: 'prepaid.insufficient_funds' })
  })

  it('a scheduled action keeps its own code; the schedule round-trips it through metadata', () => {
    const plan = planStatusAction(row(), req({ action: 'suspend', fromDate: '2027-01-10', chargeBehavior: 'charge', reasonCode: 'walix:funding_grace' }), TODAY)
    if (!plan.ok) throw new Error('expected a plan')
    expect(plan.next.scheduled).toEqual([
      { action: 'suspend', status: 'suspended', fromDate: '2027-01-10', toDate: null, chargeBehavior: 'charge', reason: null, reasonCode: 'walix:funding_grace' },
    ])
    expect(readScheduledStatuses(withScheduledStatuses(null, plan.next.scheduled))).toEqual(plan.next.scheduled)
  })

  it('an action without a code stores no reasonCode key (stored schedules stay as they were)', () => {
    const plan = planStatusAction(row(), req({ action: 'pause', fromDate: '2027-01-10', chargeBehavior: 'no_charge' }), TODAY)
    if (!plan.ok) throw new Error('expected a plan')
    expect(Object.keys(plan.next.scheduled[0])).not.toContain('reasonCode')
  })

  it('the daily job applies a scheduled change with its code; an ended stop clears it', () => {
    const applied = applyScheduledNow(row({ scheduled: [{ ...pauseFeb, reasonCode: 'customer.travel' }] }))
    expect(applied).toMatchObject({ status: 'paused', statusReasonCode: 'customer.travel' })
    const resumed = expiredStopResumed(row({ status: 'paused', statusFromDate: '2026-11-01', statusToDate: '2026-11-20', statusReasonCode: 'customer.travel' }), TODAY)
    expect(resumed).toMatchObject({ status: 'active', statusReasonCode: null })
  })

  it('a cancelled scheduled stop reports its code; a resume sets its own', () => {
    const plan = planStatusAction(
      row({ status: 'grace', statusFromDate: '2026-11-01', statusReasonCode: 'prepaid.insufficient_funds', scheduled: [{ ...pauseFeb, reasonCode: 'customer.travel' }] }),
      req({ action: 'resume', reasonCode: 'prepaid.topped_up' }),
      TODAY,
    )
    expect(plan).toMatchObject({ ok: true, effect: 'now', cancelled: [{ status: 'paused', fromDate: '2027-02-01', reasonCode: 'customer.travel' }] })
    if (plan.ok) expect(plan.next.statusReasonCode).toBe('prepaid.topped_up')
  })

  it('ignores a malformed code in stored metadata', () => {
    expect(readScheduledStatuses({ scheduledStatuses: [{ ...pauseFeb, reasonCode: 'has space' }] })).toEqual([pauseFeb])
    expect(readStatusReasonCode({ [STATUS_REASON_CODE_METADATA_KEY]: 42 })).toBeNull()
  })

  it('validates the code shape', () => {
    expect(isReasonCode('prepaid.insufficient_funds')).toBe(true)
    expect(isReasonCode('walix:funding-grace_2')).toBe(true)
    expect(isReasonCode('')).toBe(false)
    expect(isReasonCode('.leading')).toBe(false)
    expect(isReasonCode('a'.repeat(65))).toBe(false)
    expect(isReasonCode('a'.repeat(64))).toBe(true)
  })

  it('stores the code of the period in force beside other metadata and removes it when cleared', () => {
    const metadata = withStatusReasonCode({ source: 'order' }, 'prepaid.insufficient_funds')
    expect(metadata).toEqual({ source: 'order', statusReasonCode: 'prepaid.insufficient_funds' })
    expect(readStatusReasonCode(metadata)).toBe('prepaid.insufficient_funds')
    expect(withStatusReasonCode(metadata, null)).toEqual({ source: 'order' })
    expect(withStatusReasonCode({ statusReasonCode: 'x' }, null)).toBeNull()
  })
})
