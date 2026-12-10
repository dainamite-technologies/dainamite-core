/**
 * Spec 2026-12-10 CPQ dated fulfillment operations, UC-C2 (device details at
 * installation): the asset update and list routes, and the attribute rules on
 * the product attribute route.
 */
import { CpqProductAttribute, CpqProductSpecification } from '../../data/entities'
import { CpqCatalogRuleError } from '../../services/catalogRuleError'

const service: Record<string, jest.Mock> = {}
const em = { findOne: jest.fn(), create: jest.fn(), assign: jest.fn(), flush: jest.fn() }
const USER_ID = '77777777-7777-4777-8777-777777777777'
const ctx = {
  auth: { sub: USER_ID, tenantId: 'tenant' },
  tenantId: 'tenant',
  organizationId: 'org',
  em,
  container: { resolve: () => service },
}
jest.mock('../context', () => ({
  cpqContextError: jest.requireActual('../context').cpqContextError, resolveCpqRouteContext: jest.fn(async () => ctx) }))

import { GET as getAssets, PUT as putAsset, openApi as assetsOpenApi } from '../inventory/assets/route'
import { POST as postAttribute, PUT as putAttribute } from '../product-attributes/route'

const ASSET_ID = '11111111-1111-4111-8111-111111111111'
const SPEC_ID = '22222222-2222-4222-8222-222222222222'
const ATTRIBUTE_ID = '33333333-3333-4333-8333-333333333333'
const json = (url: string, method: string, body: unknown) =>
  new Request(`http://localhost${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

beforeEach(() => {
  for (const key of Object.keys(service)) delete service[key]
  jest.clearAllMocks()
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

describe('PUT /api/cpq/inventory/assets with a configuration patch (rule 7b)', () => {
  it('passes the patch and the operator to the service', async () => {
    service.updateAsset = jest.fn(async () => ({ id: ASSET_ID, configuration: { serial: 'ZTEG1234' } }))

    const res = await putAsset(json('/api/cpq/inventory/assets', 'PUT', { id: ASSET_ID, configuration: { serial: 'ZTEG1234' } }))

    expect(res.status).toBe(200)
    expect(service.updateAsset).toHaveBeenCalledWith(ASSET_ID, { configuration: { serial: 'ZTEG1234' } }, { organizationId: 'org', tenantId: 'tenant' }, { performedByUserId: USER_ID })
  })

  it('answers a refused value with 422 and keeps the code and params', async () => {
    const params = { attributeKey: 'serial', attributeName: 'Serial', value: 'ZTEG1234', assetCode: 'AST-1', subscriptionCode: 'SUB-1' }
    service.updateAsset = jest.fn(async () => {
      throw new CpqCatalogRuleError('cpq.asset.attribute_value_taken', 'Serial ZTEG1234 is already held by the device AST-1.', 422, undefined, params)
    })

    const res = await putAsset(json('/api/cpq/inventory/assets', 'PUT', { id: ASSET_ID, configuration: { serial: 'ZTEG1234' } }))

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'cpq.asset.attribute_value_taken', params })
  })

  it('documents the 422 refusals', () => {
    expect(assetsOpenApi.methods?.PUT?.errors?.map((e) => e.status)).toContain(422)
  })
})

describe('GET /api/cpq/inventory/assets by a device detail (rule 9)', () => {
  it('passes attributeKey and attributeValue to the list', async () => {
    service.listAssets = jest.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 }))

    const res = await getAssets(new Request('http://localhost/api/cpq/inventory/assets?attributeKey=serial&attributeValue=ZTEG1234'))

    expect(res.status).toBe(200)
    expect(service.listAssets).toHaveBeenCalledWith(expect.objectContaining({ attributeKey: 'serial', attributeValue: 'ZTEG1234' }), expect.anything())
  })
})

describe('product attribute rules (rules 6, 9)', () => {
  function mockSpec(isAssetizable: boolean) {
    em.findOne.mockImplementation(async (entity: unknown) => {
      if (entity === CpqProductSpecification) return { id: SPEC_ID, productId: 'product-1', code: 'FIBER', name: 'Fiber service', isAssetizable }
      return null
    })
  }

  it('POST refuses fulfillment_time on a specification that creates no assets, and saves nothing', async () => {
    mockSpec(false)
    const res = await postAttribute(json('/api/cpq/product-attributes', 'POST', {
      specId: SPEC_ID, code: 'serial', name: 'Serial', attributeType: 'text', resolutionTime: 'fulfillment_time',
    }))

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'cpq.attribute.fulfillment_time_not_assetizable', params: { specName: 'Fiber service', specCode: 'FIBER' } })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('POST creates a unique, searchable serial on an assetizable specification', async () => {
    mockSpec(true)
    em.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({ id: ATTRIBUTE_ID, ...data }))

    const res = await postAttribute(json('/api/cpq/product-attributes', 'POST', {
      specId: SPEC_ID, code: 'serial', name: 'Serial', attributeType: 'text', resolutionTime: 'fulfillment_time', isUnique: true, isSearchable: true,
    }))

    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ resolutionTime: 'fulfillment_time', isUnique: true, isSearchable: true })
    expect(em.create).toHaveBeenCalledWith(CpqProductAttribute, expect.objectContaining({ isUnique: true, isSearchable: true }))
  })

  it('PUT refuses the unique flag on a run-time attribute', async () => {
    em.findOne.mockImplementation(async (entity: unknown) =>
      entity === CpqProductAttribute
        ? { id: ATTRIBUTE_ID, specId: SPEC_ID, resolutionTime: 'run_time', attributeType: 'text', isUnique: false, isSearchable: false }
        : null,
    )

    const res = await putAttribute(json('/api/cpq/product-attributes', 'PUT', { id: ATTRIBUTE_ID, isUnique: true }))

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'cpq.attribute.flags_not_supported', params: { reason: 'not_fulfillment_time' } })
    expect(em.flush).not.toHaveBeenCalled()
  })
})
