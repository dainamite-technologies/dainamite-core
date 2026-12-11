/**
 * Walix items 4 and 6: the subscription page reads a stop a resume ended
 * before it started, and the device entries of a plan change, in words.
 */
import { stopPeriodText } from '../statusActionText'
import { assetChangeText, englishText, isAssetChangeAction, type Translate } from '../viewText'
import pl from '../../i18n/pl.json'

const fmtDay = (day: string) => `D(${day})`
const status = (value: string) => `S(${value})`

const polish: Translate = (key, fallback, params) => {
  const template = (pl as Record<string, string>)[key] ?? fallback
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (params && name in params ? String(params[name]) : match))
}

describe('stopPeriodText: a stop that never ran (Walix item 6)', () => {
  it('reads "cancelled by the resume" instead of an end before the start', () => {
    expect(stopPeriodText(englishText as never, { status: 'grace', statusFromDate: '2027-01-11', statusToDate: '2027-01-10', statusChargeBehavior: 'charge' }, fmtDay))
      .toBe('cancelled by the resume from D(2027-01-11)')
  })

  it('accepts timestamps from the API', () => {
    expect(stopPeriodText(englishText as never, { status: 'grace', statusFromDate: '2027-01-11T00:00:00.000Z', statusToDate: '2027-01-10T00:00:00.000Z' }, fmtDay))
      .toBe('cancelled by the resume from D(2027-01-11)')
  })

  it('keeps the normal period text otherwise (one-day stop included)', () => {
    expect(stopPeriodText(englishText as never, { status: 'grace', statusFromDate: '2027-01-11', statusToDate: '2027-01-11', statusChargeBehavior: 'charge' }, fmtDay))
      .toBe('from D(2027-01-11) until D(2027-01-11) · charged')
  })
})

describe('assetChangeText (Walix item 4)', () => {
  it('names what happened to the device, with its status label', () => {
    expect(assetChangeText(englishText, { action: 'add_asset', status: 'pending' }, status)).toBe('device added (S(pending))')
    expect(assetChangeText(englishText, { action: 'retire_asset', status: 'returned' }, status)).toBe('device taken back (S(returned))')
    expect(assetChangeText(englishText, { action: 'retire_asset' }, status)).toBe('device taken back')
    expect(assetChangeText(englishText, { action: 'move_asset', status: 'delivered' }, status)).toBe('device kept for the new item')
    expect(assetChangeText(englishText, { action: 'add' }, status)).toBeNull()
  })

  it('is translated', () => {
    expect(assetChangeText(polish, { action: 'move_asset' }, status)).toBe('urządzenie zachowane dla nowej pozycji')
  })

  it('isAssetChangeAction knows the device entries only', () => {
    expect(['add_asset', 'retire_asset', 'move_asset'].every(isAssetChangeAction)).toBe(true)
    expect(isAssetChangeAction('add')).toBe(false)
    expect(isAssetChangeAction(undefined)).toBe(false)
  })
})
