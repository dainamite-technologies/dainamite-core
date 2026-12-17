import {
  accountFieldErrorsText,
  accountFormResetKey,
  graceDaysPayload,
  toFormValues,
  type AccountRow,
} from '../../components/account/accountRow'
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

describe('accountFormResetKey', () => {
  const row: AccountRow = {
    id: ACCOUNT,
    customer_id: 'cust-1',
    customer_kind: 'company',
    name: 'Prepaid account',
    currency_code: 'EUR',
    bill_cycle: 'monthly',
    bill_cycle_interval: 1,
    bill_cycle_day: '5',
    invoice_email: 'inv@example.com',
    invoice_language: 'en',
    tax_id: null,
    invoice_address: { line1: 'ul. Testowa 1', city: 'Warszawa', postal_code: '00-001', country: 'PL' },
    next_bill_date: '2027-01-05',
    last_bill_date: null,
    billing_mode: 'prepaid',
    credit_limit: '0.0000',
    payment_terms_days: null,
    renewal_grace_days: null,
    installation_grace_days: null,
    auto_send_invoice: false,
    is_active: true,
    created_at: '2026-12-10T10:00:00.000Z',
    updated_at: '2026-12-10T10:00:00.000Z',
  }

  it('stays the same when the page re-renders with a new object of the same row', () => {
    // A refused save re-renders the page: the form must keep what the operator typed.
    expect(accountFormResetKey(toFormValues(row))).toBe(accountFormResetKey(toFormValues({ ...row })))
  })

  it('changes when the saved row changes, so the form takes the new values', () => {
    expect(accountFormResetKey(toFormValues({ ...row, renewal_grace_days: 3 }))).not.toBe(accountFormResetKey(toFormValues(row)))
  })

  it('has one key for no initial values (create form)', () => {
    expect(accountFormResetKey(undefined)).toBe('null')
  })
})
