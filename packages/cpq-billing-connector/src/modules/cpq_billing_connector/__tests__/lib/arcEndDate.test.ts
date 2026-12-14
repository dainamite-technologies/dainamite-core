import { arcItemEndDate, buildArcEndDateUpdate, buildArcEndDateUpdates, isIncurredOneTime } from '../../lib/arcEndDate'

describe('arcItemEndDate — max(effective − 1, billStart − 1)', () => {
  it('ends a started item the day before the effective date', () => {
    expect(arcItemEndDate('2026-11-16', '2026-10-01')).toBe('2026-11-15')
  })

  it('ends a not-yet-started item the day before its own start', () => {
    expect(arcItemEndDate('2026-11-16', '2026-11-20')).toBe('2026-11-19')
  })

  it('treats an item starting on the effective date as cancelled before start', () => {
    expect(arcItemEndDate('2026-11-20', '2026-11-20')).toBe('2026-11-19')
  })

  it('accepts Date bill starts and crosses month / year boundaries', () => {
    expect(arcItemEndDate('2027-01-01', new Date('2026-06-01T00:00:00.000Z'))).toBe('2026-12-31')
    expect(arcItemEndDate('2026-03-01', '2026-01-01')).toBe('2026-02-28')
  })
})

describe('buildArcEndDateUpdate', () => {
  const change = { effectiveDate: '2026-11-16', code: 'subscription_cancelled' as const, reference: 'SO-1234' }

  it('carries the generated credit reason with the reference and effective date', () => {
    expect(buildArcEndDateUpdate({ id: 'i-1', billStartDate: '2026-10-01', billEndDate: null }, change)).toEqual({
      id: 'i-1',
      billEndDate: '2026-11-15',
      creditReasonCode: 'subscription_cancelled',
      creditReasonParams: { reference: 'SO-1234', effectiveDate: '2026-11-16' },
    })
  })

  it('omits the reference when the order number is unknown', () => {
    const update = buildArcEndDateUpdate(
      { id: 'i-1', billStartDate: '2026-10-01' },
      { effectiveDate: '2026-11-16', code: 'subscription_amended' },
    )
    expect(update?.creditReasonParams).toEqual({ effectiveDate: '2026-11-16' })
  })

  it('shortens a later end date', () => {
    expect(
      buildArcEndDateUpdate({ id: 'i-1', billStartDate: '2026-10-01', billEndDate: '2027-09-30' }, change)?.billEndDate,
    ).toBe('2026-11-15')
  })

  it('skips an item already ended on that date (re-delivered event) or earlier (never extends)', () => {
    expect(buildArcEndDateUpdate({ id: 'i-1', billStartDate: '2026-10-01', billEndDate: '2026-11-15' }, change)).toBeNull()
    expect(
      buildArcEndDateUpdate({ id: 'i-1', billStartDate: '2026-10-01', billEndDate: new Date('2026-11-01T00:00:00Z') }, change),
    ).toBeNull()
  })

  it('builds updates for many items, leaving out the ones with nothing to write', () => {
    const updates = buildArcEndDateUpdates(
      [
        { id: 'started', billStartDate: '2026-10-01' },
        { id: 'future', billStartDate: '2026-12-01' },
        { id: 'done', billStartDate: '2026-10-01', billEndDate: '2026-10-31' },
      ],
      change,
    )
    expect(updates.map((u) => [u.id, u.billEndDate])).toEqual([
      ['started', '2026-11-15'],
      ['future', '2026-11-30'],
    ])
  })
})

describe('keepIncurredOneTime (Walix item 14)', () => {
  const amend = { effectiveDate: '2027-01-11', code: 'subscription_amended' as const, keepIncurredOneTime: true }
  const installation = { id: 'install', type: 'one_time', billStartDate: '2027-01-11', billEndDate: null }

  it('keeps a one-time item charged on the effective date (plan change on the installation day)', () => {
    expect(buildArcEndDateUpdate(installation, amend)).toBeNull()
  })

  it('keeps a one-time item charged before the effective date', () => {
    expect(buildArcEndDateUpdate({ ...installation, billStartDate: new Date('2026-12-20T00:00:00.000Z') }, amend)).toBeNull()
  })

  it('still ends a one-time item that would charge after the effective date before its start', () => {
    expect(buildArcEndDateUpdate({ ...installation, billStartDate: '2027-01-20' }, amend)).toMatchObject({ id: 'install', billEndDate: '2027-01-19' })
  })

  it('still ends recurring and usage items, and items of unknown type', () => {
    for (const type of ['recurring', 'usage', undefined]) {
      expect(buildArcEndDateUpdate({ id: 'r', type, billStartDate: '2027-01-11', billEndDate: null }, amend)).toMatchObject({ billEndDate: '2027-01-10' })
    }
  })

  it('without the option a one-time item ends as before (cancel, supersede, terminate)', () => {
    const { keepIncurredOneTime: _omit, ...cancel } = { ...amend, code: 'subscription_cancelled' as const }
    expect(buildArcEndDateUpdate(installation, cancel)).toMatchObject({ billEndDate: '2027-01-10' })
  })

  it('isIncurredOneTime compares the charge date with the effective date', () => {
    expect(isIncurredOneTime({ type: 'one_time', billStartDate: '2027-01-11' }, '2027-01-11')).toBe(true)
    expect(isIncurredOneTime({ type: 'one_time', billStartDate: '2027-01-12' }, '2027-01-11')).toBe(false)
    expect(isIncurredOneTime({ type: 'recurring', billStartDate: '2027-01-01' }, '2027-01-11')).toBe(false)
    expect(isIncurredOneTime({ type: 'one_time', billStartDate: 'not a date' }, '2027-01-11')).toBe(false)
  })
})
