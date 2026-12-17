const activateOrder = jest.fn()
const getActivationGuardContext = jest.fn()
const runCpqMutationGuards = jest.fn()
const runAfterSuccess = jest.fn()

jest.mock('../../../../context', () => ({
  // Auth / organization present in every case here → no context error.
  cpqContextError: jest.fn(() => null),
  resolveCpqRouteContext: jest.fn().mockResolvedValue({
    auth: { sub: '77777777-7777-4777-8777-777777777777', tenantId: 't-1' },
    organizationId: 'org-1',
    tenantId: 't-1',
    container: { resolve: (name: string) => (name === 'cpqOrderService' ? { activateOrder, getActivationGuardContext } : undefined) },
  }),
}))

jest.mock('../../../../_helpers/quoteMutationGuard', () => ({
  CPQ_ORDER_RESOURCE_KIND: 'cpq.order',
  runCpqMutationGuards: (...args: unknown[]) => runCpqMutationGuards(...args),
}))

import { POST, openApi } from '../route'

const ORDER_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '77777777-7777-4777-8777-777777777777'

beforeEach(() => {
  getActivationGuardContext.mockReset()
  getActivationGuardContext.mockResolvedValue({ quoteType: 'new', effectiveDate: null })
})
const params = { params: Promise.resolve({ orderId: ORDER_ID }) }

function postActivate(body?: unknown): Request {
  return new Request(`http://localhost/api/cpq/orders/${ORDER_ID}/activate`, {
    method: 'POST',
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
}

describe('POST /api/cpq/orders/{orderId}/activate — mutation guards', () => {
  beforeEach(() => {
    activateOrder.mockReset()
    activateOrder.mockResolvedValue({ id: ORDER_ID, cpqStatus: 'active' })
    runAfterSuccess.mockReset()
    runCpqMutationGuards.mockReset()
  })

  it('runs the guards with the activate action, activates, then runs the after-success hooks', async () => {
    runCpqMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess })

    const res = await POST(postActivate(), params)

    expect(res.status).toBe(200)
    expect(runCpqMutationGuards).toHaveBeenCalledWith(expect.anything(), expect.any(Request), {
      resourceKind: 'cpq.order',
      resourceId: ORDER_ID,
      operation: 'update',
      mutationPayload: { action: 'activate', orderId: ORDER_ID },
    })
    expect(activateOrder).toHaveBeenCalledWith(
      ORDER_ID,
      { organizationId: 'org-1', tenantId: 't-1' },
      { activationDate: undefined, activateSubscription: undefined, performedByUserId: USER_ID },
    )
    expect(runAfterSuccess).toHaveBeenCalledTimes(1)
    expect(runCpqMutationGuards.mock.invocationCallOrder[0]).toBeLessThan(activateOrder.mock.invocationCallOrder[0])
  })

  it('passes a blocking guard’s status and body through and does not activate', async () => {
    const body = {
      error: 'Activating earlier is blocked.',
      code: 'some_addon.activation_blocked',
      earliestActivationDate: '2026-11-20',
    }
    runCpqMutationGuards.mockResolvedValue({ ok: false, response: Response.json(body, { status: 422 }) })

    const res = await POST(postActivate(), params)

    expect(res.status).toBe(422)
    expect(await res.json()).toEqual(body)
    expect(activateOrder).not.toHaveBeenCalled()
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  it('does not run after-success hooks when the activation fails', async () => {
    runCpqMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess })
    activateOrder.mockRejectedValue(Object.assign(new Error('Cannot activate'), { name: 'OrderError', status: 409 }))

    const res = await POST(postActivate(), params)

    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  it('documents the guard 422 in openApi', () => {
    const errors = openApi.methods?.POST?.errors ?? []
    expect(errors.map((e) => e.status)).toEqual(expect.arrayContaining([404, 409, 422]))
  })
})

describe('POST /api/cpq/orders/{orderId}/activate: installation date body (spec 2026-12-10 UC-C1)', () => {
  beforeEach(() => {
    activateOrder.mockReset()
    activateOrder.mockResolvedValue({ id: ORDER_ID, cpqStatus: 'active' })
    runAfterSuccess.mockReset()
    runCpqMutationGuards.mockReset()
    runCpqMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess })
  })

  it('passes the date and activateSubscription to the service, and the date to the guards', async () => {
    const res = await POST(postActivate({ activationDate: '2026-12-05', activateSubscription: true }), params)

    expect(res.status).toBe(200)
    expect(runCpqMutationGuards).toHaveBeenCalledWith(expect.anything(), expect.any(Request), expect.objectContaining({
      mutationPayload: { action: 'activate', orderId: ORDER_ID, activationDate: '2026-12-05' },
    }))
    expect(activateOrder).toHaveBeenCalledWith(ORDER_ID, { organizationId: 'org-1', tenantId: 't-1' }, {
      activationDate: '2026-12-05',
      activateSubscription: true,
      performedByUserId: USER_ID,
    })
  })

  it('an empty JSON body activates as before', async () => {
    const res = await POST(postActivate({}), params)
    expect(res.status).toBe(200)
    expect(activateOrder).toHaveBeenCalledWith(ORDER_ID, expect.anything(), { activationDate: undefined, activateSubscription: undefined, performedByUserId: USER_ID })
  })

  it.each([['2026-12-5'], ['2026-02-30'], ['yesterday']])('refuses activationDate %s with 400 before any guard or write', async (activationDate) => {
    const res = await POST(postActivate({ activationDate }), params)
    expect(res.status).toBe(400)
    expect(runCpqMutationGuards).not.toHaveBeenCalled()
    expect(activateOrder).not.toHaveBeenCalled()
  })

  it('refuses invalid JSON with 400', async () => {
    const res = await POST(postActivate('{not json'), params)
    expect(res.status).toBe(400)
    expect(activateOrder).not.toHaveBeenCalled()
  })

  it('answers the coded out-of-range refusal with 422, code and params, and runs no after-success hook', async () => {
    const { CpqCatalogRuleError } = jest.requireActual('../../../../../services/catalogRuleError')
    const params422 = { activationDate: '2026-12-20', orderDate: '2026-12-01', today: '2026-12-09', reason: 'after_today' }
    activateOrder.mockRejectedValue(new CpqCatalogRuleError('cpq.order.activation_date_out_of_range', 'Activation date 2026-12-20 is after today (2026-12-09).', 422, undefined, params422))

    const res = await POST(postActivate({ activationDate: '2026-12-20' }), params)

    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({
      error: 'cpq.order.activation_date_out_of_range: Activation date 2026-12-20 is after today (2026-12-09).',
      code: 'cpq.order.activation_date_out_of_range',
      params: params422,
    })
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  it('documents the optional body in openApi', () => {
    expect(openApi.methods?.POST?.requestBody).toBeDefined()
  })
})

describe('POST /api/cpq/orders/{orderId}/activate: device details (spec 2026-12-10 UC-C2)', () => {
  beforeEach(() => {
    activateOrder.mockReset()
    activateOrder.mockResolvedValue({ id: ORDER_ID, cpqStatus: 'active' })
    runAfterSuccess.mockReset()
    runCpqMutationGuards.mockReset()
    runCpqMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess })
  })

  it('passes fulfillmentValues per order line to the service', async () => {
    const fulfillmentValues = { 'line-ont': { serial: 'ZTEG1234' } }
    const res = await POST(postActivate({ fulfillmentValues }), params)

    expect(res.status).toBe(200)
    expect(activateOrder).toHaveBeenCalledWith(ORDER_ID, { organizationId: 'org-1', tenantId: 't-1' }, {
      activationDate: undefined,
      activateSubscription: undefined,
      performedByUserId: USER_ID,
      fulfillmentValues,
    })
  })

  it('refuses fulfillmentValues that are not a map of maps with 400 before any write', async () => {
    const res = await POST(postActivate({ fulfillmentValues: { 'line-ont': 'ZTEG1234' } }), params)
    expect(res.status).toBe(400)
    expect(activateOrder).not.toHaveBeenCalled()
  })

  it('answers a serial already installed elsewhere with 422, code and params naming the holder', async () => {
    const { CpqCatalogRuleError } = jest.requireActual('../../../../../services/catalogRuleError')
    const taken = { attributeKey: 'serial', attributeName: 'Serial', value: 'ZTEG1234', assetCode: 'AST-1', subscriptionCode: 'SUB-1', subscriptionName: 'Fiber 300' }
    activateOrder.mockRejectedValue(new CpqCatalogRuleError('cpq.asset.attribute_value_taken', 'Serial ZTEG1234 is already held by the device AST-1.', 422, undefined, taken))

    const res = await POST(postActivate({ fulfillmentValues: { 'line-ont': { serial: 'ZTEG1234' } } }), params)

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'cpq.asset.attribute_value_taken', params: taken })
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })
})

describe('POST /api/cpq/orders/{orderId}/activate: amend effective date and performer (spec 2026-12-10 UC-C5, CA2)', () => {
  beforeEach(() => {
    activateOrder.mockReset()
    activateOrder.mockResolvedValue({ id: ORDER_ID, cpqStatus: 'active' })
    runAfterSuccess.mockReset()
    runCpqMutationGuards.mockReset()
    runCpqMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess })
  })

  it('tells the guards the amend effective date of the order', async () => {
    getActivationGuardContext.mockResolvedValue({ quoteType: 'amend', effectiveDate: '2026-12-20' })

    const res = await POST(postActivate(), params)

    expect(res.status).toBe(200)
    expect(getActivationGuardContext).toHaveBeenCalledWith(ORDER_ID, { organizationId: 'org-1', tenantId: 't-1' })
    expect(runCpqMutationGuards).toHaveBeenCalledWith(expect.anything(), expect.any(Request), expect.objectContaining({
      mutationPayload: { action: 'activate', orderId: ORDER_ID, effectiveDate: '2026-12-20' },
    }))
  })

  it('sends no effectiveDate for an undated amendment, a cancel order or a missing order', async () => {
    for (const context of [{ quoteType: 'amend', effectiveDate: null }, { quoteType: 'cancel', effectiveDate: null }, null]) {
      runCpqMutationGuards.mockClear()
      getActivationGuardContext.mockResolvedValue(context)
      await POST(postActivate(), params)
      expect(runCpqMutationGuards).toHaveBeenCalledWith(expect.anything(), expect.any(Request), expect.objectContaining({
        mutationPayload: { action: 'activate', orderId: ORDER_ID },
      }))
    }
  })

  it('passes the authenticated user as the performer of the activation', async () => {
    await POST(postActivate(), params)
    expect(activateOrder).toHaveBeenCalledWith(ORDER_ID, expect.anything(), expect.objectContaining({ performedByUserId: USER_ID }))
  })

  it('an effectiveDate in the body overrides the amend date: guards and service get it', async () => {
    getActivationGuardContext.mockResolvedValue({ quoteType: 'amend', effectiveDate: '2026-12-08' })

    const res = await POST(postActivate({ effectiveDate: '2026-12-12' }), params)

    expect(res.status).toBe(200)
    expect(runCpqMutationGuards).toHaveBeenCalledWith(expect.anything(), expect.any(Request), expect.objectContaining({
      mutationPayload: { action: 'activate', orderId: ORDER_ID, effectiveDate: '2026-12-12' },
    }))
    expect(activateOrder).toHaveBeenCalledWith(ORDER_ID, expect.anything(), expect.objectContaining({ effectiveDate: '2026-12-12' }))
  })

  it('effectiveDate null clears the amend date: no date for the guards, null for the service', async () => {
    getActivationGuardContext.mockResolvedValue({ quoteType: 'amend', effectiveDate: '2026-12-08' })

    const res = await POST(postActivate({ effectiveDate: null }), params)

    expect(res.status).toBe(200)
    expect(runCpqMutationGuards).toHaveBeenCalledWith(expect.anything(), expect.any(Request), expect.objectContaining({
      mutationPayload: { action: 'activate', orderId: ORDER_ID },
    }))
    expect(activateOrder).toHaveBeenCalledWith(ORDER_ID, expect.anything(), expect.objectContaining({ effectiveDate: null }))
  })

  it('without effectiveDate the service keeps the order date (no override key)', async () => {
    getActivationGuardContext.mockResolvedValue({ quoteType: 'amend', effectiveDate: '2026-12-20' })
    await POST(postActivate({}), params)
    expect(activateOrder.mock.calls[0][2]).not.toHaveProperty('effectiveDate')
  })

  it('refuses effectiveDate on an order that is not an amendment with 400, before guards and writes', async () => {
    for (const quoteType of ['new', 'cancel', 'renew']) {
      activateOrder.mockClear()
      runCpqMutationGuards.mockClear()
      getActivationGuardContext.mockResolvedValue({ quoteType, effectiveDate: null })

      const res = await POST(postActivate({ effectiveDate: '2026-12-12' }), params)

      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: 'Validation error', details: { fieldErrors: { effectiveDate: [expect.any(String)] } } })
      expect(runCpqMutationGuards).not.toHaveBeenCalled()
      expect(activateOrder).not.toHaveBeenCalled()
    }
  })

  it('refuses a malformed effectiveDate with 400', async () => {
    getActivationGuardContext.mockResolvedValue({ quoteType: 'amend', effectiveDate: null })
    const res = await POST(postActivate({ effectiveDate: '2026-02-30' }), params)
    expect(res.status).toBe(400)
    expect(activateOrder).not.toHaveBeenCalled()
  })

  it('documents the effectiveDate override in openApi', () => {
    const post = openApi.methods.POST as { description?: string; requestBody?: { schema: { shape: Record<string, unknown> } } }
    expect(post.description).toContain('`effectiveDate` (amend orders only')
    expect(post.requestBody?.schema.shape).toHaveProperty('effectiveDate')
  })

  it('answers the coded effective-date refusal with 422, code and params', async () => {
    const { CpqCatalogRuleError } = jest.requireActual('../../../../../services/catalogRuleError')
    const refusal = { effectiveDate: '2026-12-08', processingDate: '2026-12-10', today: '2026-12-10', reason: 'before_processing_date' }
    activateOrder.mockRejectedValue(new CpqCatalogRuleError('cpq.arc.effective_date_out_of_range', 'Effective date 2026-12-08 is before the processing date (2026-12-10).', 422, undefined, refusal))

    const res = await POST(postActivate(), params)

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'cpq.arc.effective_date_out_of_range', params: refusal })
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })
})
