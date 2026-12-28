/** Date rules of the "Modify Period" dialog (Walix iteration 5, item 3). */
import { checkGraceDate, parseGraceDays, type ModifyPeriodFunding } from '../ModifyPeriodDialog'

const funding: ModifyPeriodFunding = { state: 'grace', graceUntil: '2027-01-22', unfundedFrom: '2027-01-16', lastDecisionDate: '2027-01-16' }

describe('checkGraceDate', () => {
  it.each([
    ['2027-01-22', '2026-12-28', 'unchanged'],
    // The bill ran early (today is still December): the doc's 6 to 2 days example keeps the grace.
    ['2027-01-18', '2026-12-28', 'valid'],
    ['2027-01-18', '2027-01-18', 'valid'],
    ['2027-01-18', '2027-01-19', 'ended'],
    ['2027-02-12', '2027-01-19', 'valid'],
    ['2027-02-13', '2027-01-19', 'out_of_range'],
    ['2027-01-15', '2027-01-19', 'out_of_range'],
    ['', '2027-01-19', 'out_of_range'],
  ])('%s on %s: %s', (date, today, expected) => {
    expect(checkGraceDate(date, funding, today)).toBe(expected)
  })
})

it('parseGraceDays reads whole days from 0 to 27, empty = the organization default', () => {
  expect(parseGraceDays('')).toBeNull()
  expect(parseGraceDays(' 0 ')).toBe(0)
  expect(parseGraceDays('27')).toBe(27)
  for (const wrong of ['28', '-1', '1.5', 'x']) expect(parseGraceDays(wrong)).toBeUndefined()
})
