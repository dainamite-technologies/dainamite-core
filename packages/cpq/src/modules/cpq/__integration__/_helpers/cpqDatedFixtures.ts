import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'

/**
 * Fixtures of the dated fulfillment integration tests (spec
 * `2026-12-10-cpq-dated-fulfillment-operations.md`, TC-CPQ-018 to 021).
 *
 * Catalog, quotes and orders go through the REST APIs, as in
 * TC-CPQ-ARC-013. Codes and serial numbers carry a per-run tag, so the
 * suite can run again on the same database. `allowFutureProcessingDates`
 * is organization-wide: `rememberCpqSettings` / `restoreCpqSettings` keep
 * the value the test found.
 */

export type Json = Record<string, unknown>

export const LADDER = ['ready', 'in_approval', 'approved', 'with_customer', 'accepted']

export async function call(
  request: APIRequestContext,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  data?: Json,
): Promise<{ status: number; body: Json }> {
  const res = await apiRequest(request, method, path, { token, ...(data ? { data } : {}) })
  return { status: res.status(), body: (await res.json().catch(() => ({}))) as Json }
}

export async function created(request: APIRequestContext, token: string, path: string, data: Json): Promise<string> {
  const res = await call(request, token, 'POST', path, data)
  expect(res.status, `POST ${path}: ${JSON.stringify(res.body)}`).toBe(201)
  return res.body.id as string
}

/** UTC calendar day `days` from today (negative = past). */
export function dayFromToday(days: number): string {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export type Catalog = {
  internet: string
  ont: string
  internetSpec: string
  ontSpec: string
  cleanup: Array<() => Promise<unknown>>
}

/**
 * Internet (MRC 50) and an assetizable ONT (NRC 99). With `serialAttribute`
 * the ONT specification gets a required, unique and searchable
 * fulfillment-time text attribute with that code.
 */
export async function createCatalog(
  request: APIRequestContext,
  token: string,
  tag: string,
  options: { serialAttribute?: string } = {},
): Promise<Catalog> {
  const cleanup: Array<() => Promise<unknown>> = []
  const del = (path: string, id: string) => () => apiRequest(request, 'DELETE', path, { token, data: { id } })
  const spec = (code: string, extra: Json = {}) =>
    created(request, token, '/api/cpq/product-specifications', { code: `DFO-${code}-${tag}`, name: `DFO ${code} ${tag}`, specType: 'simple', lifecycleStatus: 'active', ...extra })
  const internetSpec = await spec('internet')
  const ontSpec = await spec('ont', { isAssetizable: true })
  cleanup.push(del('/api/cpq/product-specifications', internetSpec), del('/api/cpq/product-specifications', ontSpec))
  const offering = (specId: string, code: string) =>
    created(request, token, '/api/cpq/product-offerings', { specId, code: `DFO-OFF-${code}-${tag}`, name: `DFO ${code}`, lifecycleStatus: 'active' })
  const internet = await offering(internetSpec, 'internet')
  const ont = await offering(ontSpec, 'ont')
  cleanup.push(del('/api/cpq/product-offerings', internet), del('/api/cpq/product-offerings', ont))
  await created(request, token, '/api/cpq/product-charges', {
    offeringId: internet, code: `MRC-${tag}`, name: 'Internet monthly', chargeType: 'mrc', chargeModel: 'flat', pricingMethod: 'fixed', fixedPrice: '50', currencyCode: 'USD',
  })
  await created(request, token, '/api/cpq/product-charges', {
    offeringId: ont, code: `NRC-${tag}`, name: 'ONT device', chargeType: 'nrc', chargeModel: 'flat', pricingMethod: 'fixed', fixedPrice: '99', currencyCode: 'USD',
  })
  if (options.serialAttribute) {
    await created(request, token, '/api/cpq/product-attributes', {
      specId: ontSpec,
      code: options.serialAttribute,
      name: 'Serial number',
      attributeType: 'text',
      resolutionTime: 'fulfillment_time',
      isRequired: true,
      isUnique: true,
      isSearchable: true,
    })
  }
  return { internet, ont, internetSpec, ontSpec, cleanup }
}

/** Walks a quote up the approval ladder to `accepted` and converts it; returns the CPQ order id. */
export async function acceptAndConvert(request: APIRequestContext, token: string, quoteId: string): Promise<string> {
  const current = (await call(request, token, 'GET', `/api/cpq/quotes/${quoteId}`)).body.cpqStatus as string
  for (const targetStatus of LADDER.slice(LADDER.indexOf(current) + 1)) {
    const res = await call(request, token, 'POST', `/api/cpq/quotes/${quoteId}/status`, { targetStatus })
    expect(res.status, `transition to ${targetStatus}: ${JSON.stringify(res.body)}`).toBeLessThan(300)
  }
  const order = await call(request, token, 'POST', '/api/cpq/orders', { quoteId })
  expect(order.status, `convert: ${JSON.stringify(order.body)}`).toBeLessThan(300)
  return order.body.id as string
}

/** A new-sale quote for `offerings`, accepted and converted; returns the order id. */
export async function newSaleOrder(request: APIRequestContext, token: string, customerId: string, offerings: string[]): Promise<string> {
  const quoteId = await created(request, token, '/api/cpq/quotes', { customerId, currencyCode: 'USD' })
  for (const offeringId of offerings) {
    const added = await call(request, token, 'POST', `/api/cpq/quotes/${quoteId}/items`, { offeringId, configuration: {} })
    expect(added.status, JSON.stringify(added.body)).toBe(201)
  }
  return acceptAndConvert(request, token, quoteId)
}

export function activate(request: APIRequestContext, token: string, orderId: string, body: Json = {}) {
  return call(request, token, 'POST', `/api/cpq/orders/${orderId}/activate`, body)
}

export async function getOrder(request: APIRequestContext, token: string, orderId: string): Promise<Json> {
  const res = await call(request, token, 'GET', `/api/cpq/orders/${orderId}`)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}

export async function subscriptionsOf(request: APIRequestContext, token: string, customerId: string): Promise<Json[]> {
  const res = await call(request, token, 'GET', `/api/cpq/inventory/subscriptions?customerId=${customerId}`)
  return (res.body.items ?? []) as Json[]
}

export async function rememberCpqSettings(request: APIRequestContext, token: string): Promise<Json> {
  const res = await call(request, token, 'GET', '/api/cpq/settings')
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const settings = res.body.settings as Json
  return {
    allowFutureProcessingDates: settings.allowFutureProcessingDates,
    statusScheduleTime: settings.statusScheduleTime,
    allowActivationBeforeOrderDate: settings.allowActivationBeforeOrderDate,
    subscriptionNaming: settings.subscriptionNaming,
  }
}

/** PUT a partial CPQ settings patch and expect it to be saved. */
export async function setCpqSettings(request: APIRequestContext, token: string, patch: Json): Promise<Json> {
  const res = await call(request, token, 'PUT', '/api/cpq/settings', patch)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}

export async function setFutureDates(request: APIRequestContext, token: string, allowFutureProcessingDates: boolean): Promise<void> {
  const res = await call(request, token, 'PUT', '/api/cpq/settings', { allowFutureProcessingDates })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
}

export async function restoreCpqSettings(request: APIRequestContext, token: string, saved: Json | null): Promise<void> {
  if (!saved) return
  await call(request, token, 'PUT', '/api/cpq/settings', saved).catch(() => undefined)
}
