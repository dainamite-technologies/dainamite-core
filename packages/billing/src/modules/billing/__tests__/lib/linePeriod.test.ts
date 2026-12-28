import { PERIOD_DATE_SEPARATOR, displayPeriodEnd, lineServicePeriod, localizeDescriptionPeriod, transactionServicePeriod } from '../../lib/linePeriod'

describe('lineServicePeriod', () => {
  it('returns the stored period for a full-period recurring line', () => {
    expect(
      lineServicePeriod({ description: 'Recurring Fee', servicePeriodStart: '2026-12-01', servicePeriodEnd: '2026-12-31' }),
    ).toEqual({ start: '2026-12-01', end: '2026-12-31' })
  })

  it('skips lines whose description already carries the dates (prorated / credit)', () => {
    expect(
      lineServicePeriod({
        description: 'Recurring Fee · 2026-12-01 – 2026-12-14',
        servicePeriodStart: '2026-12-01',
        servicePeriodEnd: '2026-12-14',
      }),
    ).toBeNull()
  })

  it('returns null when either bound is missing (one-time / manual lines)', () => {
    expect(lineServicePeriod({ description: 'Setup', servicePeriodStart: null, servicePeriodEnd: null })).toBeNull()
    expect(lineServicePeriod({ description: 'Setup', servicePeriodStart: '2026-12-01', servicePeriodEnd: null })).toBeNull()
  })

  it('tolerates a missing description', () => {
    expect(lineServicePeriod({ description: null, servicePeriodStart: '2026-12-01', servicePeriodEnd: '2026-12-31' })).not.toBeNull()
  })
})

describe('transactionServicePeriod (#130)', () => {
  it('returns the period stored in metadata for a full-period recurring charge', () => {
    expect(
      transactionServicePeriod({
        description: 'FTTH 900 Mbps',
        metadata: { service_period_start: '2026-12-12', service_period_end: '2027-01-11' },
      }),
    ).toEqual({ start: '2026-12-12', end: '2027-01-11' })
  })

  it('skips prorated charges whose description already shows the dates', () => {
    expect(
      transactionServicePeriod({
        description: 'FTTH 900 Mbps · 2026-11-16 – 2026-12-11',
        metadata: { service_period_start: '2026-11-16', service_period_end: '2026-12-11' },
      }),
    ).toBeNull()
  })

  it('returns null for movements without a service period (top-ups, adjustments, usage)', () => {
    expect(transactionServicePeriod({ description: 'Top-up', metadata: null })).toBeNull()
    expect(transactionServicePeriod({ description: 'Adjustment', metadata: undefined })).toBeNull()
    expect(
      transactionServicePeriod({
        description: 'Usage',
        metadata: { service_period_start: null, service_period_end: null },
      }),
    ).toBeNull()
  })

  it('ignores non-string metadata values', () => {
    expect(
      transactionServicePeriod({
        description: 'Fee',
        metadata: { service_period_start: 20261201, service_period_end: {} },
      }),
    ).toBeNull()
  })
})

describe('localizeDescriptionPeriod (#129)', () => {
  const day = (iso: string) => iso.split('-').reverse().join('/')

  it('re-renders the stored ISO period at the end of a prorated / credit description', () => {
    expect(localizeDescriptionPeriod('Recurring Fee · 2026-11-16 – 2026-12-11', day)).toBe('Recurring Fee · 16/11/2026 – 11/12/2026')
  })

  it('leaves descriptions without a stored period untouched, including dates typed by the user', () => {
    expect(localizeDescriptionPeriod('Recurring Fee', day)).toBe('Recurring Fee')
    expect(localizeDescriptionPeriod('Promo 2026-01-01 – 2026-02-01', day)).toBe('Promo 2026-01-01 – 2026-02-01')
    expect(localizeDescriptionPeriod('Fee · 2026-11-16 – 2026-12-11 (adjusted)', day)).toBe('Fee · 2026-11-16 – 2026-12-11 (adjusted)')
  })

  it('maps empty input to an empty string', () => {
    expect(localizeDescriptionPeriod(null, day)).toBe('')
    expect(localizeDescriptionPeriod(undefined, day)).toBe('')
    expect(localizeDescriptionPeriod('', day)).toBe('')
  })

  it('gives the stored end to a formatter that already knows how the end is shown', () => {
    const end = jest.fn(() => 'END')
    expect(localizeDescriptionPeriod('Fee · 2026-11-16 – 2026-12-11', day, end)).toBe('Fee · 16/11/2026 – END')
    expect(end.mock.calls).toEqual([['2026-12-11']])
  })

  it('keeps lineServicePeriod detection working on the localized text', () => {
    const localized = localizeDescriptionPeriod('Fee · 2026-12-01 – 2026-12-14', day)
    expect(lineServicePeriod({ description: localized, servicePeriodStart: '2026-12-01', servicePeriodEnd: '2026-12-14' })).toBeNull()
  })
})

describe('displayPeriodEnd', () => {
  it('keeps the stored last day by default', () => {
    expect(displayPeriodEnd('2026-11-30')).toBe('2026-11-30')
    expect(displayPeriodEnd('2026-11-30', 'last_day')).toBe('2026-11-30')
  })

  it('prints the day after the last day in next_day mode, across month and year ends', () => {
    expect(displayPeriodEnd('2026-11-30', 'next_day')).toBe('2026-12-01')
    expect(displayPeriodEnd('2026-12-31', 'next_day')).toBe('2027-01-01')
    expect(displayPeriodEnd(new Date('2028-02-28T00:00:00.000Z'), 'next_day')).toBe('2028-02-29')
  })

  it('leaves an unparsable value untouched', () => {
    expect(displayPeriodEnd('not a date', 'next_day')).toBe('not a date')
  })

  it('shifts the end of a description period in next_day mode', () => {
    const iso = (day: string) => day
    const localized = localizeDescriptionPeriod(`Recurring Fee · 2026-11-16${PERIOD_DATE_SEPARATOR}2026-12-11`, iso, 'next_day')
    expect(localized.endsWith('2026-12-12')).toBe(true)
    expect(localized).toContain('2026-11-16')
  })
})
