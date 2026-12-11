import { test, expect } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCustomer, seedCustomer, uniq } from './_helpers/cpqArcFixtures'
import { call, createCatalog, created, newSaleOrder, type Catalog } from './_helpers/cpqDatedFixtures'

/**
 * TC-CPQ-026: UMES seams of the order header row and the wizard runner
 * Category: CPQ - UI
 * Priority: Medium
 * Spec: .ai/specs/2026-12-11-walix-upstream-seams.md (items 2 and 4)
 *
 * The order header row and every wizard step now render through UMES
 * component handles (`section:cpq.order.detail.header-actions`,
 * `section:cpq.wizard.step.<type>`). This app registers no override on
 * them, so the pages must render exactly as before:
 *
 *   1. A draft order shows its built-in Activate and Cancel buttons in the
 *      header row, next to View Sales Order.
 *   2. A wizard whose first step is a built-in type (`customer_select`)
 *      renders that step.
 *   3. A wizard whose first step type nobody provides shows the
 *      "unknown step type" notice, naming the handle an app module would
 *      contribute it on.
 *
 * The positive paths (an override hides or replaces Activate, an app
 * module contributes a step type) are unit-tested against the real
 * component registry (`DetailHeaderActions.test.tsx`,
 * `workflows/__tests__/stepTypeOverrides.test.tsx`): the demo app has no
 * module that overrides them.
 */

test.describe.serial('TC-CPQ-026: header row and wizard step handles render as before', () => {
  let token = ''
  let catalog: Catalog
  const tag = uniq()
  const cleanup: Array<() => Promise<unknown>> = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
    catalog = await createCatalog(request, token, `c26${tag}`)
    cleanup.push(...catalog.cleanup)
  })

  test.afterAll(async () => {
    for (const run of cleanup.reverse()) await run().catch(() => undefined)
  })

  test('a draft order keeps its built-in header buttons', async ({ page, request }) => {
    const customerId = await seedCustomer(request, token, `CPQ26-Co-${tag}`)
    cleanup.push(() => deleteCustomer(request, token, customerId))
    const orderId = await newSaleOrder(request, token, customerId, [catalog.internet])

    await login(page, 'admin')
    await page.goto(`/backend/cpq/orders/${orderId}`, { waitUntil: 'domcontentloaded' })

    await expect(page.getByRole('button', { name: 'View Sales Order' })).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: 'Activate', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible()
  })

  test('the wizard runner renders a built-in step type', async ({ page, request }) => {
    const code = `TC026-BUILTIN-${tag}`
    const id = await created(request, token, '/api/cpq/wizards', {
      code,
      name: `TC026 built-in ${tag}`,
      steps: [{ stepId: 'customer', type: 'customer_select', title: 'Pick a customer', config: {}, transitions: [] }],
    })
    cleanup.push(() => call(request, token, 'DELETE', '/api/cpq/wizards', { id }))

    await login(page, 'admin')
    await page.goto(`/backend/cpq/wizards/${encodeURIComponent(code)}`, { waitUntil: 'domcontentloaded' })

    await expect(page.getByPlaceholder('Search customers...')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Unknown step type:')).toHaveCount(0)
  })

  test('a step type nobody provides shows the notice naming its handle', async ({ page, request }) => {
    const code = `TC026-UNKNOWN-${tag}`
    const type = `tc026_missing_${tag}`
    const id = await created(request, token, '/api/cpq/wizards', {
      code,
      name: `TC026 unknown ${tag}`,
      steps: [{ stepId: 'missing', type, title: 'Missing step', config: {}, transitions: [] }],
    })
    cleanup.push(() => call(request, token, 'DELETE', '/api/cpq/wizards', { id }))

    await login(page, 'admin')
    await page.goto(`/backend/cpq/wizards/${encodeURIComponent(code)}`, { waitUntil: 'domcontentloaded' })

    await expect(page.getByText('Unknown step type:')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText(`section:cpq.wizard.step.${type}`)).toBeVisible()
  })
})
