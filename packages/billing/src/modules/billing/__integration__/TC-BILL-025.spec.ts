import { test, expect, type Page, type Request } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { serializeTreeForPersist } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import type { FilterDef } from '@open-mercato/ui/backend/FilterOverlay'
import { filterValuesToTree } from '../lib/savedViewFilters'
import { call, uniq, type Json } from './prepaidFixtures'
import { openPage } from './uiHelpers'

/**
 * TC-BILL-025: Saved views of the billing accounts list keep their filters (UI)
 * Category: BILL - UI
 * Priority: High
 * Spec: .ai/specs/2026-12-15-walix-iteration-2-feedback.md (UI test follow-up, feedback #4)
 *
 * A saved view (Perspective) "Needs attention + funding in grace or lapsed"
 * is stored the way the list's "Save view" stores it (`POST
 * /api/perspectives/billing-accounts`, filters as the v2 advanced-filter tree
 * of `lib/savedViewFilters.ts`), then:
 *   1. the API returns the filters unchanged when the views are read (a flat
 *      FilterBar record would be dropped here by the framework);
 *   2. on `/backend/billing/accounts`, picking the view sends the list request
 *      with `needsAttention=true&fundingState=grace,lapsed` and shows the
 *      filter chips; after a reload the view is still active with the same
 *      request and chips; "No view" clears them.
 *
 * The filters are asserted on the list request and the chips, not on the
 * rows: which accounts each filter returns is covered by the API specs.
 */

const TABLE_ID = 'billing-accounts'

/** The two accounts list filters the view uses (backend/billing/accounts/page.tsx). */
const VIEW_FILTERS: FilterDef[] = [
  { id: 'needsAttention', label: 'Needs attention', type: 'select', options: [{ value: 'true', label: 'Yes' }] },
  {
    id: 'fundingState',
    label: 'Funding state',
    type: 'select',
    multiple: true,
    options: [
      { value: 'grace', label: 'Grace' },
      { value: 'lapsed', label: 'Lapsed' },
    ],
  },
]

function isAccountsList(request: Request): boolean {
  const url = new URL(request.url())
  return request.method() === 'GET' && url.pathname === '/api/billing/accounts'
}

function hasViewFilters(request: Request): boolean {
  if (!isAccountsList(request)) return false
  const params = new URL(request.url()).searchParams
  return params.get('needsAttention') === 'true' && params.get('fundingState') === 'grace,lapsed'
}

function hasNoViewFilters(request: Request): boolean {
  if (!isAccountsList(request)) return false
  const params = new URL(request.url()).searchParams
  return !params.has('needsAttention') && !params.has('fundingState')
}

/** The view picker: the button right of "Views" (it shows the active view or "All views"). */
async function pickView(page: Page, name: RegExp): Promise<void> {
  const trigger = page.getByTestId('data-table-open-views-sidebar').locator('xpath=following-sibling::*[2]')
  const option = page.getByRole('button', { name })
  await expect(async () => {
    if (!(await option.isVisible())) await trigger.click()
    await option.click({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
}

async function expectViewChips(page: Page): Promise<void> {
  const chips = page.getByTestId('active-filter-chip')
  await expect(chips.filter({ hasText: 'Needs attention: Yes' })).toBeVisible({ timeout: 15_000 })
  await expect(chips.filter({ hasText: 'Funding state: Grace +1' })).toBeVisible()
  await expect(page.getByTestId('advanced-filter-trigger')).toContainText('2')
}

test.describe('TC-BILL-025: saved views of the accounts list keep their filters', () => {
  let token = ''
  const viewIds: string[] = []
  const viewName = `TC-BILL-025 attention ${uniq()}`
  const storedFilters = serializeTreeForPersist(
    filterValuesToTree({ needsAttention: 'true', fundingState: ['grace', 'lapsed'] }, VIEW_FILTERS),
  ) as unknown as Json

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
    const res = await call(request, token, 'POST', `/api/perspectives/${TABLE_ID}`, {
      name: viewName,
      settings: { filters: storedFilters },
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const id = (res.body.perspective as Json | undefined)?.id
    expect(typeof id).toBe('string')
    viewIds.push(id as string)
  })

  test.afterAll(async ({ request }) => {
    for (const id of viewIds) {
      await call(request, token, 'DELETE', `/api/perspectives/${TABLE_ID}/${id}`).catch(() => undefined)
    }
  })

  test('the API keeps the filter tree of a saved view', async ({ request }) => {
    const res = await call(request, token, 'GET', `/api/perspectives/${TABLE_ID}`)
    expect(res.status).toBe(200)
    const views = (res.body.perspectives ?? []) as Json[]
    const view = views.find((entry) => entry.id === viewIds[0])
    expect(view, 'saved view listed').toBeTruthy()
    expect((view?.settings as Json | undefined)?.filters).toEqual(storedFilters)
  })

  test('picking the view, a reload and "No view" apply and clear its filters', async ({ page }) => {
    const name = new RegExp(viewName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    await login(page, 'admin')
    await openPage(page, '/backend/billing/accounts', (p) => p.getByRole('heading', { name: 'Billing Accounts' }))

    // Start from no view: a user's first view can be applied on the first visit.
    await pickView(page, /No view/)
    await expect(page.getByTestId('active-filter-chip')).toHaveCount(0)

    const filtered = page.waitForRequest(hasViewFilters, { timeout: 20_000 })
    await pickView(page, name)
    await filtered
    await expectViewChips(page)

    const filteredAfterReload = page.waitForRequest(hasViewFilters, { timeout: 30_000 })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await filteredAfterReload
    await expectViewChips(page)
    await expect(page.getByTestId('data-table-open-views-sidebar').locator('xpath=following-sibling::*[2]')).toContainText(
      viewName,
    )

    const unfiltered = page.waitForRequest(hasNoViewFilters, { timeout: 20_000 })
    await pickView(page, /No view/)
    await unfiltered
    await expect(page.getByTestId('active-filter-chip')).toHaveCount(0)
  })
})
