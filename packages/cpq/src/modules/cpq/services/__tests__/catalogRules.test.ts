/**
 * Catalog rules: `DefaultCpqCatalogRulesService` (XD-187 V-REL-1..5, V-OFF-2,
 * V-OFF-6, SPEC_IN_USE; XD-223 V-SPEC-5) and the design-time value rules on
 * `DefaultCpqProductService` (XD-187 V-OFF-3..5).
 */
import { DefaultCpqProductService } from '../cpqProductService'
import { DefaultCpqCatalogRulesService, SPEC_IN_USE_NAME_LIMIT, SPEC_IN_USE_SLOT_SCAN_LIMIT } from '../cpqCatalogRulesService'
import { isCpqCatalogRuleError } from '../catalogRuleError'
import {
  CpqBundleSlot,
  CpqInventoryAsset,
  CpqInventorySubscription,
  CpqInventorySubscriptionItem,
  CpqPricingTable,
  CpqPricingTableEntry,
  CpqProductAttribute,
  CpqProductOffering,
  CpqProductRelationship,
  CpqProductSpecification,
} from '../../data/entities'
import { fakeCatalogEm as fakeEm, type Row } from './_helpers/fakeCatalogEm'

const SCOPE = {
  tenantId: '00000000-0000-0000-0000-000000000001',
  organizationId: '00000000-0000-0000-0000-000000000002',
}

async function ruleCode(promise: Promise<unknown> | (() => unknown)): Promise<{ code: string; status: number } | null> {
  try {
    if (typeof promise === 'function') promise()
    else await promise
    return null
  } catch (err) {
    if (!isCpqCatalogRuleError(err)) throw err
    return { code: err.code, status: err.status }
  }
}

const A = 'aaaaaaaa-0000-4000-8000-000000000001'
const B = 'aaaaaaaa-0000-4000-8000-000000000002'
const C = 'aaaaaaaa-0000-4000-8000-000000000003'
const SPECS: Row[] = [A, B, C].map((id) => ({ id, code: id.slice(-1), name: `Spec ${id.slice(-1)}` }))

function relationshipService(relationships: Row[] = []) {
  const em = fakeEm(new Map<unknown, Row[]>([
    [CpqProductSpecification, SPECS],
    [CpqProductRelationship, relationships],
  ]))
  return { em, service: new DefaultCpqCatalogRulesService(em as never) }
}

const rel = (sourceSpecId: string, targetSpecId: string, relationshipType: string, extra: Row = {}) => ({
  sourceSpecId,
  targetSpecId,
  relationshipType,
  cardinalityMin: 0,
  cardinalityMax: null,
  ...extra,
})

describe('assertRelationshipValid (XD-187 V-REL-1..5)', () => {
  it('accepts a valid relationship', async () => {
    const { service } = relationshipService()
    await expect(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'requires') })).resolves.toBeUndefined()
  })

  it('V-REL-1: rejects a relationship from a spec to itself', async () => {
    const { service } = relationshipService()
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, next: rel(A, A, 'requires') }))).toEqual({ code: 'V-REL-1', status: 400 })
  })

  it('V-REL-2: rejects a parent_child edge that closes a cycle A -> B -> C -> A', async () => {
    const { service } = relationshipService([
      { id: 'r1', ...rel(A, B, 'parent_child') },
      { id: 'r2', ...rel(B, C, 'parent_child') },
    ])
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, next: rel(C, A, 'parent_child') }))).toEqual({ code: 'V-REL-2', status: 400 })
  })

  it('V-REL-2: accepts a parent_child edge that only extends a chain', async () => {
    const { service } = relationshipService([{ id: 'r1', ...rel(A, B, 'parent_child') }])
    await expect(service.assertRelationshipValid({ ...SCOPE, next: rel(B, C, 'parent_child') })).resolves.toBeUndefined()
  })

  it('V-REL-2: ignores soft-deleted and non parent_child edges', async () => {
    const { service } = relationshipService([
      { id: 'r1', ...rel(A, B, 'parent_child'), deletedAt: new Date() },
      { id: 'r2', ...rel(A, B, 'requires') },
    ])
    await expect(service.assertRelationshipValid({ ...SCOPE, next: rel(B, A, 'parent_child') })).resolves.toBeUndefined()
  })

  it('V-REL-2: on update the edited row itself is not part of the cycle check', async () => {
    const stored = { id: 'r1', ...rel(A, B, 'parent_child') }
    const { service } = relationshipService([stored])
    // Reversing A -> B into B -> A is not a cycle once the old edge is replaced.
    await expect(service.assertRelationshipValid({ ...SCOPE, previous: stored, next: rel(B, A, 'parent_child') })).resolves.toBeUndefined()
  })

  it('V-REL-3: rejects requires when the same pair already has excludes', async () => {
    const { service } = relationshipService([{ id: 'r1', ...rel(A, B, 'excludes') }])
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'requires') }))).toEqual({ code: 'V-REL-3', status: 400 })
  })

  it('V-REL-3: excludes is bidirectional, so B excludes A conflicts with A requires B', async () => {
    const { service } = relationshipService([{ id: 'r1', ...rel(B, A, 'excludes') }])
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'requires') }))).toEqual({ code: 'V-REL-3', status: 400 })
  })

  it('V-REL-3: rejects excludes when either direction already requires', async () => {
    const { service } = relationshipService([{ id: 'r1', ...rel(B, A, 'requires') }])
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'excludes') }))).toEqual({ code: 'V-REL-3', status: 400 })
  })

  it.each([
    ['parent_child next to an existing excludes', rel(A, B, 'excludes'), rel(A, B, 'parent_child')],
    ['parent_child next to an excludes in the other direction', rel(B, A, 'excludes'), rel(A, B, 'parent_child')],
    ['excludes next to an existing parent_child', rel(A, B, 'parent_child'), rel(A, B, 'excludes')],
    ['excludes next to a parent_child in the other direction', rel(B, A, 'parent_child'), rel(A, B, 'excludes')],
  ])('V-REL-3: rejects %s (decided 2026-12-01)', async (_label, stored, next) => {
    const { service } = relationshipService([{ id: 'r1', ...stored }])
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, next }))).toEqual({ code: 'V-REL-3', status: 400 })
  })

  it('V-REL-3: names the conflicting relationship type in the message', async () => {
    const { service } = relationshipService([{ id: 'r1', ...rel(B, A, 'parent_child') }])
    await expect(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'excludes') })).rejects.toThrow(
      'V-REL-3: A excludes relationship conflicts with the existing parent_child relationship between these specifications',
    )
  })

  it('V-REL-3: a soft-deleted excludes does not block parent_child', async () => {
    const { service } = relationshipService([{ id: 'r1', ...rel(A, B, 'excludes'), deletedAt: new Date() }])
    await expect(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'parent_child') })).resolves.toBeUndefined()
  })

  it('V-REL-3: allows parent_child next to requires (the XD-187 GIX port / peering example)', async () => {
    const { service } = relationshipService([{ id: 'r1', ...rel(B, A, 'requires') }])
    await expect(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'parent_child') })).resolves.toBeUndefined()
  })

  it('V-REL-4: rejects a negative cardinalityMin', async () => {
    const { service } = relationshipService()
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'parent_child', { cardinalityMin: -1 }) }))).toEqual({ code: 'V-REL-4', status: 400 })
  })

  it('V-REL-5: rejects cardinalityMax below cardinalityMin', async () => {
    const { service } = relationshipService()
    expect(
      await ruleCode(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'parent_child', { cardinalityMin: 2, cardinalityMax: 1 }) })),
    ).toEqual({ code: 'V-REL-5', status: 400 })
  })

  it('V-REL-5: accepts cardinalityMax equal to cardinalityMin, and an open max', async () => {
    const { service } = relationshipService()
    await expect(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'parent_child', { cardinalityMin: 1, cardinalityMax: 1 }) })).resolves.toBeUndefined()
    await expect(service.assertRelationshipValid({ ...SCOPE, next: rel(A, C, 'parent_child', { cardinalityMin: 3, cardinalityMax: null }) })).resolves.toBeUndefined()
  })

  it('answers RELATIONSHIP_EXISTS (409) for a live duplicate instead of hitting the unique index', async () => {
    const { service } = relationshipService([{ id: 'r1', ...rel(A, B, 'requires') }])
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'requires') }))).toEqual({ code: 'RELATIONSHIP_EXISTS', status: 409 })
  })

  it('a soft-deleted twin is not a duplicate: a removed relationship can be created again (partial unique index)', async () => {
    const { service } = relationshipService([{ id: 'r1', ...rel(A, B, 'requires'), deletedAt: new Date() }])
    await expect(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'requires') })).resolves.toBeUndefined()
  })

  it('answers SPEC_NOT_FOUND when a specification is not in the organization', async () => {
    const { service } = relationshipService()
    const missing = 'bbbbbbbb-0000-4000-8000-000000000009'
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, next: rel(A, missing, 'requires') }))).toEqual({ code: 'SPEC_NOT_FOUND', status: 400 })
  })

  it('on update skips structural rules when only the cardinality changes', async () => {
    // A legacy self-reference stays editable; only V-REL-4 / V-REL-5 run.
    const stored = { id: 'r1', ...rel(A, A, 'parent_child') }
    const { em, service } = relationshipService([stored])
    await expect(service.assertRelationshipValid({ ...SCOPE, previous: stored, next: { ...rel(A, A, 'parent_child'), cardinalityMax: 4 } })).resolves.toBeUndefined()
    expect(em.find).not.toHaveBeenCalled()
  })

  it('on update still checks the cardinality it changes', async () => {
    const stored = { id: 'r1', ...rel(A, B, 'parent_child') }
    const { service } = relationshipService([stored])
    expect(
      await ruleCode(service.assertRelationshipValid({ ...SCOPE, previous: stored, next: { ...rel(A, B, 'parent_child'), cardinalityMin: 3, cardinalityMax: 2 } })),
    ).toEqual({ code: 'V-REL-5', status: 400 })
  })

  it('on update does not flag the row as its own duplicate', async () => {
    const stored = { id: 'r1', ...rel(A, B, 'requires') }
    const { service } = relationshipService([stored, { id: 'r2', ...rel(A, C, 'requires') }])
    await expect(service.assertRelationshipValid({ ...SCOPE, previous: stored, next: rel(A, B, 'parent_child') })).resolves.toBeUndefined()
    expect(await ruleCode(service.assertRelationshipValid({ ...SCOPE, previous: stored, next: rel(A, C, 'requires') }))).toEqual({ code: 'RELATIONSHIP_EXISTS', status: 409 })
  })
})

describe('validateDesignTimeValues / assertDesignTimeValues (XD-187 V-OFF-3..5)', () => {
  const SPEC_ID = 'spec-1'
  function designTimeService(attributes: Row[], extra: Array<[unknown, Row[]]> = []) {
    const em = fakeEm(new Map<unknown, Row[]>([
      [CpqProductAttribute, attributes.map((a) => ({ specId: SPEC_ID, resolutionTime: 'design_time', isActive: true, isRequired: true, ...a }))],
      ...extra,
    ]))
    return new DefaultCpqProductService(em as never)
  }
  const validate = (service: DefaultCpqProductService, values: Row) =>
    service.validateDesignTimeValues({ specId: SPEC_ID, ...SCOPE, values })

  const bandwidth = { code: 'bandwidth', name: 'Bandwidth', attributeType: 'select', options: [{ value: '100mb', label: '100' }, { value: '300mb', label: '300' }] }

  it('accepts values that fit every design-time attribute (the ACME internet offerings)', async () => {
    const service = designTimeService([bandwidth])
    expect(await validate(service, { bandwidth: '300mb' })).toEqual({ valid: true, errors: [] })
  })

  it('ignores keys that are not design-time attributes', async () => {
    const service = designTimeService([bandwidth])
    expect((await validate(service, { bandwidth: '100mb', mrc: 12, plan: 'x' })).valid).toBe(true)
  })

  it('ignores inactive and run-time attributes', async () => {
    const service = designTimeService([
      { ...bandwidth, isActive: false },
      { code: 'region', name: 'Region', attributeType: 'text', resolutionTime: 'run_time' },
    ])
    expect((await validate(service, {})).valid).toBe(true)
  })

  it('V-OFF-3: flags a missing required value, also an empty list', async () => {
    const service = designTimeService([bandwidth, { code: 'features', name: 'Features', attributeType: 'multi-select', options: [{ value: 'a', label: 'A' }] }])
    const result = await validate(service, { features: [] })
    expect(result.errors.map((e) => [e.rule, e.attribute])).toEqual([['V-OFF-3', 'bandwidth'], ['V-OFF-3', 'features']])
  })

  describe('V-OFF-3: a required boolean without a value counts as false, not missing', () => {
    // The offering editors write a boolean only when its checkbox is toggled,
    // so an unchecked required checkbox arrives as a missing key.
    const managed = { code: 'managed', name: 'Managed', attributeType: 'boolean', isRequired: true }

    it.each([[{}], [{ managed: null }], [{ managed: false }], [{ managed: true }]])('accepts %p', async (values) => {
      const service = designTimeService([managed])
      expect(await validate(service, values)).toEqual({ valid: true, errors: [] })
    })

    it('still type-checks a value that is present', async () => {
      const service = designTimeService([managed])
      expect((await validate(service, { managed: 'yes' })).errors).toEqual([
        {
          rule: 'V-OFF-4',
          attribute: 'managed',
          message: 'Managed must be true or false',
          params: { check: 'boolean', attributeName: 'Managed' },
        },
      ])
    })

    it('uses the boolean defaultValue for a dependency on the missing value', async () => {
      const service = designTimeService([
        { ...managed, defaultValue: true },
        {
          code: 'tier',
          name: 'Tier',
          attributeType: 'text',
          dependsOn: {
            attributeCode: 'managed',
            effect: 'filter_options',
            rules: [{ when: { operator: 'any' }, then: { options: ['gold'] } }],
          },
        },
      ])
      expect((await validate(service, { tier: 'silver' })).errors).toEqual([
        {
          rule: 'V-OFF-5',
          attribute: 'tier',
          message: 'Tier must be one of: gold when managed is true',
          params: { check: 'dependency', attributeName: 'Tier', options: ['gold'], parentCode: 'managed', parentValue: 'true' },
        },
      ])
    })

    it('does not default other types: a missing required text value is still V-OFF-3', async () => {
      const service = designTimeService([{ code: 'label', name: 'Label', attributeType: 'text' }])
      expect((await validate(service, {})).errors[0]).toMatchObject({ rule: 'V-OFF-3', attribute: 'label' })
    })
  })

  it.each([
    ['number', 'abc', 'must be a number', 'number'],
    ['boolean', 'yes', 'must be true or false', 'boolean'],
    ['text', 42, 'must be a text value', 'text'],
    ['select', 1, 'must be a text value', 'text'],
    ['reference', {}, 'must be a text value', 'text'],
    ['multi-select', [1], 'must be a list of option values', 'list'],
  ])('V-OFF-4: rejects a %s attribute given %p', async (attributeType, value, message, check) => {
    const service = designTimeService([{ code: 'x', name: 'X', attributeType }])
    const result = await validate(service, { x: value })
    expect(result.errors).toEqual([
      { rule: 'V-OFF-4', attribute: 'x', message: `X ${message}`, params: { check, attributeName: 'X' } },
    ])
  })

  it.each([
    ['number', 10],
    ['number', '10'],
    ['boolean', false],
    ['text', 'anything'],
    ['reference', 'b2e1-id'],
  ])('V-OFF-4: accepts a %s attribute given %p', async (attributeType, value) => {
    const service = designTimeService([{ code: 'x', name: 'X', attributeType }])
    expect((await validate(service, { x: value })).valid).toBe(true)
  })

  it('V-OFF-4: enforces number min / max / step', async () => {
    const service = designTimeService([{ code: 'vcpu', name: 'vCPU', attributeType: 'number', constraints: { min: 1, max: 32, step: 1 } }])
    expect((await validate(service, { vcpu: 0 })).errors[0]).toMatchObject({
      rule: 'V-OFF-4',
      message: 'vCPU must be at least 1',
      params: { check: 'min', attributeName: 'vCPU', min: 1 },
    })
    expect((await validate(service, { vcpu: 64 })).errors[0]).toMatchObject({
      rule: 'V-OFF-4',
      message: 'vCPU must be at most 32',
      params: { check: 'max', attributeName: 'vCPU', max: 32 },
    })
    expect((await validate(service, { vcpu: 1.5 })).errors[0]).toMatchObject({
      rule: 'V-OFF-4',
      message: 'vCPU must be in increments of 1',
      params: { check: 'step', attributeName: 'vCPU', step: 1 },
    })
    expect((await validate(service, { vcpu: 8 })).valid).toBe(true)
  })

  it('V-OFF-4: step works for decimals without float noise', async () => {
    const service = designTimeService([{ code: 'price', name: 'Price', attributeType: 'number', constraints: { min: 0, step: 0.1 } }])
    expect((await validate(service, { price: 0.3 })).valid).toBe(true)
  })

  it('V-OFF-4: rejects a value outside the options, for select and each multi-select value', async () => {
    const service = designTimeService([
      bandwidth,
      { code: 'features', name: 'Features', attributeType: 'multi-select', isRequired: false, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
    ])
    const result = await validate(service, { bandwidth: '1g', features: ['a', 'z'] })
    expect(result.errors).toEqual([
      {
        rule: 'V-OFF-4',
        attribute: 'bandwidth',
        message: 'Bandwidth must be one of: 100mb, 300mb',
        params: { check: 'options', attributeName: 'Bandwidth', options: ['100mb', '300mb'] },
      },
      {
        rule: 'V-OFF-4',
        attribute: 'features',
        message: 'Features must be one of: a, b',
        params: { check: 'options', attributeName: 'Features', options: ['a', 'b'] },
      },
    ])
  })

  it('V-OFF-4: checks options resolved from a dynamicOptionsSource pricing table', async () => {
    const service = designTimeService(
      [{ code: 'tier', name: 'Tier', attributeType: 'select', options: null, constraints: { dynamicOptionsSource: { type: 'pricing_table', tableCode: 'T', dimensionKey: 'tier' } } }],
      [
        // A live table: the option lookup ignores inactive and deleted tables (xd-186 G-PT-7, #159).
        [CpqPricingTable, [{ id: 'pt', code: 'T', isActive: true, deletedAt: null }]],
        [CpqPricingTableEntry, [{ pricingTableId: 'pt', dimensionValues: { tier: 'gold' } }, { pricingTableId: 'pt', dimensionValues: { tier: 'silver' } }]],
      ],
    )
    expect((await validate(service, { tier: 'gold' })).valid).toBe(true)
    expect((await validate(service, { tier: 'bronze' })).errors[0]).toMatchObject({ rule: 'V-OFF-4', message: 'Tier must be one of: gold, silver' })
  })

  it('V-OFF-4: skips the options check when a dynamic source resolves to nothing', async () => {
    const service = designTimeService([
      { code: 'tier', name: 'Tier', attributeType: 'select', options: null, constraints: { dynamicOptionsSource: { type: 'pricing_table', tableCode: 'MISSING', dimensionKey: 'tier' } } },
    ])
    expect((await validate(service, { tier: 'anything' })).valid).toBe(true)
  })

  describe('V-OFF-5: filter_options dependency between design-time values', () => {
    const provider = { code: 'cloud_provider', name: 'Cloud provider', attributeType: 'select', options: [{ value: 'aws', label: 'AWS' }, { value: 'gcp', label: 'GCP' }] }
    const region = {
      code: 'region',
      name: 'Region',
      attributeType: 'text',
      dependsOn: {
        attributeCode: 'cloud_provider',
        effect: 'filter_options',
        rules: [
          { when: { operator: 'eq', value: 'aws' }, then: { options: ['eu-west-1', 'us-east-1'] } },
          { when: { operator: 'eq', value: 'gcp' }, then: { options: ['europe-west1'] } },
        ],
      },
    }

    it('accepts a value the matching rule allows', async () => {
      const service = designTimeService([provider, region])
      expect((await validate(service, { cloud_provider: 'aws', region: 'us-east-1' })).valid).toBe(true)
    })

    it('rejects a value the matching rule does not allow', async () => {
      const service = designTimeService([provider, region])
      const result = await validate(service, { cloud_provider: 'gcp', region: 'us-east-1' })
      expect(result.errors).toEqual([
        {
          rule: 'V-OFF-5',
          attribute: 'region',
          message: 'Region must be one of: europe-west1 when cloud_provider is gcp',
          params: {
            check: 'dependency',
            attributeName: 'Region',
            options: ['europe-west1'],
            parentCode: 'cloud_provider',
            parentValue: 'gcp',
          },
        },
      ])
    })

    it('does not apply when the parent value is not set or no rule matches', async () => {
      const service = designTimeService([{ ...provider, isRequired: false }, region])
      expect((await validate(service, { region: 'anywhere' })).valid).toBe(true)
    })

    it('does not enforce effects other than filter_options', async () => {
      const service = designTimeService([provider, { ...region, dependsOn: { ...region.dependsOn, effect: 'set_value' } }])
      expect((await validate(service, { cloud_provider: 'gcp', region: 'us-east-1' })).valid).toBe(true)
    })
  })

  it('assertDesignTimeValues throws the first rule as the code and lists every violation', async () => {
    const service = designTimeService([bandwidth, { code: 'vcpu', name: 'vCPU', attributeType: 'number' }])
    const err = await service.assertDesignTimeValues({ specId: SPEC_ID, ...SCOPE, values: { vcpu: 'lots' } }).catch((e: unknown) => e)
    expect(isCpqCatalogRuleError(err)).toBe(true)
    if (!isCpqCatalogRuleError(err)) return
    expect(err.code).toBe('V-OFF-3')
    expect(err.status).toBe(400)
    expect(err.message).toBe('V-OFF-3: Bandwidth is required; vCPU must be a number')
    expect(err.details).toEqual([
      { rule: 'V-OFF-3', attribute: 'bandwidth', message: 'Bandwidth is required', params: { check: 'required', attributeName: 'Bandwidth' } },
      { rule: 'V-OFF-4', attribute: 'vcpu', message: 'vCPU must be a number', params: { check: 'number', attributeName: 'vCPU' } },
    ])
  })

  it('assertDesignTimeValues passes for valid values', async () => {
    const service = designTimeService([bandwidth])
    await expect(service.assertDesignTimeValues({ specId: SPEC_ID, ...SCOPE, values: { bandwidth: '100mb' } })).resolves.toBeUndefined()
  })
})

describe('assertSpecificationAcceptsOfferings (XD-187 V-OFF-2)', () => {
  const service = new DefaultCpqCatalogRulesService({} as never)

  it.each([
    [{ code: 'S', isActive: true, lifecycleStatus: 'active' }],
    [{ code: 'S', isActive: true, lifecycleStatus: 'draft' }],
  ])('accepts %p', async (spec) => {
    expect(await ruleCode(() => service.assertSpecificationAcceptsOfferings(spec))).toBeNull()
  })

  it.each([
    [{ code: 'S', isActive: false, lifecycleStatus: 'active' }],
    [{ code: 'S', isActive: true, lifecycleStatus: 'deprecated' }],
  ])('rejects %p with V-OFF-2', async (spec) => {
    expect(await ruleCode(() => service.assertSpecificationAcceptsOfferings(spec))).toEqual({ code: 'V-OFF-2', status: 400 })
  })
})

describe('assertCatalogOfferForSpecification (XD-187 V-OFF-6)', () => {
  function serviceWithOffer(offer: Row | null) {
    const em = { findOne: jest.fn(async () => offer) }
    return { em, service: new DefaultCpqCatalogRulesService(em as never) }
  }

  it('accepts a live catalog offer of the spec product and scopes the lookup', async () => {
    const { em, service } = serviceWithOffer({ id: 'offer-1' })
    await expect(service.assertCatalogOfferForSpecification({ catalogOfferId: 'offer-1', productId: 'prod-1', ...SCOPE })).resolves.toBeUndefined()
    expect(em.findOne).toHaveBeenCalledWith(expect.anything(), {
      id: 'offer-1',
      product: 'prod-1',
      organizationId: SCOPE.organizationId,
      tenantId: SCOPE.tenantId,
      deletedAt: null,
    })
  })

  it('rejects an offer that does not exist for that product with V-OFF-6', async () => {
    const { service } = serviceWithOffer(null)
    expect(await ruleCode(service.assertCatalogOfferForSpecification({ catalogOfferId: 'offer-1', productId: 'prod-1', ...SCOPE }))).toEqual({ code: 'V-OFF-6', status: 400 })
  })
})

describe('assertSpecTypeChangeAllowed (XD-223 V-SPEC-5)', () => {
  function serviceWith(offerings: Row[], slots: Row[]) {
    const em = fakeEm(new Map<unknown, Row[]>([
      [CpqProductOffering, offerings],
      [CpqBundleSlot, slots],
    ]))
    return new DefaultCpqCatalogRulesService(em as never)
  }

  it('allows the change while the spec has no offerings or slots', async () => {
    await expect(serviceWith([], []).assertSpecTypeChangeAllowed({ specId: 'spec-1', ...SCOPE })).resolves.toBeUndefined()
  })

  it('ignores soft-deleted offerings and slots and other specs', async () => {
    const service = serviceWith(
      [{ specId: 'spec-1', deletedAt: new Date() }, { specId: 'spec-2' }],
      [{ specId: 'spec-1', deletedAt: new Date() }],
    )
    await expect(service.assertSpecTypeChangeAllowed({ specId: 'spec-1', ...SCOPE })).resolves.toBeUndefined()
  })

  it('rejects the change once an offering exists', async () => {
    expect(await ruleCode(serviceWith([{ specId: 'spec-1' }], []).assertSpecTypeChangeAllowed({ specId: 'spec-1', ...SCOPE }))).toEqual({ code: 'V-SPEC-5', status: 400 })
  })

  it('rejects the change while a slot of another bundle targets the spec (decided 2026-12-01)', async () => {
    expect(
      await ruleCode(serviceWith([], [{ specId: 'bundle-spec', targetSpecId: 'spec-1', isActive: false }]).assertSpecTypeChangeAllowed({ specId: 'spec-1', ...SCOPE })),
    ).toEqual({ code: 'V-SPEC-5', status: 400 })
  })

  it('ignores a soft-deleted slot that targets the spec', async () => {
    const service = serviceWith([], [{ specId: 'bundle-spec', targetSpecId: 'spec-1', deletedAt: new Date() }])
    await expect(service.assertSpecTypeChangeAllowed({ specId: 'spec-1', ...SCOPE })).resolves.toBeUndefined()
  })

  it('rejects the change once a bundle slot exists (inactive counts too)', async () => {
    expect(await ruleCode(serviceWith([], [{ specId: 'spec-1', isActive: false }]).assertSpecTypeChangeAllowed({ specId: 'spec-1', ...SCOPE }))).toEqual({ code: 'V-SPEC-5', status: 400 })
  })
})

/** Thrown catalog rule error, or a failure when the call passes or throws something else. */
async function ruleError(promise: Promise<unknown> | (() => unknown)) {
  try {
    if (typeof promise === 'function') promise()
    else await promise
  } catch (err) {
    if (isCpqCatalogRuleError(err)) return err
    throw err
  }
  throw new Error('expected a catalog rule error')
}

describe('structured params next to the English error (translated in the backoffice)', () => {
  it('V-REL-2 / V-REL-3 / RELATIONSHIP_EXISTS name both specifications by name', async () => {
    const cycle = relationshipService([
      { id: 'r1', ...rel(A, B, 'parent_child') },
      { id: 'r2', ...rel(B, C, 'parent_child') },
    ]).service
    expect((await ruleError(cycle.assertRelationshipValid({ ...SCOPE, next: rel(C, A, 'parent_child') }))).params).toEqual({
      sourceSpec: 'Spec 3',
      targetSpec: 'Spec 1',
    })

    const conflict = relationshipService([{ id: 'r1', ...rel(B, A, 'excludes') }]).service
    expect((await ruleError(conflict.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'requires') }))).params).toEqual({
      sourceSpec: 'Spec 1',
      targetSpec: 'Spec 2',
      relationshipType: 'requires',
      existingType: 'excludes',
    })

    const duplicate = relationshipService([{ id: 'r1', ...rel(A, B, 'requires') }]).service
    expect((await ruleError(duplicate.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'requires') }))).params).toEqual({
      sourceSpec: 'Spec 1',
      targetSpec: 'Spec 2',
      relationshipType: 'requires',
    })
  })

  it('V-REL-4 / V-REL-5 carry the cardinality, SPEC_NOT_FOUND the side', async () => {
    const { service } = relationshipService()
    expect((await ruleError(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'requires', { cardinalityMin: -1 }) }))).params)
      .toEqual({ cardinalityMin: -1 })
    expect((await ruleError(service.assertRelationshipValid({ ...SCOPE, next: rel(A, B, 'requires', { cardinalityMin: 3, cardinalityMax: 1 }) }))).params)
      .toEqual({ cardinalityMin: 3, cardinalityMax: 1 })
    const missing = 'aaaaaaaa-0000-4000-8000-00000000000f'
    expect((await ruleError(service.assertRelationshipValid({ ...SCOPE, next: rel(missing, A, 'requires') }))).params).toEqual({ side: 'source' })
    expect((await ruleError(service.assertRelationshipValid({ ...SCOPE, next: rel(A, missing, 'requires') }))).params).toEqual({ side: 'target' })
  })

  it('V-OFF-2 says which specification and why', async () => {
    const service = new DefaultCpqCatalogRulesService(fakeEm(new Map()) as never)
    const inactive = await ruleError(() =>
      service.assertSpecificationAcceptsOfferings({ code: 'FIBER', name: 'Fiber', isActive: false, lifecycleStatus: 'active' }),
    )
    expect(inactive.params).toEqual({ specCode: 'FIBER', specName: 'Fiber', reason: 'inactive' })
    const deprecated = await ruleError(() =>
      service.assertSpecificationAcceptsOfferings({ code: 'FIBER', name: 'Fiber', isActive: true, lifecycleStatus: 'deprecated' }),
    )
    expect(deprecated.params).toEqual({ specCode: 'FIBER', specName: 'Fiber', reason: 'deprecated' })
  })

  it('V-SPEC-5 names the offerings, own slots and the bundles that target the spec, next to the counts', async () => {
    const em = fakeEm(new Map<unknown, Row[]>([
      [CpqProductOffering, [{ specId: 'spec-1', name: 'Fiber 1G' }, { specId: 'spec-1', name: 'Fiber 300' }, { specId: 'spec-2', name: 'Other' }]],
      [CpqBundleSlot, [
        { specId: 'spec-1', name: 'Router slot', targetSpecId: 'spec-9' },
        { specId: 'bundle-a', name: 'Access', targetSpecId: 'spec-1' },
        { specId: 'bundle-a', name: 'Backup access', targetSpecId: 'spec-1' },
        { specId: 'bundle-b', name: 'Access', targetSpecId: 'spec-1' },
      ]],
      [CpqProductSpecification, [{ id: 'bundle-a', name: 'Business bundle' }, { id: 'bundle-b', name: 'Home bundle' }]],
    ]))
    const err = await ruleError(new DefaultCpqCatalogRulesService(em as never).assertSpecTypeChangeAllowed({ specId: 'spec-1', ...SCOPE }))
    expect(err.code).toBe('V-SPEC-5')
    expect(err.params).toEqual({
      offeringCount: 2,
      slotCount: 1,
      targetingSlotCount: 3,
      offerings: ['Fiber 1G', 'Fiber 300'],
      slots: ['Router slot'],
      bundles: ['Business bundle', 'Home bundle'],
    })
    expect(err.message).toBe(
      'V-SPEC-5: specType cannot be changed: the specification has 2 offering(s) (Fiber 1G, Fiber 300) and 1 bundle slot(s) (Router slot), and 3 slot(s) of other bundles target it (Business bundle, Home bundle)',
    )
  })

  it('V-SPEC-5 lists at most SPEC_IN_USE_NAME_LIMIT names per kind; the count stays exact', async () => {
    const offerings = Array.from({ length: SPEC_IN_USE_NAME_LIMIT + 3 }, (_, i) => ({ specId: 'spec-1', name: `O${i}` }))
    const em = fakeEm(new Map<unknown, Row[]>([[CpqProductOffering, offerings], [CpqBundleSlot, []]]))
    const err = await ruleError(new DefaultCpqCatalogRulesService(em as never).assertSpecTypeChangeAllowed({ specId: 'spec-1', ...SCOPE }))
    expect(err.params?.offeringCount).toBe(SPEC_IN_USE_NAME_LIMIT + 3)
    expect(err.params?.offerings).toHaveLength(SPEC_IN_USE_NAME_LIMIT)
  })

  it('V-SPEC-5 reads a bounded number of the slots of other bundles (never more than the count)', async () => {
    const targeting = (n: number) => Array.from({ length: n }, (_, i) => ({ specId: `bundle-${i}`, name: `Slot ${i}`, targetSpecId: 'spec-1' }))
    for (const [rows, limit] of [[3, 3], [SPEC_IN_USE_SLOT_SCAN_LIMIT + 5, SPEC_IN_USE_SLOT_SCAN_LIMIT]] as const) {
      const em = fakeEm(new Map<unknown, Row[]>([[CpqProductOffering, []], [CpqBundleSlot, targeting(rows)], [CpqProductSpecification, []]]))
      const err = await ruleError(new DefaultCpqCatalogRulesService(em as never).assertSpecTypeChangeAllowed({ specId: 'spec-1', ...SCOPE }))
      expect(err.params?.targetingSlotCount).toBe(rows)
      const slotRead = em.find.mock.calls.find(([entity, where]) => entity === CpqBundleSlot && (where as Row).targetSpecId === 'spec-1')
      expect((slotRead as unknown[] | undefined)?.[2]).toEqual({ orderBy: { specId: 'asc' }, limit })
    }
  })
})

describe('assertSpecificationCanBeDeleted (XD-187 SPEC_IN_USE, decided 2026-12-02)', () => {
  // `sub-live` is a live subscription, `sub-gone` a deleted one.
  const SUBSCRIPTIONS: Row[] = [{ id: 'sub-live' }, { id: 'sub-gone', deletedAt: new Date() }]
  function serviceWith(tables: { offerings?: Row[]; slots?: Row[]; specs?: Row[]; items?: Row[]; assets?: Row[] }) {
    const em = fakeEm(new Map<unknown, Row[]>([
      [CpqProductOffering, tables.offerings ?? []],
      [CpqBundleSlot, tables.slots ?? []],
      [CpqProductSpecification, tables.specs ?? []],
      [CpqInventorySubscription, SUBSCRIPTIONS],
      [CpqInventorySubscriptionItem, tables.items ?? []],
      [CpqInventoryAsset, tables.assets ?? []],
    ]))
    return new DefaultCpqCatalogRulesService(em as never)
  }
  const del = (service: DefaultCpqCatalogRulesService) => service.assertSpecificationCanBeDeleted({ specId: 'spec-1', ...SCOPE })

  it('allows deleting a specification nothing uses (deleted rows, ended inventory and other specs do not count)', async () => {
    const service = serviceWith({
      offerings: [{ specId: 'spec-1', name: 'Gone', deletedAt: new Date() }, { specId: 'spec-2', name: 'Other' }],
      slots: [{ specId: 'spec-1', name: 'Gone', deletedAt: new Date() }, { specId: 'b', targetSpecId: 'spec-1', name: 'Gone', deletedAt: new Date() }],
      items: [
        { specId: 'spec-1', subscriptionId: 'sub-live', status: 'terminated' },
        { specId: 'spec-1', subscriptionId: 'sub-live', status: 'superseded' },
        { specId: 'spec-1', subscriptionId: 'sub-live', status: 'active', deletedAt: new Date() },
      ],
      assets: [{ specId: 'spec-1', status: 'returned' }, { specId: 'spec-1', subscriptionId: 'sub-live', status: 'cancelled' }],
    })
    await expect(del(service)).resolves.toBeUndefined()
  })

  it('refuses while offerings, own slots or slots of other bundles use it (inactive rows count), naming them', async () => {
    const err = await ruleError(del(serviceWith({
      offerings: [{ specId: 'spec-1', name: 'Fiber 300', isActive: false }, { specId: 'spec-1', name: 'Fiber 1G' }],
      slots: [
        { specId: 'spec-1', name: 'Router slot', targetSpecId: 'spec-9' },
        { specId: 'bundle-a', name: 'Access', targetSpecId: 'spec-1', isActive: false },
      ],
      specs: [{ id: 'bundle-a', name: 'Business bundle' }],
    })))
    expect(err).toMatchObject({ code: 'SPEC_IN_USE', status: 400 })
    expect(err.params).toEqual({
      offeringCount: 2,
      slotCount: 1,
      targetingSlotCount: 1,
      inventoryCount: 0,
      offerings: ['Fiber 300', 'Fiber 1G'],
      slots: ['Router slot'],
      bundles: ['Business bundle'],
    })
    expect(err.message).toBe(
      'SPEC_IN_USE: The specification cannot be deleted while it is in use: 2 offering(s) (Fiber 300, Fiber 1G); 1 bundle slot(s) (Router slot); 1 slot(s) of other bundles (Business bundle)',
    )
  })

  it('refuses while active inventory is built on it, even with its offerings gone', async () => {
    const err = await ruleError(del(serviceWith({
      offerings: [{ specId: 'spec-1', name: 'Gone', deletedAt: new Date() }],
      items: [
        { specId: 'spec-1', subscriptionId: 'sub-live', status: 'active' },
        { specId: 'spec-1', subscriptionId: 'sub-live', status: 'paused' },
        { specId: 'spec-1', subscriptionId: 'sub-live', status: 'expired' },
      ],
      assets: [{ specId: 'spec-1', subscriptionId: 'sub-live', status: 'delivered' }],
    })))
    expect(err.code).toBe('SPEC_IN_USE')
    expect(err.params).toMatchObject({ offeringCount: 0, slotCount: 0, targetingSlotCount: 0, inventoryCount: 3 })
    expect(err.message).toBe('SPEC_IN_USE: The specification cannot be deleted while it is in use: 3 active inventory item(s)')
  })

  it('ignores items and assets of a deleted subscription: they stay live but no screen shows them', async () => {
    const service = serviceWith({
      items: [{ specId: 'spec-1', subscriptionId: 'sub-gone', status: 'active' }, { specId: 'spec-1', subscriptionId: 'sub-missing', status: 'pending' }],
      assets: [{ specId: 'spec-1', subscriptionId: 'sub-gone', status: 'active' }],
    })
    await expect(del(service)).resolves.toBeUndefined()
  })

  it('counts an item of a live subscription and an asset that belongs to no subscription', async () => {
    const err = await ruleError(del(serviceWith({
      items: [{ specId: 'spec-1', subscriptionId: 'sub-live', status: 'active' }, { specId: 'spec-1', subscriptionId: 'sub-gone', status: 'active' }],
      assets: [{ specId: 'spec-1', subscriptionId: null, status: 'active' }, { specId: 'spec-1', subscriptionId: 'sub-gone', status: 'active' }],
    })))
    expect(err.params).toMatchObject({ inventoryCount: 2 })
  })

  it('scopes the live subscription subquery to the tenant and to live rows', async () => {
    const em = fakeEm(new Map<unknown, Row[]>([[CpqInventorySubscription, SUBSCRIPTIONS]]))
    await new DefaultCpqCatalogRulesService(em as never).assertSpecificationCanBeDeleted({ specId: 'spec-1', ...SCOPE })
    expect(em.createQueryBuilder).toHaveBeenCalledTimes(2)
    for (const call of em.createQueryBuilder.mock.calls) expect(call[0]).toBe(CpqInventorySubscription)
    for (const result of em.createQueryBuilder.mock.results) {
      expect((result.value as { where: jest.Mock }).where).toHaveBeenCalledWith({ ...SCOPE, deletedAt: null })
    }
  })

  it('lists at most SPEC_IN_USE_NAME_LIMIT offering names; the count stays exact', async () => {
    const offerings = Array.from({ length: SPEC_IN_USE_NAME_LIMIT + 2 }, (_, i) => ({ specId: 'spec-1', name: `O${i}` }))
    const err = await ruleError(del(serviceWith({ offerings })))
    expect(err.params?.offeringCount).toBe(SPEC_IN_USE_NAME_LIMIT + 2)
    expect(err.params?.offerings).toHaveLength(SPEC_IN_USE_NAME_LIMIT)
  })
})
