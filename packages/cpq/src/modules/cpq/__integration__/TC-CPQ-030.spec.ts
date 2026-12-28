import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { uniq } from './_helpers/cpqArcFixtures'
import { call, createCatalog, created, type Catalog, type Json } from './_helpers/cpqDatedFixtures'

/**
 * TC-CPQ-030: The catalog lists search every column they show
 * Category: CPQ - API
 * Priority: High
 * Spec: .ai/specs/2026-12-28-walix-iteration-5-feedback.md (C2)
 *
 * Runs against Postgres, because the conditions (regular expressions, jsonb
 * keys, jsonb arrays) are only proven there. Each search is narrowed to the
 * rows of this run by comparing ids: other data may match a word as well.
 */

type Row = Json & { id: string }

test.describe.serial('TC-CPQ-030: catalog list search', () => {
  let token = ''
  let catalog: Catalog
  const tag = uniq()
  const ids = { table: '', scoped: '', global: '' }
  const cleanup: Array<() => Promise<unknown>> = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
    catalog = await createCatalog(request, token, `c30${tag}`)
    cleanup.push(...catalog.cleanup)
    const add = async (path: string, data: Json) => {
      const id = await created(request, token, path, data)
      cleanup.push(() => apiRequest(request, 'DELETE', path, { token, data: { id } }))
      return id
    }
    ids.table = await add('/api/cpq/pricing-tables', {
      code: `PT-${tag}`,
      name: `Taryfa Łódź ${tag}`,
      dimensions: [{ key: 'speed', label: 'Speed' }],
      priceColumns: [{ key: 'price', label: 'Price' }],
      currencyCodeList: ['USD', 'COP'],
      isActive: false,
    })
    ids.scoped = await add('/api/cpq/price-rules', {
      code: `PR-A-${tag}`,
      name: `Promoción Pérez ${tag}`,
      productOfferingId: catalog.internet,
      ruleType: 'discount_percent',
      value: 17,
      chargeTypeFilter: 'mrc',
      applicabilityCondition: { attribute: `region_${tag}`, operator: 'eq', value: 'north' },
    })
    ids.global = await add('/api/cpq/price-rules', { code: `PR-B-${tag}`, name: `Flat ${tag}`, ruleType: 'price_override', value: 17, isActive: false })
  })

  test.afterAll(async () => {
    for (const run of cleanup.reverse()) await run().catch(() => undefined)
  })

  /** Which of `candidates` the search finds, over all pages. */
  async function found(request: Parameters<typeof call>[0], route: string, search: string, candidates: string[]): Promise<string[]> {
    const seen: string[] = []
    for (let page = 1; ; page += 1) {
      const res = await call(request, token, 'GET', `/api/cpq/${route}?pageSize=100&page=${page}&search=${encodeURIComponent(search)}`)
      expect(res.status, `${route} "${search}": ${JSON.stringify(res.body)}`).toBe(200)
      seen.push(...((res.body.items ?? []) as Row[]).map((row) => row.id))
      if (page >= Number(res.body.totalPages ?? 1)) break
    }
    return candidates.filter((id) => seen.includes(id))
  }

  test('specifications', async ({ request }) => {
    const all = [catalog.internetSpec, catalog.ontSpec]
    const search = (term: string) => found(request, 'product-specifications', term, all)
    expect(await search(`c30${tag} internet`)).toEqual([catalog.internetSpec])
    expect(await search('asset')).toEqual([catalog.ontSpec])
    expect(await search('active')).toEqual(all)
    expect(await search('deprecated')).toEqual([])
    expect(await search('v1')).toEqual(all)
    expect(await search('v999')).toEqual([])
  })

  test('offerings, by their charges too', async ({ request }) => {
    const all = [catalog.internet, catalog.ont]
    const search = (term: string) => found(request, 'product-offerings', term, all)
    expect(await search(`dfo-off-ont-c30${tag}`)).toEqual([catalog.ont])
    expect(await search('MRC')).toEqual([catalog.internet])
    expect(await search('NRC')).toEqual([catalog.ont])
    expect(await search('monthly internet')).toEqual([catalog.internet])
    expect(await search('component only')).toEqual([])
  })

  test('pricing tables', async ({ request }) => {
    const search = (term: string) => found(request, 'pricing-tables', term, [ids.table])
    for (const term of [`${tag} lodz`, `pt-${tag}`, 'cop', 'USD', 'inactive']) expect(await search(term), term).toEqual([ids.table])
    for (const term of ['EUR', 'active', `${tag} krakow`]) expect(await search(term), term).toEqual([])
  })

  test('price rules', async ({ request }) => {
    const search = (term: string) => found(request, 'price-rules', term, [ids.scoped, ids.global])
    expect(await search(`${tag} perez`)).toEqual([ids.scoped])
    expect(await search('17')).toEqual([ids.scoped, ids.global])
    expect(await search('17%')).toEqual([ids.scoped])
    expect(await search('= 17')).toEqual([ids.global])
    expect(await search('discount %')).toEqual([ids.scoped])
    expect(await search('override')).toEqual([ids.global])
    expect(await search('global')).toEqual([ids.global])
    expect(await search('dfo internet')).toEqual([ids.scoped])
    expect(await search('mrc')).toEqual([ids.scoped])
    expect(await search(`region_${tag}`)).toEqual([ids.scoped])
    expect(await search('inactive')).toEqual([ids.global])
  })

  test('signs of a term are plain text, in every list', async ({ request }) => {
    for (const route of ['product-specifications', 'product-offerings', 'pricing-tables', 'price-rules', 'wizards', 'quotes', 'orders', 'inventory/subscriptions', 'inventory/assets']) {
      for (const term of ['(', '[a', '\\', '***', '%', '_', '{1', 'a|', '\u0000x', '?']) {
        const res = await call(request, token, 'GET', `/api/cpq/${route}?pageSize=1&search=${encodeURIComponent(term)}`)
        expect(res.status, `${route} "${term}"`).toBe(200)
      }
    }
  })
})
