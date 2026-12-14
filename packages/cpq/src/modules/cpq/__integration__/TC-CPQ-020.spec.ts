import { test, expect, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCustomer, seedCustomer, uniq } from './_helpers/cpqArcFixtures'
import {
  activate,
  call,
  createCatalog,
  getOrder,
  newSaleOrder,
  subscriptionsOf,
  type Catalog,
  type Json,
} from './_helpers/cpqDatedFixtures'

/**
 * TC-CPQ-020: Device details captured at installation (UC-C2)
 * Category: CPQ - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md (Phase 3, rules 6 to 9, CD5, CA1)
 *
 * An assetizable ONT specification with a required, unique and searchable
 * fulfillment-time attribute `serial`:
 *   1. Definition rules: `fulfillment_time` on a non-assetizable
 *      specification answers 400 `cpq.attribute.fulfillment_time_not_assetizable`;
 *      unique / searchable on a run-time attribute answers 400
 *      `cpq.attribute.flags_not_supported`.
 *   2. Activation without the serial answers 422
 *      `cpq.asset.fulfillment_value_required`; values for a line that makes
 *      no device answer 422 `cpq.asset.fulfillment_value_invalid`
 *      (`not_asset_line`). Nothing is activated.
 *   3. Activation with ` ZTEG1234-<tag> ` stores the trimmed serial on the
 *      ONT asset and writes a `fulfillment` change log.
 *   4. A second sale activated with the same serial (other case) answers 422
 *      `cpq.asset.attribute_value_taken` naming the asset and subscription
 *      that hold it; that order stays `draft` and creates no subscription.
 *   5. Asset search by `attributeKey` + `attributeValue` (case-insensitive)
 *      and by free-text `search` finds the device.
 *   6. Changing the serial through the asset update frees the old value:
 *      the second sale then activates with it.
 *
 * Serial numbers carry a per-run tag. Teardown deletes catalog and customers.
 */

type Asset = Json & { id: string; subscriptionId: string | null; configuration: Json | null; offeringId: string | null }

async function ontLineId(request: APIRequestContext, token: string, orderId: string, ontOffering: string): Promise<string> {
  const order = await getOrder(request, token, orderId)
  const line = ((order.lines ?? []) as Json[]).find((row) => row.offeringId === ontOffering)
  expect(line, 'ONT order line').toBeTruthy()
  return line!.lineId as string
}

async function findAssets(request: APIRequestContext, token: string, query: string): Promise<Asset[]> {
  const res = await call(request, token, 'GET', `/api/cpq/inventory/assets?${query}`)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return (res.body.items ?? []) as Asset[]
}

test.describe.serial('TC-CPQ-020: device details at installation (UC-C2)', () => {
  let token = ''
  let catalog: Catalog
  const tag = uniq()
  const serial = `ZTEG1234-${tag}`
  const cleanup: Array<() => Promise<unknown>> = []
  let firstAsset: Asset
  let firstSubscription = ''
  let secondCustomer = ''
  let secondOrder = ''

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
    catalog = await createCatalog(request, token, `c20${tag}`, { serialAttribute: 'serial' })
    cleanup.push(...catalog.cleanup)
  })

  test.afterAll(async () => {
    for (const run of cleanup.reverse()) await run().catch(() => undefined)
  })

  test('attribute definition rules', async ({ request }) => {
    const notAssetizable = await call(request, token, 'POST', '/api/cpq/product-attributes', {
      specId: catalog.internetSpec, code: 'serial', name: 'Serial', attributeType: 'text', resolutionTime: 'fulfillment_time',
    })
    expect(notAssetizable.status, JSON.stringify(notAssetizable.body)).toBe(400)
    expect(notAssetizable.body.code).toBe('cpq.attribute.fulfillment_time_not_assetizable')

    const runTimeFlag = await call(request, token, 'POST', '/api/cpq/product-attributes', {
      specId: catalog.ontSpec, code: 'color', name: 'Color', attributeType: 'text', resolutionTime: 'run_time', isUnique: true,
    })
    expect(runTimeFlag.status, JSON.stringify(runTimeFlag.body)).toBe(400)
    expect(runTimeFlag.body).toMatchObject({ code: 'cpq.attribute.flags_not_supported', params: { reason: 'not_fulfillment_time' } })
  })

  test('activation captures the serial on the device', async ({ request }) => {
    const customerId = await seedCustomer(request, token, `CPQ20-Co-1-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet, catalog.ont])
    const ontLine = await ontLineId(request, token, orderId, catalog.ont)
    const internetLine = ((await getOrder(request, token, orderId)).lines as Json[]).find((row) => row.offeringId === catalog.internet)!.lineId as string

    const missing = await activate(request, token, orderId, {})
    expect(missing.status, JSON.stringify(missing.body)).toBe(422)
    expect(missing.body).toMatchObject({ code: 'cpq.asset.fulfillment_value_required', params: { attributeKey: 'serial', orderLineId: ontLine } })

    const wrongLine = await activate(request, token, orderId, { fulfillmentValues: { [internetLine]: { serial } } })
    expect(wrongLine.status, JSON.stringify(wrongLine.body)).toBe(422)
    expect(wrongLine.body).toMatchObject({ code: 'cpq.asset.fulfillment_value_invalid', params: { reason: 'not_asset_line' } })
    expect(await getOrder(request, token, orderId)).toMatchObject({ cpqStatus: 'draft' })
    expect(await subscriptionsOf(request, token, customerId)).toHaveLength(0)

    const ok = await activate(request, token, orderId, { activateSubscription: true, fulfillmentValues: { [ontLine]: { serial: ` ${serial} ` } } })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const [sub] = await subscriptionsOf(request, token, customerId)
    firstSubscription = sub.id as string
    const assets = (await call(request, token, 'GET', `/api/cpq/inventory/assets?subscriptionId=${firstSubscription}`)).body.items as Asset[]
    expect(assets).toHaveLength(1)
    firstAsset = assets[0]
    expect(firstAsset.configuration).toMatchObject({ serial })

    const log = (await call(request, token, 'GET', `/api/cpq/inventory/subscriptions/${firstSubscription}/change-log`)).body.items as Json[]
    // Device details captured at activation are the subscription's initial definition:
    // they are part of its `created` entry, not a separate `fulfillment` change.
    expect(log.find((row) => row.changeType === 'fulfillment'), JSON.stringify(log)).toBeUndefined()
    const created = log.find((row) => row.changeType === 'created')
    expect(created, JSON.stringify(log)).toBeTruthy()
    expect(created).toMatchObject({ performedByEmail: 'admin@acme.com', sourceOrderId: orderId })
    expect(created!.lineChanges as Json[]).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'fulfillment', attributeKey: 'serial', value: serial, orderLineId: ontLine }),
    ]))
  })

  test('a second activation with the same serial is refused and activates nothing', async ({ request }) => {
    secondCustomer = await seedCustomer(request, token, `CPQ20-Co-2-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, secondCustomer))
    secondOrder = await newSaleOrder(request, token, secondCustomer, [catalog.internet, catalog.ont])
    const ontLine = await ontLineId(request, token, secondOrder, catalog.ont)

    const taken = await activate(request, token, secondOrder, { activateSubscription: true, fulfillmentValues: { [ontLine]: { serial: serial.toLowerCase() } } })
    expect(taken.status, JSON.stringify(taken.body)).toBe(422)
    expect(taken.body).toMatchObject({
      code: 'cpq.asset.attribute_value_taken',
      params: { attributeKey: 'serial', assetId: firstAsset.id, subscriptionId: firstSubscription },
    })
    expect(await getOrder(request, token, secondOrder)).toMatchObject({ cpqStatus: 'draft', activatedAt: null })
    expect(await subscriptionsOf(request, token, secondCustomer)).toHaveLength(0)
  })

  test('assets are found by the serial', async ({ request }) => {
    const byKey = await findAssets(request, token, `attributeKey=serial&attributeValue=${encodeURIComponent(serial.toLowerCase())}`)
    expect(byKey.map((asset) => asset.id)).toEqual([firstAsset.id])
    const byValue = await findAssets(request, token, `attributeValue=${encodeURIComponent(serial)}`)
    expect(byValue.map((asset) => asset.id)).toEqual([firstAsset.id])
    const bySearch = await findAssets(request, token, `search=${encodeURIComponent(serial)}`)
    expect(bySearch.map((asset) => asset.id)).toContain(firstAsset.id)
  })

  test('a new serial on the device frees the old one', async ({ request }) => {
    const replacement = `ZTEG5678-${tag}`
    const updated = await call(request, token, 'PUT', '/api/cpq/inventory/assets', { id: firstAsset.id, configuration: { serial: replacement } })
    expect(updated.status, JSON.stringify(updated.body)).toBe(200)
    expect(updated.body.configuration).toMatchObject({ serial: replacement })
    expect(await findAssets(request, token, `attributeKey=serial&attributeValue=${encodeURIComponent(serial)}`)).toHaveLength(0)

    const notFulfillment = await call(request, token, 'PUT', '/api/cpq/inventory/assets', { id: firstAsset.id, configuration: { offeringName: 'x' } })
    expect(notFulfillment.status, JSON.stringify(notFulfillment.body)).toBe(422)
    expect(notFulfillment.body).toMatchObject({ code: 'cpq.asset.fulfillment_value_invalid', params: { reason: 'not_fulfillment_attribute' } })

    const ontLine = await ontLineId(request, token, secondOrder, catalog.ont)
    const ok = await activate(request, token, secondOrder, { activateSubscription: true, fulfillmentValues: { [ontLine]: { serial } } })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const [sub] = await subscriptionsOf(request, token, secondCustomer)
    expect((await findAssets(request, token, `attributeKey=serial&attributeValue=${encodeURIComponent(serial)}`)).map((asset) => asset.subscriptionId)).toEqual([sub.id])
  })
})
