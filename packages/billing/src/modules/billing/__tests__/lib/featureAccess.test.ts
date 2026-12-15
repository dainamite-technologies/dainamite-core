/**
 * Walix iteration 2, B3: the operator role (no `billing.credit.view`, no
 * `billing.settings.view`) opened the Balance tab and got an "Access denied"
 * toast plus an uncaught `ForbiddenError`. The framework toasts on every 403
 * before the caller can catch it, so the panel decides from the shell's
 * granted features whether to call a route at all.
 */
import { featureAccessOf, mayCall, QUIET_FORBIDDEN_HEADERS } from '../../lib/featureAccess'

const operator = {
  grantedFeatures: [
    'billing.account.view',
    'billing.balance.view',
    'billing.funding.view',
    'billing.funding.manage',
    'billing.invoice.view',
  ],
}

describe('featureAccessOf', () => {
  it('denies a feature the loaded payload does not grant', () => {
    expect(featureAccessOf({ payload: operator, isLoading: false }, 'billing.credit.view')).toBe('denied')
    expect(featureAccessOf({ payload: operator, isLoading: false }, 'billing.settings.view')).toBe('denied')
  })

  it('grants a listed feature, and a wildcard grant', () => {
    expect(featureAccessOf({ payload: operator, isLoading: false }, 'billing.funding.view')).toBe('granted')
    expect(featureAccessOf({ payload: { grantedFeatures: ['billing.*'] }, isLoading: true }, 'billing.credit.view')).toBe('granted')
  })

  it('waits while the payload loads, and is unknown without one', () => {
    expect(featureAccessOf({ payload: null, isLoading: true }, 'billing.credit.view')).toBe('pending')
    expect(featureAccessOf({ payload: null, isLoading: false }, 'billing.credit.view')).toBe('unknown')
  })
})

describe('mayCall', () => {
  it('calls when granted or unknown (quietly), never when denied or pending', () => {
    expect(mayCall('granted')).toBe(true)
    expect(mayCall('unknown')).toBe(true)
    expect(mayCall('denied')).toBe(false)
    expect(mayCall('pending')).toBe(false)
  })
})

describe('QUIET_FORBIDDEN_HEADERS', () => {
  it('is the apiFetch opt-out that returns a 403 instead of toasting and throwing', () => {
    expect(QUIET_FORBIDDEN_HEADERS).toEqual({ 'x-om-forbidden-redirect': '0' })
  })
})

describe('framework contract: apiCall on a 403 naming a feature', () => {
  const originalFetch = globalThis.fetch
  beforeEach(() => {
    globalThis.fetch = jest.fn(async () =>
      new Response(JSON.stringify({ error: 'Forbidden', requiredFeatures: ['billing.credit.view'] }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('throws ForbiddenError without the quiet header (why a catch alone is not enough)', async () => {
    const { apiCall } = await import('@open-mercato/ui/backend/utils/apiCall')
    await expect(apiCall('/api/billing/accounts/a-1/credit-status')).rejects.toMatchObject({ name: 'ForbiddenError' })
  })

  it('returns the 403 as a plain result with the quiet header', async () => {
    const { apiCall } = await import('@open-mercato/ui/backend/utils/apiCall')
    const call = await apiCall('/api/billing/accounts/a-1/credit-status', { headers: { ...QUIET_FORBIDDEN_HEADERS } })
    expect(call.ok).toBe(false)
    expect(call.status).toBe(403)
  })
})
