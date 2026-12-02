/**
 * Catalog rules through the routes (XD-187 V-REL-1..5, V-OFF-2..6,
 * SPEC_IN_USE; XD-223 V-SPEC-5, V-OFF-8, SLOT_HAS_COMPONENTS): each violation answers 400 / 409 with
 * `{ error: '<code>: ...', code }`, never 500, and nothing is flushed.
 * The rules run in the real services on an in-memory EM.
 */
import { CatalogOffer } from '@open-mercato/core/modules/catalog/data/entities'
import {
  CpqBundleSlot,
  CpqInventorySubscription,
  CpqInventorySubscriptionItem,
  CpqOfferingComponent,
  CpqProductAttribute,
  CpqProductOffering,
  CpqProductRelationship,
  CpqProductSpecification,
} from '../../data/entities'
import { DefaultCpqProductService } from '../../services/cpqProductService'
import { DefaultCpqBundleService } from '../../services/cpqBundleService'
import { DefaultCpqCatalogRulesService } from '../../services/cpqCatalogRulesService'
import { fakeCatalogEm, type Row } from '../../services/__tests__/_helpers/fakeCatalogEm'

let tables = new Map<unknown, Row[]>()
let em = fakeCatalogEm(tables)
const ctx = {
  auth: { sub: 'user', tenantId: 'tenant' },
  tenantId: 'tenant',
  organizationId: 'org',
  get em() {
    return em
  },
  container: {
    resolve: (name: string) => {
      if (name === 'cpqBundleService') return new DefaultCpqBundleService(em as never)
      if (name === 'cpqCatalogRulesService') return new DefaultCpqCatalogRulesService(em as never)
      return new DefaultCpqProductService(em as never)
    },
  },
}
jest.mock('../context', () => ({
  cpqContextError: jest.requireActual('../context').cpqContextError,
  resolveCpqRouteContext: jest.fn(async () => ctx),
}))

import { POST as postRelationship, PUT as putRelationship } from '../product-relationships/route'
import { DELETE as deleteOffering, POST as postOffering, PUT as putOffering } from '../product-offerings/route'
import { DELETE as deleteSpecification, PUT as putSpecification } from '../product-specifications/route'
import { DELETE as deleteComponent, POST as postComponent, PUT as putComponent } from '../offering-components/route'
import { DELETE as deleteSlot, POST as postSlot, PUT as putSlot } from '../bundle-slots/route'

const A = 'aaaaaaaa-0000-4000-8000-000000000001'
const B = 'aaaaaaaa-0000-4000-8000-000000000002'
const BUNDLE_SPEC = 'aaaaaaaa-0000-4000-8000-000000000003'
const REL_ID = 'cccccccc-0000-4000-8000-000000000001'
const OFFERING_ID = 'dddddddd-0000-4000-8000-000000000001'
const CATALOG_OFFER_ID = 'eeeeeeee-0000-4000-8000-000000000001'

function request(path: string, method: string, body: unknown) {
  return new Request(`http://localhost/api/cpq/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function expectRule(response: Response, status: number, code: string) {
  expect(response.status).toBe(status)
  const body = await response.json()
  expect(body.code).toBe(code)
  expect(body.error).toMatch(new RegExp(`^${code}: `))
  expect(em.flush).not.toHaveBeenCalled()
  return body
}

function seed(entries: Array<[unknown, Row[]]>) {
  tables = new Map<unknown, Row[]>(entries)
  em = fakeCatalogEm(tables)
}

const simpleSpec = (id: string, extra: Row = {}) => ({ id, code: `S-${id.slice(-1)}`, productId: `prod-${id.slice(-1)}`, specType: 'simple', lifecycleStatus: 'active', isActive: true, ...extra })
const bundleSpec = { ...simpleSpec(BUNDLE_SPEC), specType: 'bundle' }

beforeEach(() => {
  seed([[CpqProductSpecification, [simpleSpec(A), simpleSpec(B), bundleSpec]]])
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

describe('POST / PUT /api/cpq/product-relationships', () => {
  const post = (body: Row) => postRelationship(request('product-relationships', 'POST', body))
  const put = (body: Row) => putRelationship(request('product-relationships', 'PUT', body))

  it('creates a valid relationship', async () => {
    const response = await post({ sourceSpecId: A, targetSpecId: B, relationshipType: 'requires' })
    expect(response.status).toBe(201)
    expect(em.flush).toHaveBeenCalled()
  })

  it('V-REL-1: 400 for a self-relationship', async () => {
    await expectRule(await post({ sourceSpecId: A, targetSpecId: A, relationshipType: 'requires' }), 400, 'V-REL-1')
  })

  it('V-REL-2: 400 for a parent_child cycle', async () => {
    tables.set(CpqProductRelationship, [{ id: REL_ID, sourceSpecId: A, targetSpecId: B, relationshipType: 'parent_child', cardinalityMin: 0 }])
    await expectRule(await post({ sourceSpecId: B, targetSpecId: A, relationshipType: 'parent_child' }), 400, 'V-REL-2')
  })

  it('V-REL-3: 400 for requires next to excludes', async () => {
    tables.set(CpqProductRelationship, [{ id: REL_ID, sourceSpecId: B, targetSpecId: A, relationshipType: 'excludes', cardinalityMin: 0 }])
    await expectRule(await post({ sourceSpecId: A, targetSpecId: B, relationshipType: 'requires' }), 400, 'V-REL-3')
  })

  it('V-REL-4: 400 for a negative cardinalityMin', async () => {
    await expectRule(await post({ sourceSpecId: A, targetSpecId: B, relationshipType: 'parent_child', cardinalityMin: -1 }), 400, 'V-REL-4')
  })

  it('V-REL-5: 400 for cardinalityMax below cardinalityMin', async () => {
    await expectRule(await post({ sourceSpecId: A, targetSpecId: B, relationshipType: 'parent_child', cardinalityMin: 2, cardinalityMax: 1 }), 400, 'V-REL-5')
  })

  it('400 SPEC_NOT_FOUND for a specification outside the organization', async () => {
    await expectRule(await post({ sourceSpecId: A, targetSpecId: 'ffffffff-0000-4000-8000-000000000009', relationshipType: 'requires' }), 400, 'SPEC_NOT_FOUND')
  })

  it('409 RELATIONSHIP_EXISTS for a live duplicate (was a 500 from the unique index)', async () => {
    tables.set(CpqProductRelationship, [{ id: REL_ID, sourceSpecId: A, targetSpecId: B, relationshipType: 'requires', cardinalityMin: 0 }])
    await expectRule(await post({ sourceSpecId: A, targetSpecId: B, relationshipType: 'requires' }), 409, 'RELATIONSHIP_EXISTS')
  })

  it('409 RELATIONSHIP_EXISTS when the live-rows unique index still fires (a concurrent create)', async () => {
    em.flush.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }))
    const response = await post({ sourceSpecId: A, targetSpecId: B, relationshipType: 'requires' })
    expect(response.status).toBe(409)
    expect((await response.json()).code).toBe('RELATIONSHIP_EXISTS')
  })

  it('PUT: V-REL-5 on the resulting cardinality', async () => {
    tables.set(CpqProductRelationship, [{ id: REL_ID, sourceSpecId: A, targetSpecId: B, relationshipType: 'parent_child', cardinalityMin: 1, cardinalityMax: null }])
    await expectRule(await put({ id: REL_ID, cardinalityMax: 0 }), 400, 'V-REL-5')
  })

  it('PUT: the detail page resending the stored row unchanged is accepted', async () => {
    tables.set(CpqProductRelationship, [{ id: REL_ID, sourceSpecId: A, targetSpecId: B, relationshipType: 'requires', cardinalityMin: 0, cardinalityMax: null }])
    const response = await put({ id: REL_ID, sourceSpecId: A, targetSpecId: B, relationshipType: 'requires', cardinalityMin: 0, cardinalityMax: null })
    expect(response.status).toBe(200)
  })

  it('PUT: 404 for an unknown relationship', async () => {
    expect((await put({ id: REL_ID, cardinalityMin: 0 })).status).toBe(404)
  })
})

describe('POST /api/cpq/product-offerings', () => {
  const post = (body: Row) => postOffering(request('product-offerings', 'POST', body))

  it('V-OFF-2: 400 for a deprecated specification', async () => {
    seed([[CpqProductSpecification, [simpleSpec(A, { lifecycleStatus: 'deprecated' })]]])
    await expectRule(await post({ specId: A, code: 'O', name: 'O' }), 400, 'V-OFF-2')
  })

  it('V-OFF-2: 400 for a switched-off specification', async () => {
    seed([[CpqProductSpecification, [simpleSpec(A, { isActive: false })]]])
    await expectRule(await post({ specId: A, code: 'O', name: 'O' }), 400, 'V-OFF-2')
  })

  it('V-OFF-2: a draft specification still accepts offerings', async () => {
    seed([[CpqProductSpecification, [simpleSpec(A, { lifecycleStatus: 'draft' })]]])
    expect((await post({ specId: A, code: 'O', name: 'O' })).status).toBe(201)
  })

  it('V-OFF-3: 400 with per-attribute details for a missing required design-time value', async () => {
    tables.set(CpqProductAttribute, [
      { specId: A, code: 'bandwidth', name: 'Bandwidth', attributeType: 'select', resolutionTime: 'design_time', isActive: true, isRequired: true, options: [{ value: '100mb', label: '100' }] },
    ])
    const body = await expectRule(await post({ specId: A, code: 'O', name: 'O', designTimeValues: {} }), 400, 'V-OFF-3')
    expect(body.details).toEqual([
      { rule: 'V-OFF-3', attribute: 'bandwidth', message: 'Bandwidth is required', params: { check: 'required', attributeName: 'Bandwidth' } },
    ])
  })

  it('V-OFF-3: an unchecked required boolean (no key, as the editors send it) is accepted as false', async () => {
    tables.set(CpqProductAttribute, [
      { specId: A, code: 'managed', name: 'Managed', attributeType: 'boolean', resolutionTime: 'design_time', isActive: true, isRequired: true },
    ])
    expect((await post({ specId: A, code: 'O', name: 'O', designTimeValues: {} })).status).toBe(201)
  })

  it('V-OFF-4: 400 for a design-time value outside the options', async () => {
    tables.set(CpqProductAttribute, [
      { specId: A, code: 'bandwidth', name: 'Bandwidth', attributeType: 'select', resolutionTime: 'design_time', isActive: true, isRequired: true, options: [{ value: '100mb', label: '100' }] },
    ])
    await expectRule(await post({ specId: A, code: 'O', name: 'O', designTimeValues: { bandwidth: '10g' } }), 400, 'V-OFF-4')
  })

  it('V-OFF-5: 400 for a design-time value its dependency does not allow', async () => {
    tables.set(CpqProductAttribute, [
      { specId: A, code: 'provider', name: 'Provider', attributeType: 'select', resolutionTime: 'design_time', isActive: true, isRequired: true, options: [{ value: 'aws', label: 'AWS' }, { value: 'gcp', label: 'GCP' }] },
      {
        specId: A, code: 'region', name: 'Region', attributeType: 'text', resolutionTime: 'design_time', isActive: true, isRequired: true,
        dependsOn: { attributeCode: 'provider', effect: 'filter_options', rules: [{ when: { operator: 'eq', value: 'gcp' }, then: { options: ['europe-west1'] } }] },
      },
    ])
    await expectRule(await post({ specId: A, code: 'O', name: 'O', designTimeValues: { provider: 'gcp', region: 'us-east-1' } }), 400, 'V-OFF-5')
  })

  it('V-OFF-6: 400 for a catalog offer of another product', async () => {
    tables.set(CatalogOffer, [{ id: CATALOG_OFFER_ID, product: 'prod-other' }])
    await expectRule(await post({ specId: A, code: 'O', name: 'O', catalogOfferId: CATALOG_OFFER_ID }), 400, 'V-OFF-6')
  })

  it('V-OFF-6: a catalog offer of the spec product is accepted', async () => {
    tables.set(CatalogOffer, [{ id: CATALOG_OFFER_ID, product: 'prod-1' }])
    expect((await post({ specId: A, code: 'O', name: 'O', catalogOfferId: CATALOG_OFFER_ID })).status).toBe(201)
  })

  it('V-OFF-8: 400 for a bundle created active while its spec has a required slot group', async () => {
    tables.set(CpqBundleSlot, [{ id: 'slot-1', specId: BUNDLE_SPEC, componentGroup: 'access', cardinalityMin: 1, isActive: true }])
    await expectRule(await post({ specId: BUNDLE_SPEC, code: 'BUN', name: 'Bundle', lifecycleStatus: 'active' }), 400, 'V-OFF-8')
  })

  it('V-OFF-8: the same bundle can be created as draft', async () => {
    tables.set(CpqBundleSlot, [{ id: 'slot-1', specId: BUNDLE_SPEC, componentGroup: 'access', cardinalityMin: 1, isActive: true }])
    expect((await post({ specId: BUNDLE_SPEC, code: 'BUN', name: 'Bundle' })).status).toBe(201)
  })

  it('V-OFF-8: a bundle spec with only optional groups can start active', async () => {
    tables.set(CpqBundleSlot, [{ id: 'slot-1', specId: BUNDLE_SPEC, componentGroup: 'extras', cardinalityMin: 0, isActive: true }])
    expect((await post({ specId: BUNDLE_SPEC, code: 'BUN', name: 'Bundle', lifecycleStatus: 'active' })).status).toBe(201)
  })
})

describe('PUT /api/cpq/product-offerings', () => {
  const put = (body: Row) => putOffering(request('product-offerings', 'PUT', body))
  const draftBundle = () => ({ id: OFFERING_ID, specId: BUNDLE_SPEC, offeringType: 'bundle', lifecycleStatus: 'draft', designTimeValues: {} })

  beforeEach(() => {
    tables.set(CpqBundleSlot, [{ id: 'slot-1', specId: BUNDLE_SPEC, componentGroup: 'access', cardinalityMin: 1, isActive: true }])
  })

  it('V-OFF-8: 400 when a bundle without components becomes active', async () => {
    tables.set(CpqProductOffering, [draftBundle()])
    await expectRule(await put({ id: OFFERING_ID, lifecycleStatus: 'active' }), 400, 'V-OFF-8')
  })

  it('V-OFF-8: 200 once every required group has a component', async () => {
    tables.set(CpqProductOffering, [draftBundle(), { id: 'child-1', specId: A, offeringType: 'simple', lifecycleStatus: 'active' }])
    tables.set(CpqOfferingComponent, [{ offeringId: OFFERING_ID, slotId: 'slot-1', childOfferingId: 'child-1', isActive: true }])
    expect((await put({ id: OFFERING_ID, lifecycleStatus: 'active' })).status).toBe(200)
  })

  it('V-OFF-8: 400 when the only component points at a deleted child offering', async () => {
    tables.set(CpqProductOffering, [draftBundle(), { id: 'child-1', specId: A, offeringType: 'simple', lifecycleStatus: 'active', deletedAt: new Date() }])
    tables.set(CpqOfferingComponent, [{ offeringId: OFFERING_ID, slotId: 'slot-1', childOfferingId: 'child-1', isActive: true }])
    const body = await expectRule(await put({ id: OFFERING_ID, lifecycleStatus: 'active' }), 400, 'V-OFF-8')
    expect(body.params).toEqual({ reason: 'activation', groups: ['access'] })
  })

  it('V-OFF-8: an already active bundle stays editable', async () => {
    tables.set(CpqProductOffering, [{ ...draftBundle(), lifecycleStatus: 'active' }])
    expect((await put({ id: OFFERING_ID, lifecycleStatus: 'active', name: 'Renamed' })).status).toBe(200)
  })

  it('V-OFF-3..5: unchanged design-time values (other key order) are not re-validated', async () => {
    tables.set(CpqProductAttribute, [
      { specId: A, code: 'required_one', name: 'Required', attributeType: 'text', resolutionTime: 'design_time', isActive: true, isRequired: true },
    ])
    tables.set(CpqProductOffering, [{ id: OFFERING_ID, specId: A, offeringType: 'simple', lifecycleStatus: 'active', designTimeValues: { b: 2, a: 1 } }])
    expect((await put({ id: OFFERING_ID, designTimeValues: { a: 1, b: 2 }, name: 'Renamed' })).status).toBe(200)
  })

  it('V-OFF-4: changed design-time values are validated', async () => {
    tables.set(CpqProductAttribute, [
      { specId: A, code: 'vcpu', name: 'vCPU', attributeType: 'number', resolutionTime: 'design_time', isActive: true, isRequired: true },
    ])
    tables.set(CpqProductOffering, [{ id: OFFERING_ID, specId: A, offeringType: 'simple', lifecycleStatus: 'active', designTimeValues: { vcpu: 2 } }])
    await expectRule(await put({ id: OFFERING_ID, designTimeValues: { vcpu: 'many' } }), 400, 'V-OFF-4')
  })

  it('V-OFF-2: 400 when moving the offering to a deprecated specification', async () => {
    seed([
      [CpqProductSpecification, [simpleSpec(A), simpleSpec(B, { lifecycleStatus: 'deprecated' })]],
      [CpqProductOffering, [{ id: OFFERING_ID, specId: A, offeringType: 'simple', lifecycleStatus: 'draft', designTimeValues: {} }]],
    ])
    await expectRule(await put({ id: OFFERING_ID, specId: B }), 400, 'V-OFF-2')
  })

  it('V-OFF-6: 400 when setting a catalog offer of another product', async () => {
    tables.set(CpqProductOffering, [{ id: OFFERING_ID, specId: A, offeringType: 'simple', lifecycleStatus: 'draft', designTimeValues: {} }])
    tables.set(CatalogOffer, [{ id: CATALOG_OFFER_ID, product: 'prod-other' }])
    await expectRule(await put({ id: OFFERING_ID, catalogOfferId: CATALOG_OFFER_ID }), 400, 'V-OFF-6')
  })
})

describe('PUT /api/cpq/product-specifications (XD-223 V-SPEC-5)', () => {
  const put = (body: Row) => putSpecification(request('product-specifications', 'PUT', body))

  it('400 when the type changes and the spec has an offering', async () => {
    tables.set(CpqProductOffering, [{ id: OFFERING_ID, specId: A }])
    await expectRule(await put({ id: A, specType: 'bundle' }), 400, 'V-SPEC-5')
  })

  it('400 when the type changes and the spec has a bundle slot', async () => {
    tables.set(CpqBundleSlot, [{ id: 'slot-1', specId: BUNDLE_SPEC }])
    await expectRule(await put({ id: BUNDLE_SPEC, specType: 'simple' }), 400, 'V-SPEC-5')
  })

  it('400 when the type changes and a slot of another bundle targets the spec (decided 2026-12-01)', async () => {
    tables.set(CpqBundleSlot, [{ id: 'slot-1', specId: BUNDLE_SPEC, targetSpecId: A }])
    const body = await expectRule(await put({ id: A, specType: 'bundle' }), 400, 'V-SPEC-5')
    expect(body.error).toContain('1 slot(s) of other bundles target it')
  })

  it('200 when the detail page resends the stored type of a spec in use', async () => {
    tables.set(CpqProductOffering, [{ id: OFFERING_ID, specId: A }])
    expect((await put({ id: A, specType: 'simple', name: 'Renamed' })).status).toBe(200)
  })

  it('200 when an unused spec changes type', async () => {
    expect((await put({ id: A, specType: 'bundle' })).status).toBe(200)
  })
})

describe('DELETE /api/cpq/product-specifications (XD-187 SPEC_IN_USE, decided 2026-12-02)', () => {
  const del = (id: string) => deleteSpecification(request('product-specifications', 'DELETE', { id }))

  it('400 SPEC_IN_USE while an offering, an own slot or a slot of another bundle uses the spec; nothing deleted', async () => {
    tables.set(CpqProductOffering, [{ id: OFFERING_ID, specId: A, name: 'Fiber 1G' }])
    tables.set(CpqBundleSlot, [{ id: 'slot-1', specId: BUNDLE_SPEC, targetSpecId: A, name: 'Access' }])
    const body = await expectRule(await del(A), 400, 'SPEC_IN_USE')
    expect(body.params).toMatchObject({ offeringCount: 1, targetingSlotCount: 1, inventoryCount: 0, offerings: ['Fiber 1G'] })
    expect(tables.get(CpqProductSpecification)!.find((spec) => spec.id === A)?.deletedAt).toBeUndefined()

    const own = await expectRule(await del(BUNDLE_SPEC), 400, 'SPEC_IN_USE')
    expect(own.params).toMatchObject({ slotCount: 1, slots: ['Access'] })
  })

  it('400 SPEC_IN_USE while active inventory of a live subscription is built on the spec', async () => {
    tables.set(CpqInventorySubscription, [{ id: 'sub-1' }])
    tables.set(CpqInventorySubscriptionItem, [{ id: 'item-1', subscriptionId: 'sub-1', specId: B, status: 'active' }])
    const body = await expectRule(await del(B), 400, 'SPEC_IN_USE')
    expect(body.params).toMatchObject({ inventoryCount: 1 })
  })

  it('200 when the only active inventory belongs to a deleted subscription', async () => {
    tables.set(CpqInventorySubscription, [{ id: 'sub-1', deletedAt: new Date() }])
    tables.set(CpqInventorySubscriptionItem, [{ id: 'item-1', subscriptionId: 'sub-1', specId: B, status: 'active' }])
    expect((await del(B)).status).toBe(200)
  })

  it('200 for a spec nothing uses, then 404', async () => {
    tables.set(CpqInventorySubscriptionItem, [{ id: 'item-1', specId: B, status: 'terminated' }])
    expect((await del(B)).status).toBe(200)
    expect((await del(B)).status).toBe(404)
  })
})

describe('V-OFF-8 on active bundles through the routes (decided 2026-12-01)', () => {
  const ACTIVE_BUNDLE = { id: OFFERING_ID, name: 'Fiber Home', specId: BUNDLE_SPEC, offeringType: 'bundle', lifecycleStatus: 'active' }
  const SLOT = { id: 'aaaaaaaa-0000-4000-8000-0000000000f1', name: 'Access', specId: BUNDLE_SPEC, targetSpecId: A, componentGroup: 'access', cardinalityMin: 1, cardinalityMax: null, isActive: true }
  const COMPONENT_ID = 'ffffffff-0000-4000-8000-000000000001'
  const CHILD = 'dddddddd-0000-4000-8000-000000000002'
  const CHILD_2 = 'dddddddd-0000-4000-8000-000000000003'
  const child = (id: string, name: string) => ({ id, name, specId: A, offeringType: 'simple', lifecycleStatus: 'active' })

  beforeEach(() => {
    tables.set(CpqProductOffering, [{ ...ACTIVE_BUNDLE }, child(CHILD, 'Fiber 1G')])
    tables.set(CpqBundleSlot, [{ ...SLOT }])
    tables.set(CpqOfferingComponent, [{ id: COMPONENT_ID, offeringId: OFFERING_ID, slotId: SLOT.id, childOfferingId: CHILD, isActive: true }])
  })

  it('DELETE /offering-components: 400 V-OFF-8 naming the group for the last component of a required group', async () => {
    const body = await expectRule(await deleteComponent(request('offering-components', 'DELETE', { id: COMPONENT_ID })), 400, 'V-OFF-8')
    expect(body.error).toContain('"access"')
  })

  it('PUT /offering-components: switching it off is refused the same way', async () => {
    await expectRule(await putComponent(request('offering-components', 'PUT', { id: COMPONENT_ID, isActive: false })), 400, 'V-OFF-8')
  })

  it('DELETE /offering-components: a draft bundle is not guarded', async () => {
    tables.set(CpqProductOffering, [{ ...ACTIVE_BUNDLE, lifecycleStatus: 'draft' }])
    expect((await deleteComponent(request('offering-components', 'DELETE', { id: COMPONENT_ID }))).status).toBe(200)
  })

  it('DELETE /product-offerings: 400 V-OFF-8 for the last component of a required group of an active bundle', async () => {
    const body = await expectRule(await deleteOffering(request('product-offerings', 'DELETE', { id: CHILD })), 400, 'V-OFF-8')
    expect(body.error).toContain('"access" of Fiber Home')
    expect(body.params).toEqual({ reason: 'offering_removal', offeringName: 'Fiber 1G', bundles: [{ name: 'Fiber Home', groups: ['access'] }] })
    expect(body.details).toEqual([
      { rule: 'V-OFF-8', message: 'Fiber Home: no component left for "access"', params: { offeringName: 'Fiber Home', groups: ['access'] } },
    ])

    tables.set(CpqProductOffering, [{ ...ACTIVE_BUNDLE, lifecycleStatus: 'draft' }, child(CHILD, 'Fiber 1G')])
    expect((await deleteOffering(request('product-offerings', 'DELETE', { id: CHILD }))).status).toBe(200)
  })

  it('DELETE /product-offerings: 200 for a plain offering, then 404; 400 for a non-UUID id', async () => {
    tables.set(CpqProductOffering, [{ ...ACTIVE_BUNDLE }, child(CHILD, 'Fiber 1G'), child(CHILD_2, 'Unused')])
    expect((await deleteOffering(request('product-offerings', 'DELETE', { id: CHILD_2 }))).status).toBe(200)
    expect(tables.get(CpqProductOffering)!.find((o) => o.id === CHILD_2)?.deletedAt).toBeInstanceOf(Date)
    expect((await deleteOffering(request('product-offerings', 'DELETE', { id: CHILD_2 }))).status).toBe(404)
    const invalid = await deleteOffering(new Request('http://localhost/api/cpq/product-offerings?id=notauuid', { method: 'DELETE' }))
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: 'Missing or invalid id' })
  })

  it('DELETE /product-offerings: deleting the two children of a required group one after another refuses the second', async () => {
    tables.set(CpqProductOffering, [{ ...ACTIVE_BUNDLE }, child(CHILD, 'Fiber 1G'), child(CHILD_2, 'Fiber 2G')])
    tables.set(CpqBundleSlot, [{ ...SLOT }, { ...SLOT, id: 'slot-2', name: 'Access 2' }])
    tables.set(CpqOfferingComponent, [
      { id: COMPONENT_ID, offeringId: OFFERING_ID, slotId: SLOT.id, childOfferingId: CHILD, isActive: true },
      { id: 'comp-2', offeringId: OFFERING_ID, slotId: 'slot-2', childOfferingId: CHILD_2, isActive: true },
    ])
    expect((await deleteOffering(request('product-offerings', 'DELETE', { id: CHILD }))).status).toBe(200)
    const second = await deleteOffering(request('product-offerings', 'DELETE', { id: CHILD_2 }))
    expect(second.status).toBe(400)
    expect((await second.json()).params).toEqual({ reason: 'offering_removal', offeringName: 'Fiber 2G', bundles: [{ name: 'Fiber Home', groups: ['access'] }] })
    expect(tables.get(CpqProductOffering)!.find((o) => o.id === CHILD_2)?.deletedAt).toBeUndefined()
  })

  it('POST /offering-components: 400 CHILD_OFFERING_NOT_FOUND for a deleted child offering', async () => {
    tables.set(CpqProductOffering, [{ ...ACTIVE_BUNDLE }, child(CHILD, 'Fiber 1G'), { ...child(CHILD_2, 'Gone'), deletedAt: new Date() }])
    const body = await expectRule(
      await postComponent(request('offering-components', 'POST', { offeringId: OFFERING_ID, slotId: SLOT.id, childOfferingId: CHILD_2 })),
      400,
      'CHILD_OFFERING_NOT_FOUND',
    )
    expect(body.error).toBe('CHILD_OFFERING_NOT_FOUND: The child offering does not exist or was deleted')
  })

  it('DELETE /bundle-slots: 400 V-OFF-8 when deleting an optional first slot makes the group required and uncovered', async () => {
    const OPTIONAL = 'aaaaaaaa-0000-4000-8000-0000000000f2'
    tables.set(CpqBundleSlot, [
      { ...SLOT },
      { ...SLOT, id: OPTIONAL, name: 'CPE optional', componentGroup: 'cpe', cardinalityMin: 0, sortOrder: 0 },
      { ...SLOT, id: 'slot-cpe', name: 'CPE', componentGroup: 'cpe', cardinalityMin: 1, sortOrder: 1 },
    ])
    const body = await expectRule(await deleteSlot(request('bundle-slots', 'DELETE', { id: OPTIONAL })), 400, 'V-OFF-8')
    expect(body.params).toEqual({ reason: 'slot_delete', slotName: 'CPE optional', groups: ['cpe'], offerings: ['Fiber Home'] })

    tables.set(CpqProductOffering, [{ ...ACTIVE_BUNDLE, lifecycleStatus: 'draft' }, child(CHILD, 'Fiber 1G')])
    expect((await deleteSlot(request('bundle-slots', 'DELETE', { id: OPTIONAL }))).status).toBe(200)
  })

  it('DELETE /bundle-slots: 400 SLOT_HAS_COMPONENTS naming the slot, components and bundles', async () => {
    const body = await expectRule(await deleteSlot(request('bundle-slots', 'DELETE', { id: SLOT.id })), 400, 'SLOT_HAS_COMPONENTS')
    expect(body.params).toEqual({
      slotName: 'Access',
      componentCount: 1,
      childOfferingCount: 1,
      offeringCount: 1,
      offerings: ['Fiber Home'],
      components: ['Fiber 1G'],
    })
    expect(body.error).toBe(
      'SLOT_HAS_COMPONENTS: Cannot delete slot Access: it still holds 1 active offering component(s) (Fiber 1G) in bundle offering(s) Fiber Home. Remove those components first, or switch the slot off instead',
    )
  })

  it('PUT /bundle-slots: switching off the slot that holds the only component, while a sibling keeps the group required', async () => {
    tables.set(CpqBundleSlot, [{ ...SLOT }, { ...SLOT, id: 'slot-2', name: 'Access 2' }])
    const body = await expectRule(await putSlot(request('bundle-slots', 'PUT', { id: 'aaaaaaaa-0000-4000-8000-0000000000f1', isActive: false })), 400, 'V-OFF-8')
    expect(body.error).toMatch(/^V-OFF-8: Switching off slot Access /)
  })

  it('POST /bundle-slots: 400 V-OFF-8 listing the active bundle offerings for a new required group', async () => {
    const body = await expectRule(
      await postSlot(request('bundle-slots', 'POST', { specId: BUNDLE_SPEC, targetSpecId: B, componentGroup: 'cpe', name: 'CPE', cardinalityMin: 1 })),
      400,
      'V-OFF-8',
    )
    expect(body.error).toContain('Fiber Home')
    expect(body.details).toEqual([
      { rule: 'V-OFF-8', message: 'Fiber Home: no component for "cpe"', params: { offeringName: 'Fiber Home', groups: ['cpe'] } },
    ])
    expect(body.params).toEqual({ reason: 'slot_required', groups: ['cpe'], offerings: ['Fiber Home'] })
  })
})
