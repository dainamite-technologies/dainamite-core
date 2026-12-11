import { DefaultCpqInventoryService, type ArcLineChange } from '../cpqInventoryService'
import { createMockEm, TEST_SCOPE as SCOPE } from './_helpers/mockEm'

// XD-250 ARC unit tests for cpqInventoryService.apply* primitives.
// Shared mock EM in `_helpers/mockEm.ts` is also consumed by
// cpqInventoryService.test.ts.

function makeService() {
  const em = createMockEm()
  const service = new DefaultCpqInventoryService(em as unknown as never)
  return { em, service }
}

function fakeSub(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub-1',
    organizationId: SCOPE.organizationId,
    tenantId: SCOPE.tenantId,
    customerId: 'cust-1',
    code: 'SUB-2026-00001',
    name: 'Test Subscription',
    status: 'active',
    billingCycle: 'monthly',
    currencyCode: 'USD',
    mrcAmount: '100',
    nrcAmount: '0',
    currentTermStart: new Date('2026-01-01'),
    currentTermEnd: new Date('2027-01-01'),
    termMonths: 12,
    autoRenew: true,
    activatedAt: new Date('2026-01-01'),
    suspendedAt: null,
    terminatedAt: null,
    mergedIntoSubscriptionId: null,
    lastChangeLogId: null,
    version: 1,
    sourceQuoteId: 'orig-q',
    sourceOrderId: 'orig-o',
    metadata: null,
    pricingSummary: null,
    description: null,
    startDate: null,
    ...overrides,
  }
}

function fakeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-1',
    subscriptionId: 'sub-1',
    customerId: 'cust-1',
    organizationId: SCOPE.organizationId,
    tenantId: SCOPE.tenantId,
    parentItemId: null,
    productId: null,
    offeringId: null,
    specId: null,
    name: 'Existing Item',
    status: 'active',
    configuration: {},
    charges: null,
    mrcAmount: '50',
    nrcAmount: '0',
    currencyCode: 'USD',
    quantity: 1,
    capacityTotal: null,
    capacityUsed: null,
    capacityUnit: null,
    sourceQuoteLineId: null,
    metadata: null,
    sortOrder: 0,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

describe('DefaultCpqInventoryService.applyAmendment', () => {
  it('cancels an existing item and recomputes subscription MRC', async () => {
    const { em, service } = makeService()
    const sub = fakeSub({ mrcAmount: '100' })
    const item = fakeItem({ id: 'item-keep', mrcAmount: '50', status: 'active' })
    const cancelTarget = fakeItem({ id: 'item-cancel', mrcAmount: '50', status: 'active' })

    // findIdempotentChangeLog → no prior log
    em.findOne.mockResolvedValueOnce(null)
    // requireSubscription
    em.findOne.mockResolvedValueOnce(sub)
    // snapshotSubscription: items + assets BEFORE
    em.find.mockResolvedValueOnce([item, cancelTarget])
    em.find.mockResolvedValueOnce([])
    // applyLineChanges 'cancel' lookup
    em.findOne.mockResolvedValueOnce(cancelTarget)
    // assets attached to cancelled item (none)
    em.find.mockResolvedValueOnce([])
    // recomputeSubscriptionAggregatesInPlace — fetch active items
    em.find.mockResolvedValueOnce([item])
    // snapshotSubscription AFTER: items + assets
    em.find.mockResolvedValueOnce([item, cancelTarget])
    em.find.mockResolvedValueOnce([])

    const lineChanges: ArcLineChange[] = [
      {
        action: 'cancel',
        sourceSubscriptionItemId: cancelTarget.id,
        quoteLineId: 'ql-cancel',
      },
    ]

    const result = await service.applyAmendment(
      {
        subscriptionId: sub.id,
        sourceQuoteId: 'q-arc',
        sourceOrderId: 'o-arc',
        performedByUserId: null,
        lineChanges,
      },
      SCOPE,
    )

    expect(cancelTarget.status).toBe('terminated')
    expect(sub.mrcAmount).toBe('50') // only item-keep remains
    expect(result.changeLog).toMatchObject({
      changeType: 'amend',
      sourceQuoteId: 'q-arc',
      sourceOrderId: 'o-arc',
    })
    expect(em.persist).toHaveBeenCalled() // ChangeLog row persisted
    expect(sub.lastChangeLogId).toBe(result.changeLog.id)
  })

  it('is idempotent on re-run with same (orderId, subId)', async () => {
    const { em, service } = makeService()
    const existingLog = {
      id: 'log-1',
      changeType: 'amend',
      sourceOrderId: 'o-arc',
      subscriptionId: 'sub-1',
      beforeSnapshot: null,
      afterSnapshot: null,
    }

    em.findOne.mockResolvedValueOnce(existingLog) // findIdempotentChangeLog returns existing
    const sub = fakeSub()
    em.findOne.mockResolvedValueOnce(sub) // requireSubscription

    const result = await service.applyAmendment(
      {
        subscriptionId: 'sub-1',
        sourceQuoteId: 'q-arc',
        sourceOrderId: 'o-arc',
        performedByUserId: null,
        lineChanges: [],
      },
      SCOPE,
    )

    expect(result.changeLog).toBe(existingLog)
    // No mutation: persist was not called for items/log
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('throws 400 when cancel line is missing sourceSubscriptionItemId', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce(null)
    em.findOne.mockResolvedValueOnce(fakeSub())
    em.find.mockResolvedValueOnce([]) // snapshot items
    em.find.mockResolvedValueOnce([]) // snapshot assets

    await expect(
      service.applyAmendment(
        {
          subscriptionId: 'sub-1',
          sourceQuoteId: 'q-arc',
          sourceOrderId: 'o-arc',
          performedByUserId: null,
          lineChanges: [{ action: 'cancel' }],
        },
        SCOPE,
      ),
    ).rejects.toMatchObject({
      status: 400,
      error: expect.stringContaining('sourceSubscriptionItemId'),
    })
  })

  it('throws 400 when add line is missing itemInput', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce(null)
    em.findOne.mockResolvedValueOnce(fakeSub())
    em.find.mockResolvedValueOnce([])
    em.find.mockResolvedValueOnce([])

    await expect(
      service.applyAmendment(
        {
          subscriptionId: 'sub-1',
          sourceQuoteId: 'q-arc',
          sourceOrderId: 'o-arc',
          performedByUserId: null,
          lineChanges: [{ action: 'add' }],
        },
        SCOPE,
      ),
    ).rejects.toMatchObject({
      status: 400,
      error: expect.stringContaining('itemInput'),
    })
  })
})

describe('DefaultCpqInventoryService.applyCancel', () => {
  it('terminates the subscription and writes a cancel ChangeLog with ETF + reason', async () => {
    const { em, service } = makeService()
    const sub = fakeSub({ status: 'active' })

    em.findOne.mockResolvedValueOnce(null) // findIdempotentChangeLog
    em.findOne.mockResolvedValueOnce(sub) // requireSubscription
    em.find.mockResolvedValueOnce([]) // snapshot items
    em.find.mockResolvedValueOnce([]) // snapshot assets

    // transitionSubscriptionStatus internals: findOne (sub) + find (items) + find (assets)
    em.findOne.mockResolvedValueOnce(sub)
    em.find.mockResolvedValueOnce([])
    em.find.mockResolvedValueOnce([])

    // requireSubscription (reload after transition)
    em.findOne.mockResolvedValueOnce(sub)
    // snapshot AFTER
    em.find.mockResolvedValueOnce([])
    em.find.mockResolvedValueOnce([])

    const result = await service.applyCancel(
      {
        subscriptionId: sub.id,
        sourceQuoteId: 'q-cancel',
        sourceOrderId: 'o-cancel',
        performedByUserId: 'user-1',
        etfAmount: '500.00',
        etfCurrency: 'USD',
        reasonCode: 'non-payment',
        reasonText: 'Account 90+ days past due',
      },
      SCOPE,
    )

    expect(sub.status).toBe('terminated')
    expect(result.changeLog).toMatchObject({
      changeType: 'cancel',
      reasonCode: 'non-payment',
      reasonText: 'Account 90+ days past due',
      etfAmount: '500.00',
      etfCurrency: 'USD',
    })
  })

  it('refuses to cancel a subscription that is already terminated', async () => {
    const { em, service } = makeService()
    const sub = fakeSub({ status: 'terminated' })

    em.findOne.mockResolvedValueOnce(null)
    em.findOne.mockResolvedValueOnce(sub)
    em.find.mockResolvedValueOnce([]) // snapshot items
    em.find.mockResolvedValueOnce([]) // snapshot assets

    await expect(
      service.applyCancel(
        {
          subscriptionId: sub.id,
          sourceQuoteId: 'q-cancel',
          sourceOrderId: 'o-cancel',
          performedByUserId: null,
        },
        SCOPE,
      ),
    ).rejects.toMatchObject({
      status: 409,
      error: expect.stringContaining('terminated'),
    })
  })

  it('is idempotent on re-run with same (orderId, subId)', async () => {
    const { em, service } = makeService()
    const existingLog = {
      id: 'log-cancel',
      changeType: 'cancel',
      sourceOrderId: 'o-cancel',
      subscriptionId: 'sub-1',
    }
    em.findOne.mockResolvedValueOnce(existingLog)
    em.findOne.mockResolvedValueOnce(fakeSub())

    const result = await service.applyCancel(
      {
        subscriptionId: 'sub-1',
        sourceQuoteId: 'q-cancel',
        sourceOrderId: 'o-cancel',
        performedByUserId: null,
      },
      SCOPE,
    )

    expect(result.changeLog).toBe(existingLog)
  })
})

describe('DefaultCpqInventoryService.applyMergeRenewal', () => {
  it('refuses fewer than two source subscriptions', async () => {
    const { service } = makeService()
    await expect(
      service.applyMergeRenewal(
        {
          sourceIds: ['only-one'],
          term: { newTermStart: new Date(), newTermEnd: new Date() },
          mergeMeta: {},
          lineChanges: [],
          sourceQuoteId: 'q',
          sourceOrderId: 'o',
          performedByUserId: null,
        },
        SCOPE,
      ),
    ).rejects.toMatchObject({
      status: 400,
      error: expect.stringContaining('at least two'),
    })
  })

  it('refuses sources with mismatched customer / currency / billingCycle', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce(null) // existingSourceLogs probe — find call below
    em.find.mockResolvedValueOnce([]) // existingSourceLogs (none)
    em.find.mockResolvedValueOnce([
      fakeSub({ id: 's1', currencyCode: 'USD' }),
      fakeSub({ id: 's2', currencyCode: 'EUR' }),
    ])

    await expect(
      service.applyMergeRenewal(
        {
          sourceIds: ['s1', 's2'],
          term: { newTermStart: new Date(), newTermEnd: new Date() },
          mergeMeta: {},
          lineChanges: [],
          sourceQuoteId: 'q',
          sourceOrderId: 'o',
          performedByUserId: null,
        },
        SCOPE,
      ),
    ).rejects.toMatchObject({
      status: 400,
      error: expect.stringContaining('share customer'),
    })
  })
})

describe('applyMergeRenewal keeps the bundle hierarchy', () => {
  it('re-links carried-over components to their cloned bundle item', async () => {
    const { em, service } = makeService()
    const s1 = fakeSub({ id: 's1', code: 'SUB-1' })
    const s2 = fakeSub({ id: 's2', code: 'SUB-2' })
    const itemsBySub: Record<string, unknown[]> = {
      s1: [
        fakeItem({ id: 'bundle', subscriptionId: 's1', name: 'Triple Play' }),
        fakeItem({ id: 'tv', subscriptionId: 's1', parentItemId: 'bundle', name: 'TV' }),
        fakeItem({ id: 'orphan', subscriptionId: 's1', parentItemId: 'gone', name: 'Orphan' }),
      ],
      s2: [fakeItem({ id: 'phone', subscriptionId: 's2', name: 'Phone' })],
    }
    const entityName = (entity: unknown) => (entity as { name: string }).name
    em.find.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entityName(entity) === 'CpqInventorySubscription') return [s1, s2]
      if (entityName(entity) === 'CpqInventorySubscriptionItem' && typeof where.subscriptionId === 'string') {
        return itemsBySub[where.subscriptionId] ?? []
      }
      return []
    })
    em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entityName(entity) === 'CpqInventorySubscription') return [s1, s2].find((s) => s.id === where.id) ?? null
      return null
    })

    await service
      .applyMergeRenewal(
        {
          sourceIds: ['s1', 's2'],
          term: { newTermStart: new Date('2027-01-01'), newTermEnd: new Date('2028-01-01') },
          mergeMeta: { newSubCode: 'SUB-M', newSubName: 'Merged' },
          lineChanges: [],
          sourceQuoteId: 'q',
          sourceOrderId: 'o',
          performedByUserId: null,
        },
        SCOPE,
      )
      .catch(() => undefined) // later phases are not under test; the clones are created first

    const clones = em.create.mock.results
      .map((r) => r.value as Record<string, unknown>)
      .filter((v) => typeof v.name === 'string' && ['Triple Play', 'TV', 'Orphan', 'Phone'].includes(v.name as string))
    const byName = new Map(clones.map((c) => [c.name, c]))
    const bundle = byName.get('Triple Play') as Record<string, unknown>
    expect(bundle).toBeDefined()
    expect(bundle.parentItemId).toBeNull()
    expect((byName.get('TV') as Record<string, unknown>).parentItemId).toBe(bundle.id)
    expect((byName.get('Orphan') as Record<string, unknown>).parentItemId).toBeNull()
    expect((byName.get('Phone') as Record<string, unknown>).parentItemId).toBeNull()
  })
})

describe('applyAmendment with devices (assets, #126)', () => {
  function fakeAsset(overrides: Record<string, unknown> = {}) {
    return { id: 'asset-ont', subscriptionId: 'sub-1', subscriptionItemId: 'item-bundle', name: 'ONT', status: 'active', quantity: 1, ...overrides }
  }

  it('returns a removed device and keeps a kept one untouched', async () => {
    const { em, service } = makeService()
    const sub = fakeSub()
    const bundle = fakeItem({ id: 'item-bundle', mrcAmount: '0' })
    const removed = fakeAsset()
    const kept = fakeAsset({ id: 'asset-router', name: 'Router' })

    em.findOne.mockResolvedValueOnce(null) // no prior change log
    em.findOne.mockResolvedValueOnce(sub)
    em.find.mockResolvedValueOnce([bundle]) // snapshot before: items
    em.find.mockResolvedValueOnce([removed, kept]) // snapshot before: assets
    em.findOne.mockResolvedValueOnce(removed) // the asset of the cancel line

    const result = await service.applyAmendment(
      {
        subscriptionId: sub.id,
        sourceQuoteId: 'q-arc',
        sourceOrderId: 'o-arc',
        performedByUserId: null,
        lineChanges: [
          { action: 'cancel', sourceAssetId: removed.id, quoteLineId: 'ql-ont' },
          { action: 'modify', sourceAssetId: kept.id, quoteLineId: 'ql-router' },
        ],
      },
      SCOPE,
    )

    expect(removed.status).toBe('returned')
    expect(kept.status).toBe('active')
    // The device line never touches a subscription item.
    expect(bundle.status).toBe('active')
    expect(result.changeLog.lineChanges).toEqual([
      { action: 'retire_asset', assetId: 'asset-ont', quoteLineId: 'ql-ont', status: 'returned', name: 'ONT' },
    ])
  })

  it('cancels a removed device that was never delivered', async () => {
    const { em, service } = makeService()
    const pending = fakeAsset({ status: 'pending' })
    em.findOne.mockResolvedValueOnce(null)
    em.findOne.mockResolvedValueOnce(fakeSub())
    em.findOne.mockResolvedValueOnce(pending)

    await service.applyAmendment(
      { subscriptionId: 'sub-1', sourceQuoteId: 'q', sourceOrderId: 'o', performedByUserId: null, lineChanges: [{ action: 'cancel', sourceAssetId: pending.id }] },
      SCOPE,
    )
    expect(pending.status).toBe('cancelled')
  })

  it('adds an assetizable offering as an asset under its parent item, without a subscription item', async () => {
    const { em, service } = makeService()
    em.findOne.mockResolvedValueOnce(null)
    em.findOne.mockResolvedValueOnce(fakeSub())
    em.find.mockResolvedValueOnce([]) // snapshot before: items
    em.find.mockResolvedValueOnce([]) // snapshot before: assets
    em.find.mockResolvedValueOnce([{ id: 'spec-ont', isAssetizable: true }]) // assetizable specs of add lines
    em.findOne.mockResolvedValueOnce(fakeItem({ id: 'item-bundle' })) // the modify line's item

    const result = await service.applyAmendment(
      {
        subscriptionId: 'sub-1',
        sourceQuoteId: 'q',
        sourceOrderId: 'o',
        performedByUserId: null,
        lineChanges: [
          { action: 'modify', sourceSubscriptionItemId: 'item-bundle', quoteLineId: 'ql-bundle', modifyPatch: {} },
          {
            action: 'add',
            quoteLineId: 'ql-ont',
            parentQuoteLineId: 'ql-bundle',
            itemInput: { name: 'ONT', specId: 'spec-ont', offeringId: 'off-ont', nrcAmount: 99, mrcAmount: 0 },
          },
        ],
      },
      SCOPE,
    ).catch((err: unknown) => err)
    if (!(result as { changeLog?: unknown }).changeLog) throw new Error(`applyAmendment failed: ${JSON.stringify(result)}`)

    const created = em.create.mock.calls.map(([, data]) => data as Record<string, unknown>)
    const asset = created.find((data) => data.code !== undefined && data.subscriptionItemId !== undefined)
    expect(asset).toMatchObject({ name: 'ONT', specId: 'spec-ont', subscriptionItemId: 'item-bundle', status: 'pending', purchasePrice: '99' })
    // No subscription item was created for the device (only the asset and the change log).
    expect(created.some((data) => data.parentItemId !== undefined && data.name === 'ONT')).toBe(false)
    const summary = (result as { changeLog?: { lineChanges?: unknown[] } }).changeLog?.lineChanges ?? []
    expect(summary).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: 'add_asset', quoteLineId: 'ql-ont', nrcAmount: 99, name: 'ONT' })]),
    )
  })
})

describe('applyAmendment: device returned by its item cancel (#126 review)', () => {
  it('records retire_asset once, even when the device line is processed after its item', async () => {
    const { em, service } = makeService()
    const bundle = fakeItem({ id: 'item-bundle', mrcAmount: '0' })
    const device = { id: 'asset-ont', subscriptionId: 'sub-1', subscriptionItemId: 'item-bundle', name: 'ONT', status: 'active', quantity: 1 }

    em.findOne.mockResolvedValueOnce(null) // no prior change log
    em.findOne.mockResolvedValueOnce(fakeSub())
    em.find.mockResolvedValueOnce([bundle]) // snapshot before: items
    em.find.mockResolvedValueOnce([device]) // snapshot before: assets
    em.findOne.mockResolvedValueOnce(bundle) // the cancelled item
    em.find.mockResolvedValueOnce([device]) // devices of the cancelled item (cascade)
    em.findOne.mockResolvedValueOnce(device) // the device line's own asset

    const result = await service.applyAmendment(
      {
        subscriptionId: 'sub-1',
        sourceQuoteId: 'q',
        sourceOrderId: 'o',
        performedByUserId: null,
        lineChanges: [
          { action: 'cancel', sourceSubscriptionItemId: bundle.id, quoteLineId: 'ql-bundle' },
          { action: 'cancel', sourceAssetId: device.id, quoteLineId: 'ql-ont' },
        ],
      },
      SCOPE,
    )

    expect(device.status).toBe('returned')
    const retired = (result.changeLog.lineChanges as Array<Record<string, unknown>>).filter((c) => c.action === 'retire_asset')
    expect(retired).toEqual([{ action: 'retire_asset', assetId: 'asset-ont', quoteLineId: null, status: 'returned', name: 'ONT' }])
  })
})

describe('applyAmendment: plan change keeps the loaned device and renames the subscription (Walix items 4, 5)', () => {
  /**
   * SUB-1 "Walix Plus 600 Mbps, ONT de fibra" with the plan item (bundle) and
   * its installed ONT. The amend removes the old plan (and the mirrored ONT
   * line) and adds the new plan with its default ONT line.
   */
  function arrangePlanChange(opts: { ontStatus?: string; newOntOfferingId?: string; keepBundle?: boolean } = {}) {
    const { em, service } = makeService()
    const sub = fakeSub({ name: 'Walix Plus 600 Mbps, ONT de fibra', mrcAmount: '60' })
    const oldPlan = fakeItem({ id: 'item-600', name: 'Walix Plus 600 Mbps', mrcAmount: '60', offeringId: 'off-600' })
    const ont = {
      id: 'asset-ont', subscriptionId: 'sub-1', subscriptionItemId: 'item-600', name: 'ONT de fibra', code: 'AST-1',
      offeringId: 'off-ont', productId: 'prod-ont', specId: 'spec-ont', status: opts.ontStatus ?? 'active', quantity: 1,
      configuration: { serial: 'ZTEG12345678', brand: 'zte', model: 'zte_f670l' },
    }
    const items = new Map<string, Record<string, unknown>>([[oldPlan.id, oldPlan]])
    em.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      const name = (entity as { name?: string }).name
      if (name === 'CpqInventorySubscription') return sub
      if (name === 'CpqInventorySubscriptionItem') return items.get(String(where.id)) ?? null
      if (name === 'CpqInventoryAsset') return where.id === ont.id ? ont : null
      return null
    })
    em.find.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      const name = (entity as { name?: string }).name
      if (name === 'CpqProductSpecification') return [{ id: 'spec-900', isAssetizable: false }, { id: 'spec-ont', isAssetizable: true }]
      if (name === 'CpqInventoryAsset') {
        const byItem = where.subscriptionItemId as { $in?: string[] } | string | undefined
        const itemIds = typeof byItem === 'string' ? [byItem] : byItem?.$in
        if (itemIds && !itemIds.includes(ont.subscriptionItemId as string)) return []
        return [ont]
      }
      if (name === 'CpqInventorySubscriptionItem') return Array.from(items.values())
      return []
    })
    const lineChanges: ArcLineChange[] = opts.keepBundle
      ? [
          { action: 'modify', sourceSubscriptionItemId: 'item-600', quoteLineId: 'ql-600', modifyPatch: {} },
          { action: 'cancel', sourceAssetId: ont.id, quoteLineId: 'ql-ont-old' },
          {
            action: 'add', quoteLineId: 'ql-ont-new', parentQuoteLineId: 'ql-600',
            itemInput: { name: 'ONT de fibra', specId: 'spec-ont', offeringId: 'off-ont', nrcAmount: 0, mrcAmount: 0 },
          },
        ]
      : [
          { action: 'cancel', sourceSubscriptionItemId: 'item-600', quoteLineId: 'ql-600' },
          { action: 'cancel', sourceAssetId: ont.id, quoteLineId: 'ql-ont-old' },
          {
            action: 'add', quoteLineId: 'ql-900',
            itemInput: { name: 'Walix Plus 900 Mbps', specId: 'spec-900', offeringId: 'off-900', mrcAmount: 90, nrcAmount: 0 },
          },
          {
            action: 'add', quoteLineId: 'ql-ont-new', parentQuoteLineId: 'ql-900',
            itemInput: { name: 'ONT de fibra', specId: 'spec-ont', offeringId: opts.newOntOfferingId ?? 'off-ont', nrcAmount: 0, mrcAmount: 0 },
          },
        ]
    const run = () =>
      service.applyAmendment(
        { subscriptionId: 'sub-1', sourceQuoteId: 'q', sourceOrderId: 'o', performedByUserId: null, lineChanges },
        SCOPE,
      )
    return { em, sub, oldPlan, ont, run }
  }

  const createdAssets = (em: ReturnType<typeof makeService>['em']) =>
    em.create.mock.calls.map(([, data]) => data as Record<string, unknown>).filter((data) => data.code !== undefined && data.assetType !== undefined)

  it('moves the installed device under the new plan item, with its details, instead of returning it', async () => {
    const { em, sub, oldPlan, ont, run } = arrangePlanChange()
    const result = await run()

    expect(oldPlan.status).toBe('terminated')
    expect(ont.status).toBe('active')
    expect(ont.configuration).toEqual({ serial: 'ZTEG12345678', brand: 'zte', model: 'zte_f670l' })
    const newPlan = em.create.mock.calls.map(([, data]) => data as Record<string, unknown>).find((data) => data.name === 'Walix Plus 900 Mbps')
    expect(newPlan).toBeDefined()
    expect(ont.subscriptionItemId).toBe(newPlan!.id)
    expect(createdAssets(em)).toEqual([])

    const summary = result.changeLog.lineChanges as Array<Record<string, unknown>>
    expect(summary.filter((c) => c.action === 'retire_asset' || c.action === 'add_asset')).toEqual([])
    expect(summary).toContainEqual({
      action: 'move_asset', assetId: 'asset-ont', quoteLineId: 'ql-ont-new', fromItemId: 'item-600', toItemId: newPlan!.id, name: 'ONT de fibra', status: 'active',
    })
    // Item 5: the subscription is named after the new plan.
    expect(sub.name).toBe('Walix Plus 900 Mbps, ONT de fibra')
  })

  it('still returns the device and adds a pending one when the new plan brings another device', async () => {
    const { em, ont, run } = arrangePlanChange({ newOntOfferingId: 'off-ont-wifi6' })
    const result = await run()
    expect(ont.status).toBe('returned')
    expect(createdAssets(em)).toEqual([expect.objectContaining({ offeringId: 'off-ont-wifi6', status: 'pending' })])
    expect((result.changeLog.lineChanges as Array<Record<string, unknown>>).some((c) => c.action === 'move_asset')).toBe(false)
  })

  it('does not carry over a device that was never delivered', async () => {
    const { em, ont, run } = arrangePlanChange({ ontStatus: 'pending' })
    await run()
    expect(ont.status).toBe('cancelled')
    expect(createdAssets(em)).toEqual([expect.objectContaining({ offeringId: 'off-ont', status: 'pending' })])
  })

  it('keeps a device swap under a kept plan a swap (return + new pending device)', async () => {
    const { em, sub, ont, run } = arrangePlanChange({ keepBundle: true })
    await run()
    expect(ont.status).toBe('returned')
    expect(createdAssets(em)).toEqual([expect.objectContaining({ offeringId: 'off-ont', status: 'pending', subscriptionItemId: 'item-600' })])
    expect(sub.name).toBe('Walix Plus 600 Mbps, ONT de fibra')
  })
})
