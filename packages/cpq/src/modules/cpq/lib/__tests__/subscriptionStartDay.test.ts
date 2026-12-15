/**
 * UI test follow-up U5: a subscription sold without a service start date
 * showed "-" as its Start Date; the display falls back to the activation day
 * while the stored start date stays empty (ARC rules read it).
 */
import { subscriptionStartDay } from '../subscriptionStartDay'

describe('subscriptionStartDay', () => {
  it('uses the stored start date (date column day or ISO timestamp)', () => {
    expect(subscriptionStartDay({ startDate: '2026-12-01', activatedAt: '2026-12-05T10:00:00.000Z' })).toBe('2026-12-01')
    expect(subscriptionStartDay({ startDate: '2026-12-01T00:00:00.000Z', activatedAt: null })).toBe('2026-12-01')
    expect(subscriptionStartDay({ startDate: new Date('2026-12-01T00:00:00.000Z') })).toBe('2026-12-01')
  })

  it('falls back to the UTC activation day when there is no start date', () => {
    expect(subscriptionStartDay({ startDate: null, activatedAt: '2026-12-05T23:30:00.000Z' })).toBe('2026-12-05')
    expect(subscriptionStartDay({ activatedAt: new Date('2026-12-05T00:00:00.000Z') })).toBe('2026-12-05')
    expect(subscriptionStartDay({ startDate: '', activatedAt: '2026-12-05T08:00:00.000Z' })).toBe('2026-12-05')
  })

  it('falls back past an invalid start date', () => {
    expect(subscriptionStartDay({ startDate: 'not a date', activatedAt: '2026-12-05T08:00:00.000Z' })).toBe('2026-12-05')
  })

  it('is null when neither is set (pending subscription)', () => {
    expect(subscriptionStartDay({ startDate: null, activatedAt: null })).toBeNull()
    expect(subscriptionStartDay({})).toBeNull()
    expect(subscriptionStartDay({ startDate: null, activatedAt: 'garbage' })).toBeNull()
  })
})
