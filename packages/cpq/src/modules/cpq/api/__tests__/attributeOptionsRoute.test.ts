/**
 * GET /api/cpq/attribute-options takes `specId` (specification attributes,
 * used by the design-time value editors) as well as the legacy `productId`.
 */
const getAttributeOptions = jest.fn(async (_params: Record<string, unknown>) => [{ value: 'gold', label: 'gold' }])
jest.mock('../../services/cpqValidationService', () => ({
  DefaultCpqValidationService: jest.fn().mockImplementation(() => ({ getAttributeOptions })),
}))
const ctx = { auth: { sub: 'user', tenantId: 'tenant' }, tenantId: 'tenant', organizationId: 'org', em: {}, container: { resolve: () => ({}) } }
jest.mock('../context', () => ({
  cpqContextError: jest.requireActual('../context').cpqContextError,
  resolveCpqRouteContext: jest.fn(async () => ctx),
}))

import { GET } from '../attribute-options/route'

const SPEC_ID = '22222222-2222-4222-8222-222222222222'
const get = (query: string) => GET(new Request(`http://localhost/api/cpq/attribute-options?${query}`))

beforeEach(() => jest.clearAllMocks())

describe('GET /api/cpq/attribute-options', () => {
  it('resolves a specification attribute by specId', async () => {
    const response = await get(`specId=${SPEC_ID}&attributeCode=tier&configuration=${encodeURIComponent('{"region":"eu"}')}`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [{ value: 'gold', label: 'gold' }] })
    expect(getAttributeOptions).toHaveBeenCalledWith(
      expect.objectContaining({ specId: SPEC_ID, attributeCode: 'tier', currentConfiguration: { region: 'eu' } }),
    )
    expect(getAttributeOptions.mock.calls[0][0]).not.toHaveProperty('productId')
  })

  it('still resolves a legacy product attribute by productId', async () => {
    expect((await get('productId=p-1&attributeCode=tier')).status).toBe(200)
    expect(getAttributeOptions).toHaveBeenCalledWith(expect.objectContaining({ productId: 'p-1', attributeCode: 'tier' }))
  })

  it.each(['attributeCode=tier', `specId=${SPEC_ID}`])('answers 400 for %s', async (query) => {
    expect((await get(query)).status).toBe(400)
    expect(getAttributeOptions).not.toHaveBeenCalled()
  })
})

describe('GET /api/cpq/attribute-options id validation', () => {
  it('answers 400, not 500, for a specId that is not a UUID', async () => {
    const res = await get('specId=not-a-uuid&attributeCode=tier')
    expect(res.status).toBe(400)
    expect(getAttributeOptions).not.toHaveBeenCalled()
  })
})
