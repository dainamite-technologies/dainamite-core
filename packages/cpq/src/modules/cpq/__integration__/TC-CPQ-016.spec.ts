import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { uniq } from './_helpers/cpqArcFixtures'

/**
 * TC-CPQ-016: Product relationship rules via REST API (XD-187 V-REL-1..5)
 * Category: CPQ, API
 * Priority: High
 *
 * `POST` / `PUT /api/cpq/product-relationships` refuse invalid relationships
 * with `{ error: '<code>: ...', code }` instead of saving them or answering
 * 500 from the unique index:
 * - a valid relationship is created (201), a duplicate is 409 RELATIONSHIP_EXISTS
 * - V-REL-1 self-reference, V-REL-2 parent_child cycle, V-REL-3 excludes next
 *   to requires or parent_child (in either direction), V-REL-5 max below min: 400
 * - a cardinality-only update is accepted; delete works
 * - a removed relationship can be created again (201): the unique index covers
 *   live rows only (decided 2026-12-01, `Migration20261201100000`); a live
 *   duplicate of it is 409 again
 */

type Json = Record<string, unknown>

const RELATIONSHIPS = '/api/cpq/product-relationships'
const SPECIFICATIONS = '/api/cpq/product-specifications'

async function call(request: APIRequestContext, token: string, method: 'POST' | 'PUT' | 'DELETE', path: string, data: Json) {
  const res = await apiRequest(request, method, path, { token, data })
  return { status: res.status(), body: (await res.json().catch(() => ({}))) as Json }
}

test.describe('TC-CPQ-016: product relationship rules (API)', () => {
  let token: string
  const relationshipIds: string[] = []
  const specIds: string[] = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
  })

  test.afterAll(async ({ request }) => {
    for (const id of relationshipIds) await call(request, token, 'DELETE', RELATIONSHIPS, { id }).catch(() => undefined)
    for (const id of specIds) await call(request, token, 'DELETE', SPECIFICATIONS, { id }).catch(() => undefined)
  })

  async function createSpec(request: APIRequestContext, label: string): Promise<string> {
    const { status, body } = await call(request, token, 'POST', SPECIFICATIONS, {
      code: `TC016-${label}-${uniq()}`,
      name: `TC-016 ${label}`,
      specType: 'simple',
      lifecycleStatus: 'active',
    })
    expect(status, `create spec ${label}: ${JSON.stringify(body)}`).toBe(201)
    specIds.push(body.id as string)
    return body.id as string
  }

  async function createRelationship(request: APIRequestContext, data: Json) {
    const result = await call(request, token, 'POST', RELATIONSHIPS, data)
    if (result.status === 201) relationshipIds.push(result.body.id as string)
    return result
  }

  function expectRule(result: { status: number; body: Json }, status: number, code: string) {
    expect(result.status, JSON.stringify(result.body)).toBe(status)
    expect(result.body.code).toBe(code)
    expect(String(result.body.error)).toMatch(new RegExp(`^${code}: `))
  }

  test('creates, refuses invalid relationships with rule codes, updates and deletes', async ({ request }) => {
    const a = await createSpec(request, 'a')
    const b = await createSpec(request, 'b')
    const c = await createSpec(request, 'c')

    // Create, then the same key again.
    const created = await createRelationship(request, { sourceSpecId: a, targetSpecId: b, relationshipType: 'requires' })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    expect(created.body).toMatchObject({ sourceSpecId: a, targetSpecId: b, relationshipType: 'requires' })
    expectRule(await createRelationship(request, { sourceSpecId: a, targetSpecId: b, relationshipType: 'requires' }), 409, 'RELATIONSHIP_EXISTS')

    // V-REL-1: a specification cannot relate to itself.
    expectRule(await createRelationship(request, { sourceSpecId: a, targetSpecId: a, relationshipType: 'requires' }), 400, 'V-REL-1')

    // V-REL-3: B excludes A conflicts with A requires B (excludes works both ways).
    expectRule(await createRelationship(request, { sourceSpecId: b, targetSpecId: a, relationshipType: 'excludes' }), 400, 'V-REL-3')

    // V-REL-5: cardinalityMax below cardinalityMin.
    expectRule(
      await createRelationship(request, { sourceSpecId: a, targetSpecId: c, relationshipType: 'parent_child', cardinalityMin: 2, cardinalityMax: 1 }),
      400,
      'V-REL-5',
    )

    // V-REL-2: A -> C parent_child, then C -> A closes a cycle.
    const parentChild = await createRelationship(request, { sourceSpecId: a, targetSpecId: c, relationshipType: 'parent_child', cardinalityMin: 0, cardinalityMax: 2 })
    expect(parentChild.status, JSON.stringify(parentChild.body)).toBe(201)
    expectRule(await createRelationship(request, { sourceSpecId: c, targetSpecId: a, relationshipType: 'parent_child' }), 400, 'V-REL-2')

    // V-REL-3: C excludes A conflicts with A parent_child C (either direction).
    expectRule(await createRelationship(request, { sourceSpecId: c, targetSpecId: a, relationshipType: 'excludes' }), 400, 'V-REL-3')

    // A cardinality-only update is accepted; a bad one is refused.
    const updated = await call(request, token, 'PUT', RELATIONSHIPS, { id: parentChild.body.id, cardinalityMax: 3 })
    expect(updated.status, JSON.stringify(updated.body)).toBe(200)
    expect(updated.body.cardinalityMax).toBe(3)
    expectRule(await call(request, token, 'PUT', RELATIONSHIPS, { id: parentChild.body.id, cardinalityMin: 5 }), 400, 'V-REL-5')

    // Delete, then the relationship is gone from the list.
    const deleted = await call(request, token, 'DELETE', RELATIONSHIPS, { id: created.body.id })
    expect(deleted.status).toBe(200)
    const list = await apiRequest(request, 'GET', `${RELATIONSHIPS}?sourceSpecId=${a}&pageSize=100`, { token })
    expect(list.ok()).toBeTruthy()
    const items = ((await list.json()) as { items: Json[] }).items
    expect(items.map((item) => item.id)).not.toContain(created.body.id)

    // Re-creating the removed key works: only live rows are unique.
    const recreated = await createRelationship(request, { sourceSpecId: a, targetSpecId: b, relationshipType: 'requires' })
    expect(recreated.status, JSON.stringify(recreated.body)).toBe(201)
    expect(recreated.body.id).not.toBe(created.body.id)
    expectRule(await createRelationship(request, { sourceSpecId: a, targetSpecId: b, relationshipType: 'requires' }), 409, 'RELATIONSHIP_EXISTS')
  })
})
