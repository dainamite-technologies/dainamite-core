import { graceEndDate } from '../../lib/graceDates'
import { splitUnfundedWindow } from '../../lib/accountWindows'

describe('graceEndDate (Walix iteration 6, item 3)', () => {
  it.each([
    [7, '2026-12-30'],
    [2, '2026-12-25'],
    [1, '2026-12-24'],
    [0, '2026-12-24'],
  ])('%i days from 24 Dec end on %s: the start day is the first', (days, end) => {
    expect(graceEndDate('2026-12-24', days)).toBe(end)
  })
})

describe('splitUnfundedWindow (Walix iteration 6, item 2)', () => {
  const window = { from: '2027-01-05', to: '2027-01-10' }

  it('charge: the whole window is charged', () => {
    expect(splitUnfundedWindow(window, '2027-01-07', 'charge')).toEqual([{ ...window, reason: 'unfunded_charged' }])
  })

  it('waive: grace days charged, lapsed days waived', () => {
    expect(splitUnfundedWindow(window, '2027-01-07', 'waive')).toEqual([
      { from: '2027-01-05', to: '2027-01-07', reason: 'unfunded_charged' },
      { from: '2027-01-08', to: '2027-01-10', reason: 'unfunded_waived' },
    ])
  })

  it('waive: a payment the day after the grace waives nothing', () => {
    expect(splitUnfundedWindow(window, '2027-01-10', 'waive')).toEqual([{ ...window, reason: 'unfunded_charged' }])
  })

  it('no window, nothing to split', () => {
    expect(splitUnfundedWindow(null, '2027-01-07', 'waive')).toEqual([])
  })
})
