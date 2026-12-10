import { accountFieldErrorsText, graceDaysPayload } from '../../components/account/accountRow'
import { billingAccountUpdateSchema, billingSettingsUpdateSchema, GRACE_DAYS_ERROR } from '../../data/validators'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ACCOUNT = '33333333-3333-4333-8333-333333333333'

describe('graceDaysPayload (spec 2026-12-10 BD3)', () => {
  it('sends blank as null (organization default)', () => {
    expect(graceDaysPayload('')).toBeNull()
    expect(graceDaysPayload('   ')).toBeNull()
  })

  it('sends a value as entered, out-of-range included, so the server can refuse it', () => {
    expect(graceDaysPayload('0')).toBe(0)
    expect(graceDaysPayload(' 27 ')).toBe(27)
    expect(graceDaysPayload('30')).toBe(30)
    expect(graceDaysPayload('-1')).toBe(-1)
    expect(graceDaysPayload('2.5')).toBe(2.5)
    expect(graceDaysPayload('abc')).toBe('abc')
  })

  it('is refused by the account and settings validators with the i18n key', () => {
    const base = { tenantId: TENANT, organizationId: ORG }
    for (const bad of [30, -1, 2.5, 'abc']) {
      expect(() => billingAccountUpdateSchema.parse({ ...base, id: ACCOUNT, renewalGraceDays: bad })).toThrow(GRACE_DAYS_ERROR)
      expect(() => billingSettingsUpdateSchema.parse({ ...base, defaultInstallationGraceDays: bad })).toThrow(GRACE_DAYS_ERROR)
    }
    expect(billingAccountUpdateSchema.parse({ ...base, id: ACCOUNT, renewalGraceDays: null }).renewalGraceDays).toBeNull()
    expect(billingAccountUpdateSchema.parse({ ...base, id: ACCOUNT, installationGraceDays: 27 }).installationGraceDays).toBe(27)
  })
})

describe('accountFieldErrorsText', () => {
  const t = (key: string, fallback?: string) => (key === GRACE_DAYS_ERROR ? 'Podaj pełne dni od 0 do 27' : fallback ?? key)

  it('labels the grace fields and translates i18n-key messages', () => {
    expect(accountFieldErrorsText({ renewalGraceDays: GRACE_DAYS_ERROR, name: 'Required' }, t)).toBe(
      'Renewal grace (days): Podaj pełne dni od 0 do 27; name: Required',
    )
  })

  it('returns null without field errors', () => {
    expect(accountFieldErrorsText(undefined, t)).toBeNull()
    expect(accountFieldErrorsText({}, t)).toBeNull()
  })
})
