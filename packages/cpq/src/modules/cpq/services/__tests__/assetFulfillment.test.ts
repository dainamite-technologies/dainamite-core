/**
 * Device details captured at installation (spec 2026-12-10 CPQ dated
 * fulfillment operations, UC-C2, rules 6-9): validation, the unique /
 * searchable index, the change log, the asset update and the asset search.
 */
jest.mock('../../events', () => ({ emitCpqEvent: jest.fn().mockResolvedValue(undefined) }))

import { textCondition } from '../../lib/listSearch'
import {
  CpqAssetAttributeValue,
  CpqInventoryAsset,
  CpqInventorySubscription,
  CpqProductAttribute,
  CpqProductSpecification,
  CpqSubscriptionChangeLog,
} from '../../data/entities'
import { DefaultCpqInventoryService } from '../cpqInventoryService'
import {
  assertAttributeFulfillmentConfig,
  attributeValueLockKey,
  planFulfillmentCapture,
  type FulfillmentAttribute,
} from '../assetFulfillment'
import { normalizeAttributeValue } from '../../lib/fulfillmentAttributes'
import { TEST_SCOPE as SCOPE } from './_helpers/mockEm'

const SERIAL: FulfillmentAttribute = {
  code: 'serial', name: 'Serial', attributeType: 'text', options: null, constraints: null,
  isRequired: true, isUnique: true, isSearchable: true,
}
const PORT: FulfillmentAttribute = {
  code: 'port', name: 'Port', attributeType: 'number', options: null, constraints: { min: 1, max: 8 },
  isRequired: false, isUnique: false, isSearchable: false,
}
const MODEL: FulfillmentAttribute = {
  code: 'model', name: 'Model', attributeType: 'select', options: [{ value: 'zte', label: 'ZTE' }, { value: 'nokia', label: 'Nokia' }], constraints: null,
  isRequired: false, isUnique: false, isSearchable: true,
}

describe('planFulfillmentCapture (rules 7, 8)', () => {
  const asset = { name: 'ONT', configuration: { offeringName: 'ONT', speed: 300 } }

  it('merges trimmed values next to the values copied at sale and lists the changes', () => {
    const plan = planFulfillmentCapture([SERIAL, PORT], asset, { serial: '  ZTEG1234 ', port: '3' }, { requireAll: true })
    expect(plan.configuration).toEqual({ offeringName: 'ONT', speed: 300, serial: 'ZTEG1234', port: 3 })
    expect(plan.changes.map((c) => [c.attribute.code, c.previous, c.value])).toEqual([
      ['serial', undefined, 'ZTEG1234'],
      ['port', undefined, 3],
    ])
  })

  it('refuses a key that is not a fulfillment-time attribute (design-time and run-time values stay as sold, CD5)', () => {
    expect(() => planFulfillmentCapture([SERIAL], asset, { speed: 1000 })).toThrow(
      expect.objectContaining({ code: 'cpq.asset.fulfillment_value_invalid', status: 422, params: expect.objectContaining({ reason: 'not_fulfillment_attribute', attributeKey: 'speed' }) }),
    )
  })

  it('refuses a value of the wrong type or outside the number constraints', () => {
    expect(() => planFulfillmentCapture([PORT], asset, { port: 'abc' })).toThrow(
      expect.objectContaining({ code: 'cpq.asset.fulfillment_value_invalid', params: expect.objectContaining({ reason: 'check', check: 'number', attributeName: 'Port' }) }),
    )
    expect(() => planFulfillmentCapture([PORT], asset, { port: 9 })).toThrow(
      expect.objectContaining({ params: expect.objectContaining({ reason: 'check', check: 'max', max: 8 }) }),
    )
  })

  it('refuses a value that is not one of the options', () => {
    expect(() => planFulfillmentCapture([MODEL], asset, { model: 'huawei' })).toThrow(
      expect.objectContaining({ params: expect.objectContaining({ reason: 'check', check: 'options', options: ['zte', 'nokia'] }) }),
    )
  })

  it('with requireAll (activation) refuses a required attribute without a value, naming the line', () => {
    expect(() => planFulfillmentCapture([SERIAL, PORT], asset, { port: 2 }, { requireAll: true, orderLineId: 'L2' })).toThrow(
      expect.objectContaining({
        code: 'cpq.asset.fulfillment_value_required',
        status: 422,
        params: { attributeKey: 'serial', attributeName: 'Serial', assetName: 'ONT', orderLineId: 'L2' },
      }),
    )
  })

  it('refuses clearing a required value, clears an optional one', () => {
    const captured = { name: 'ONT', configuration: { serial: 'ZTEG1234', port: 3 } }
    expect(() => planFulfillmentCapture([SERIAL, PORT], captured, { serial: '' })).toThrow(
      expect.objectContaining({ code: 'cpq.asset.fulfillment_value_required' }),
    )
    const plan = planFulfillmentCapture([SERIAL, PORT], captured, { port: null })
    expect(plan.configuration).toEqual({ serial: 'ZTEG1234' })
    expect(plan.changes).toEqual([{ attribute: PORT, previous: 3, value: undefined }])
  })

  it('reports no change when the value is the same', () => {
    expect(planFulfillmentCapture([SERIAL], { name: 'ONT', configuration: { serial: 'ZTEG1234' } }, { serial: 'ZTEG1234' }).changes).toEqual([])
  })
})

describe('normalizeAttributeValue', () => {
  it('compares serials case-insensitively and numbers by value', () => {
    expect(normalizeAttributeValue('text', ' ztEG1234 ')).toBe('zteg1234')
    expect(normalizeAttributeValue('number', '10.0')).toBe('10')
    expect(normalizeAttributeValue('text', '')).toBeNull()
    expect(normalizeAttributeValue('boolean', true)).toBeNull()
  })
})

type Row = Record<string, unknown>

/** An EntityManager mock that answers by entity, with `execute` for the advisory locks. */
function createEm(data: {
  attributes?: FulfillmentAttribute[]
  assets?: Row[]
  values?: Row[]
  subscriptions?: Row[]
  specs?: Row[]
  changeLogs?: Row[]
}) {
  const values = data.values ?? []
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([key, expected]) => {
      if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
        const op = expected as { $in?: unknown[]; $ne?: unknown }
        if (op.$in) return op.$in.includes(row[key])
        if ('$ne' in op) return row[key] !== op.$ne
      }
      if (key === 'organizationId' || key === 'tenantId' || key === 'deletedAt') return true
      return (row[key] ?? null) === expected
    })
  const em: Record<string, jest.Mock> = {
    execute: jest.fn(async () => []),
    flush: jest.fn(async () => undefined),
    persist: jest.fn((entity: Row) => { values.push(entity) }),
    create: jest.fn((_entity: unknown, row: Row) => ({ id: `new-${values.length + 1}`, ...row })),
    find: jest.fn(async (entity: unknown, where: Row) => {
      if (entity === CpqProductAttribute) return data.attributes ?? []
      if (entity === CpqAssetAttributeValue) return values.filter((row) => matches(row, where))
      return []
    }),
    findOne: jest.fn(async (entity: unknown, where: Row) => {
      const pool = entity === CpqInventoryAsset ? data.assets
        : entity === CpqInventorySubscription ? data.subscriptions
          : entity === CpqProductSpecification ? data.specs
            : entity === CpqSubscriptionChangeLog ? data.changeLogs
              : []
      return (pool ?? []).find((row) => ('id' in where ? row.id === where.id : matches(row, where))) ?? null
    }),
    findAndCount: jest.fn(async () => [[], 0]),
    transactional: jest.fn(async (callback: (tx: unknown) => Promise<unknown>): Promise<unknown> => callback(em)),
  }
  return { em, values }
}

function ont(overrides: Row = {}): Row {
  return {
    id: 'asset-2', code: 'AST-2', name: 'ONT', status: 'pending', specId: 'spec-ont', subscriptionId: 'sub-2',
    configuration: { offeringName: 'ONT' }, deletedAt: null, ...overrides,
  }
}

describe('captureFulfillmentValues (rules 7, 9)', () => {
  it('stores serial ZTEG1234 on the ONT asset, indexes it and writes a fulfillment change log', async () => {
    const asset = ont()
    const { em, values } = createEm({ attributes: [SERIAL], assets: [asset], subscriptions: [{ id: 'sub-2', code: 'SUB-2', name: 'Fiber 300', organizationId: SCOPE.organizationId, tenantId: SCOPE.tenantId }] })
    const service = new DefaultCpqInventoryService(em as never)

    const saved = await service.captureFulfillmentValues(asset as never, { serial: 'ZTEG1234' }, SCOPE, { requireAll: true, orderLineId: 'L2', sourceOrderId: 'oc2' })

    expect(saved.configuration).toEqual({ offeringName: 'ONT', serial: 'ZTEG1234' })
    // Locked before the duplicate check, on the key every claimer of the value shares.
    expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), [attributeValueLockKey(SCOPE, 'serial', 'zteg1234')])
    // The persisted rows: the index row and the change-log entry.
    expect(values.filter((row) => row.valueNormalized !== undefined)).toEqual([
      expect.objectContaining({ assetId: 'asset-2', attributeKey: 'serial', valueNormalized: 'zteg1234', isUnique: true, releasedAt: null }),
    ])
    const log = values.find((row) => row.changeType === 'fulfillment')
    expect(log).toMatchObject({
      subscriptionId: 'sub-2',
      changeType: 'fulfillment',
      sourceOrderId: null,
      lineChanges: [expect.objectContaining({
        action: 'fulfillment', assetId: 'asset-2', attributeKey: 'serial', attributeName: 'Serial',
        previousValue: null, value: 'ZTEG1234', orderLineId: 'L2', sourceOrderId: 'oc2',
      })],
    })
  })

  it('initial: adds the values to the subscription created entry instead of a separate fulfillment entry', async () => {
    const asset = ont()
    const created: Row = { id: 'log-1', subscriptionId: 'sub-2', sourceOrderId: 'oc2', changeType: 'created', organizationId: SCOPE.organizationId, tenantId: SCOPE.tenantId, lineChanges: [{ action: 'add', name: 'Fiber 300' }] }
    // `lastChangeLogId` stays unset on a new subscription: the entry is found by (subscription, source order).
    const subscription = { id: 'sub-2', code: 'SUB-2', name: 'Fiber 300', lastChangeLogId: null, organizationId: SCOPE.organizationId, tenantId: SCOPE.tenantId }
    const { em, values } = createEm({ attributes: [SERIAL], assets: [asset], subscriptions: [subscription], changeLogs: [created] })
    const service = new DefaultCpqInventoryService(em as never)

    await service.captureFulfillmentValues(asset as never, { serial: 'ZTEG1234' }, SCOPE, { requireAll: true, orderLineId: 'L2', sourceOrderId: 'oc2', initial: true })

    expect(values.find((row) => row.changeType === 'fulfillment')).toBeUndefined()
    expect(created.lineChanges).toEqual([
      { action: 'add', name: 'Fiber 300' },
      expect.objectContaining({ action: 'fulfillment', assetId: 'asset-2', attributeKey: 'serial', value: 'ZTEG1234' }),
    ])
  })

  it('initial without a created entry falls back to a fulfillment entry', async () => {
    const asset = ont()
    const { em, values } = createEm({ attributes: [SERIAL], assets: [asset], subscriptions: [{ id: 'sub-2', code: 'SUB-2', name: 'Fiber 300', lastChangeLogId: null, organizationId: SCOPE.organizationId, tenantId: SCOPE.tenantId }] })
    const service = new DefaultCpqInventoryService(em as never)

    await service.captureFulfillmentValues(asset as never, { serial: 'ZTEG1234' }, SCOPE, { initial: true })

    expect(values.find((row) => row.changeType === 'fulfillment')).toBeDefined()
  })

  it('initial: never joins the created entry of another order', async () => {
    const asset = ont()
    const other: Row = { id: 'log-0', subscriptionId: 'sub-2', sourceOrderId: 'oc-other', changeType: 'created', organizationId: SCOPE.organizationId, tenantId: SCOPE.tenantId, lineChanges: [] }
    const subscription = { id: 'sub-2', code: 'SUB-2', name: 'Fiber 300', lastChangeLogId: null, organizationId: SCOPE.organizationId, tenantId: SCOPE.tenantId }
    const { em, values } = createEm({ attributes: [SERIAL], assets: [asset], subscriptions: [subscription], changeLogs: [other] })
    const service = new DefaultCpqInventoryService(em as never)

    await service.captureFulfillmentValues(asset as never, { serial: 'ZTEG1234' }, SCOPE, { sourceOrderId: 'oc2', initial: true })

    expect(other.lineChanges).toEqual([])
    expect(values.find((row) => row.changeType === 'fulfillment')).toBeDefined()
  })

  it('refuses a serial held by another live asset, naming the asset and its subscription, and changes nothing', async () => {
    const asset = ont()
    const holder = { id: 'asset-1', code: 'AST-1', name: 'ONT', status: 'active', subscriptionId: 'sub-1', deletedAt: null }
    const { em, values } = createEm({
      attributes: [SERIAL],
      assets: [asset, holder],
      subscriptions: [{ id: 'sub-1', code: 'SUB-1', name: 'Fiber 300 (Kowalski)' }],
      values: [{ id: 'v1', assetId: 'asset-1', attributeKey: 'serial', valueNormalized: 'zteg1234', isUnique: true, releasedAt: null }],
    })
    const service = new DefaultCpqInventoryService(em as never)

    await expect(service.captureFulfillmentValues(asset as never, { serial: 'zteg1234' }, SCOPE, { requireAll: true })).rejects.toMatchObject({
      code: 'cpq.asset.attribute_value_taken',
      status: 422,
      params: {
        attributeKey: 'serial', attributeName: 'Serial', value: 'zteg1234',
        assetId: 'asset-1', assetCode: 'AST-1', assetName: 'ONT',
        subscriptionId: 'sub-1', subscriptionCode: 'SUB-1', subscriptionName: 'Fiber 300 (Kowalski)',
      },
    })
    expect(asset.configuration).toEqual({ offeringName: 'ONT' })
    expect(values).toHaveLength(1)
    expect(values[0].releasedAt).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([['returned'], ['cancelled']])('a serial held by a %s asset is free: its row is released and the new asset claims it', async (status) => {
    const asset = ont()
    const holder = { id: 'asset-1', code: 'AST-1', name: 'ONT', status, subscriptionId: 'sub-1', deletedAt: null }
    const { em, values } = createEm({
      attributes: [SERIAL],
      assets: [asset, holder],
      values: [{ id: 'v1', assetId: 'asset-1', attributeKey: 'serial', valueNormalized: 'zteg1234', isUnique: true, releasedAt: null }],
    })
    const service = new DefaultCpqInventoryService(em as never)

    await service.captureFulfillmentValues(asset as never, { serial: 'ZTEG1234' }, SCOPE)

    expect(values[0].releasedAt).toBeInstanceOf(Date)
    expect(values[1]).toMatchObject({ assetId: 'asset-2', valueNormalized: 'zteg1234', releasedAt: null })
    // The release is flushed before the new row is created (partial unique index).
    expect(em.flush.mock.invocationCallOrder[0]).toBeLessThan(em.create.mock.invocationCallOrder[0])
  })

  it('a deleted holder frees the value too', async () => {
    const asset = ont()
    const { em, values } = createEm({
      attributes: [SERIAL],
      assets: [asset, { id: 'asset-1', code: 'AST-1', name: 'ONT', status: 'active', deletedAt: new Date() }],
      values: [{ id: 'v1', assetId: 'asset-1', attributeKey: 'serial', valueNormalized: 'zteg1234', isUnique: true, releasedAt: null }],
    })
    await new DefaultCpqInventoryService(em as never).captureFulfillmentValues(asset as never, { serial: 'ZTEG1234' }, SCOPE)
    expect(values[0].releasedAt).toBeInstanceOf(Date)
  })

  it('changing a serial releases the old row of the asset and indexes the new value', async () => {
    const asset = ont({ configuration: { serial: 'OLD1' } })
    const { em, values } = createEm({
      attributes: [SERIAL],
      assets: [asset],
      values: [{ id: 'v1', assetId: 'asset-2', attributeKey: 'serial', valueNormalized: 'old1', isUnique: true, releasedAt: null }],
    })
    await new DefaultCpqInventoryService(em as never).captureFulfillmentValues(asset as never, { serial: 'NEW1' }, SCOPE)
    expect(values[0].releasedAt).toBeInstanceOf(Date)
    expect(values[1]).toMatchObject({ valueNormalized: 'new1', releasedAt: null })
  })

  it('a searchable, non-unique value is indexed without a lock or a duplicate check', async () => {
    const asset = ont()
    const { em, values } = createEm({
      attributes: [MODEL],
      assets: [asset],
      values: [{ id: 'v1', assetId: 'asset-9', attributeKey: 'model', valueNormalized: 'zte', isUnique: false, releasedAt: null }],
    })
    await new DefaultCpqInventoryService(em as never).captureFulfillmentValues(asset as never, { model: 'zte' }, SCOPE)
    expect(em.execute).not.toHaveBeenCalled()
    expect(values[1]).toMatchObject({ assetId: 'asset-2', attributeKey: 'model', valueNormalized: 'zte', isUnique: false })
  })

  it('maps a unique violation of a concurrent claim (the index is the final guard) to the coded refusal', async () => {
    const asset = ont()
    const { em } = createEm({ attributes: [SERIAL], assets: [asset] })
    em.flush.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }))

    await expect(new DefaultCpqInventoryService(em as never).captureFulfillmentValues(asset as never, { serial: 'ZTEG1234' }, SCOPE)).rejects.toMatchObject({
      code: 'cpq.asset.attribute_value_taken',
      params: { attributeKey: 'serial', value: 'ZTEG1234' },
    })
  })

  it('does nothing for an asset whose specification has no fulfillment-time attribute and an empty patch', async () => {
    const asset = ont({ specId: 'spec-plain' })
    const { em } = createEm({ attributes: [], assets: [asset] })
    await new DefaultCpqInventoryService(em as never).captureFulfillmentValues(asset as never, {}, SCOPE, { requireAll: true })
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
  })
})

describe('updateAsset with a configuration patch (rule 7b)', () => {
  it('runs the field update and the capture in one transaction, recording the operator', async () => {
    const asset = ont({ status: 'active' })
    const { em, values } = createEm({ attributes: [SERIAL], assets: [asset], subscriptions: [{ id: 'sub-2', code: 'SUB-2', name: 'Fiber' }] })
    const service = new DefaultCpqInventoryService(em as never)

    const saved = await service.updateAsset('asset-2', { name: 'ONT (hall)', configuration: { serial: 'ZTEG1234' } }, SCOPE, { performedByUserId: 'user-1' })

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(saved).toMatchObject({ name: 'ONT (hall)', configuration: { offeringName: 'ONT', serial: 'ZTEG1234' } })
    expect(values.find((row) => row.changeType === 'fulfillment')).toMatchObject({ performedByUserId: 'user-1' })
  })

  it('without configuration updates as before, outside a transaction', async () => {
    const asset = ont()
    const { em } = createEm({ assets: [asset] })
    await new DefaultCpqInventoryService(em as never).updateAsset('asset-2', { name: 'Renamed' }, SCOPE)
    expect(em.transactional).not.toHaveBeenCalled()
    expect(asset.name).toBe('Renamed')
  })
})

describe('listAssets by a searchable device detail (rule 9, Phase 3 step 3)', () => {
  const indexed = [{ id: 'v1', assetId: 'asset-2', attributeKey: 'serial', valueNormalized: 'zteg1234', isUnique: true, releasedAt: null }]

  it('search ZTEG1234 also matches the asset holding that serial', async () => {
    const { em } = createEm({ values: [...indexed] })
    await new DefaultCpqInventoryService(em as never).listAssets({ search: 'ZTEG1234' }, SCOPE)
    const where = em.findAndCount.mock.calls[0][1] as unknown as { $or: unknown[] }
    expect(where.$or).toEqual([
      textCondition('code', 'ZTEG1234'),
      textCondition('name', 'ZTEG1234'),
      { id: { $in: ['asset-2'] } },
    ])
  })

  it('attributeKey + attributeValue filters to the holder of the value', async () => {
    const { em } = createEm({ values: [...indexed] })
    await new DefaultCpqInventoryService(em as never).listAssets({ attributeKey: 'serial', attributeValue: 'zteg1234' }, SCOPE)
    expect(em.findAndCount.mock.calls[0][1]).toMatchObject({ id: { $in: ['asset-2'] } })
  })

  it('a released value (the device was swapped) finds nothing', async () => {
    const { em } = createEm({ values: [{ ...indexed[0], releasedAt: new Date() }] })
    await new DefaultCpqInventoryService(em as never).listAssets({ attributeValue: 'ZTEG1234' }, SCOPE)
    expect(em.findAndCount.mock.calls[0][1]).toMatchObject({ id: { $in: [] } })
  })
})

describe('assertAttributeFulfillmentConfig (rules 6, 9)', () => {
  const specs = [
    { id: 'spec-ont', code: 'ONT', name: 'ONT device', isAssetizable: true },
    { id: 'spec-svc', code: 'FIBER', name: 'Fiber service', isAssetizable: false },
  ]

  it('accepts a unique, searchable fulfillment-time text attribute on an assetizable specification', async () => {
    const { em } = createEm({ specs })
    await expect(assertAttributeFulfillmentConfig(em as never, SCOPE, {
      specId: 'spec-ont', resolutionTime: 'fulfillment_time', attributeType: 'text', isUnique: true, isSearchable: true,
    })).resolves.toBeUndefined()
  })

  it('refuses fulfillment_time on a specification that creates no assets', async () => {
    const { em } = createEm({ specs })
    await expect(assertAttributeFulfillmentConfig(em as never, SCOPE, { specId: 'spec-svc', resolutionTime: 'fulfillment_time', attributeType: 'text' })).rejects.toMatchObject({
      code: 'cpq.attribute.fulfillment_time_not_assetizable',
      status: 400,
      params: { specName: 'Fiber service', specCode: 'FIBER' },
    })
  })

  it('refuses the flags on a run-time attribute and on a boolean attribute', async () => {
    const { em } = createEm({ specs })
    await expect(assertAttributeFulfillmentConfig(em as never, SCOPE, { specId: 'spec-ont', resolutionTime: 'run_time', attributeType: 'text', isUnique: true })).rejects.toMatchObject({
      code: 'cpq.attribute.flags_not_supported',
      params: { reason: 'not_fulfillment_time' },
    })
    await expect(assertAttributeFulfillmentConfig(em as never, SCOPE, { specId: 'spec-ont', resolutionTime: 'fulfillment_time', attributeType: 'boolean', isSearchable: true })).rejects.toMatchObject({
      code: 'cpq.attribute.flags_not_supported',
      params: { reason: 'attribute_type', attributeType: 'boolean' },
    })
  })

  it('on update, skips the check when none of the fields it reads changes (legacy rows stay editable)', async () => {
    const { em } = createEm({ specs })
    const stored = { specId: 'spec-svc', resolutionTime: 'fulfillment_time', attributeType: 'text', isUnique: false, isSearchable: false }
    await expect(assertAttributeFulfillmentConfig(em as never, SCOPE, { ...stored }, stored)).resolves.toBeUndefined()
    expect(em.findOne).not.toHaveBeenCalled()
  })
})
