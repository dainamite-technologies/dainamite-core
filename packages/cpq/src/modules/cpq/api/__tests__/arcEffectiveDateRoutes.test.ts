/**
 * Spec 2026-12-10 CPQ dated fulfillment operations, UC-C5 (amend with an
 * effective date): the amend-meta route, `effectiveDate` on from-subscription,
 * and the performer on the change-log route.
 */
import { CpqCatalogRuleError } from '../../services/catalogRuleError'

const service: Record<string, jest.Mock> = {}
const em = {}
const ctx = {
  auth: { sub: '77777777-7777-4777-8777-777777777777', tenantId: 'tenant' },
  tenantId: 'tenant',
  organizationId: 'org',
  em,
  container: { resolve: () => service },
}
jest.mock('../context', () => ({
  cpqContextError: jest.requireActual('../context').cpqContextError, resolveCpqRouteContext: jest.fn(async () => ctx) }))

const findWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

import { POST as postAmendMeta, metadata as amendMetaMetadata, openApi as amendMetaOpenApi } from '../quotes/[quoteId]/amend-meta/route'
import { POST as postFromSubscription } from '../quotes/from-subscription/route'
import { GET as getChangeLog } from '../inventory/subscriptions/[subscriptionId]/change-log/route'

const QUOTE_ID = '11111111-1111-4111-8111-111111111111'
const SUB_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const SCOPE = { organizationId: 'org', tenantId: 'tenant' }
const json = (url: string, body: unknown) =>
  new Request(`http://localhost${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const refusal = (reason: string) => new CpqCatalogRuleError(
  'cpq.arc.effective_date_out_of_range', `Effective date refused (${reason}).`, 422, undefined,
  { effectiveDate: '2026-12-01', processingDate: '2026-12-10', today: '2026-12-10', reason },
)

beforeEach(() => {
  for (const key of Object.keys(service)) delete service[key]
  jest.clearAllMocks()
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

describe('POST /api/cpq/quotes/{quoteId}/amend-meta', () => {
  const params = { params: Promise.resolve({ quoteId: QUOTE_ID }) }

  it('is guarded by cpq.arc.amend.manage and documents the 422', () => {
    expect(amendMetaMetadata.POST).toEqual({ requireAuth: true, requireFeatures: ['cpq.arc.amend.manage'] })
    expect((amendMetaOpenApi.methods?.POST?.errors ?? []).map((error) => error.status)).toEqual(expect.arrayContaining([400, 404, 409, 422]))
  })

  it('sets and clears the date through the service', async () => {
    service.setAmendMeta = jest.fn(async () => ({ id: QUOTE_ID, arcEffectiveDate: '2026-12-20' }))
    const res = await postAmendMeta(json(`/api/cpq/quotes/${QUOTE_ID}/amend-meta`, { effectiveDate: '2026-12-20' }), params)
    expect(res.status).toBe(200)
    expect(service.setAmendMeta).toHaveBeenCalledWith(QUOTE_ID, { effectiveDate: '2026-12-20' }, SCOPE)

    await postAmendMeta(json(`/api/cpq/quotes/${QUOTE_ID}/amend-meta`, { effectiveDate: null }), params)
    expect(service.setAmendMeta).toHaveBeenLastCalledWith(QUOTE_ID, { effectiveDate: null }, SCOPE)
  })

  it.each([[{}], [{ effectiveDate: '2026-02-30' }], [{ effectiveDate: '20 Dec' }]])('refuses %j with 400', async (body) => {
    service.setAmendMeta = jest.fn()
    const res = await postAmendMeta(json(`/api/cpq/quotes/${QUOTE_ID}/amend-meta`, body), params)
    expect(res.status).toBe(400)
    expect(service.setAmendMeta).not.toHaveBeenCalled()
  })

  it('answers an out-of-range date with 422, code and params', async () => {
    service.setAmendMeta = jest.fn(async () => { throw refusal('before_processing_date') })
    const res = await postAmendMeta(json(`/api/cpq/quotes/${QUOTE_ID}/amend-meta`, { effectiveDate: '2026-12-01' }), params)
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({
      code: 'cpq.arc.effective_date_out_of_range',
      params: { reason: 'before_processing_date', processingDate: '2026-12-10' },
    })
  })
})

describe('POST /api/cpq/quotes/from-subscription with effectiveDate', () => {
  it('passes the amend effective date to the service', async () => {
    service.createQuoteFromSubscription = jest.fn(async () => ({ quoteId: 'sq-1', cpqConfigId: QUOTE_ID }))
    const res = await postFromSubscription(json('/api/cpq/quotes/from-subscription', { subscriptionId: SUB_ID, type: 'amend', effectiveDate: '2026-12-20' }))
    expect(res.status).toBe(201)
    expect(service.createQuoteFromSubscription).toHaveBeenCalledWith(
      { subscriptionId: SUB_ID, type: 'amend', renewTerm: undefined, effectiveDate: '2026-12-20' },
      SCOPE,
    )
  })

  it('without a date behaves as before (null)', async () => {
    service.createQuoteFromSubscription = jest.fn(async () => ({ quoteId: 'sq-1', cpqConfigId: QUOTE_ID }))
    await postFromSubscription(json('/api/cpq/quotes/from-subscription', { subscriptionId: SUB_ID, type: 'amend' }))
    expect(service.createQuoteFromSubscription).toHaveBeenCalledWith(expect.objectContaining({ effectiveDate: null }), SCOPE)
  })

  it('refuses an effective date on a cancel quote with 400', async () => {
    service.createQuoteFromSubscription = jest.fn()
    const res = await postFromSubscription(json('/api/cpq/quotes/from-subscription', { subscriptionId: SUB_ID, type: 'cancel', effectiveDate: '2026-12-20' }))
    expect(res.status).toBe(400)
    expect(service.createQuoteFromSubscription).not.toHaveBeenCalled()
  })

  it('answers an out-of-range date with 422, code and params', async () => {
    service.createQuoteFromSubscription = jest.fn(async () => { throw refusal('after_today') })
    const res = await postFromSubscription(json('/api/cpq/quotes/from-subscription', { subscriptionId: SUB_ID, type: 'amend', effectiveDate: '2026-12-01' }))
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'cpq.arc.effective_date_out_of_range', params: { reason: 'after_today' } })
  })
})

describe('GET /api/cpq/inventory/subscriptions/{id}/change-log: performer (rule 12)', () => {
  it('adds the performer name and email, with one batched user read', async () => {
    service.listChangeLog = jest.fn(async () => ({
      items: [
        { id: 'log-1', changeType: 'amend', performedByUserId: USER_ID, performedAt: '2026-12-10T09:00:00.000Z', effectiveAt: '2026-12-20T00:00:00.000Z' },
        { id: 'log-2', changeType: 'status', performedByUserId: null, performedAt: null, effectiveAt: '2026-12-01T00:15:00.000Z' },
      ],
      total: 2, page: 1, pageSize: 50, totalPages: 1,
    }))
    findWithDecryption.mockResolvedValue([{ id: USER_ID, name: ' Ola Operator ', email: 'ola@example.com' }])

    const res = await getChangeLog(new Request(`http://localhost/api/cpq/inventory/subscriptions/${SUB_ID}/change-log`), { params: Promise.resolve({ subscriptionId: SUB_ID }) })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items[0]).toMatchObject({ id: 'log-1', performedByName: 'Ola Operator', performedByEmail: 'ola@example.com', performedAt: '2026-12-10T09:00:00.000Z' })
    expect(body.items[1]).toMatchObject({ id: 'log-2', performedByName: null, performedByEmail: null })
    expect(body.total).toBe(2)
    expect(findWithDecryption).toHaveBeenCalledTimes(1)
    expect(findWithDecryption.mock.calls[0][2]).toEqual({ id: { $in: [USER_ID] }, tenantId: 'tenant' })
  })
})
