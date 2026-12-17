import { test, expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { call, createAccount, createItem, deleteAccount, postRun, putSettings, uniq, type Json } from './prepaidFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'
import { openPage } from './uiHelpers'

/**
 * TC-BILL-022: VAT category on the item page and the invoice VAT summary (UI)
 * Category: BILL - UI
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (Phase 2, UC-B11, addendum A9)
 *
 * Two VAT categories with English labels, a postpaid account with a 19 %
 * item, an exempt 0 % item and an excluded 0 % item, and a TEST Bill Run
 * draft, all set up through the API:
 *   1. The item page shows the category label ("Exempt <tag>"), not its code.
 *   2. The invoice page's VAT summary has one row per (rate, category): 19 %
 *      without a category, 0 % Exempt and 0 % Not subject to VAT, each with
 *      its net, VAT and gross.
 *
 * Teardown deletes the items, wipes the TEST run, deletes the account and
 * writes the original category list back, while holding the organization
 * settings lock (`orgSettingsLock.ts`).
 */

const money = (amount: number) => new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' }).format(amount)

function vatSummaryRows(page: Page) {
  const heading = page.getByRole('heading', { name: 'VAT summary' })
  return page.locator('div', { has: heading }).last().getByRole('row')
}

test.describe.serial('TC-BILL-022: VAT category on item and invoice pages (UI)', () => {
  let token = ''
  let savedCategories: Json[] | null = null
  const tag = uniq()
  const exempt = `ex_${tag}`
  const excluded = `nx_${tag}`
  const items: string[] = []
  const accounts: string[] = []
  const testRuns: string[] = []
  let exemptItem = ''
  let invoiceId = ''

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    const settings = await call(request, token, 'GET', '/api/billing/settings')
    savedCategories = ((settings.body.settings as Json).taxCategories ?? []) as Json[]
    await putSettings(request, token, {
      taxCategories: [
        ...savedCategories,
        { code: exempt, labels: { en: `Exempt ${tag}`, pl: `Zwolniony ${tag}` } },
        { code: excluded, labels: { en: `Not subject to VAT ${tag}` } },
      ],
    })

    const accountId = await createAccount(request, token, {
      name: `TC-BILL-022 ${tag}`,
      nextBillDate: '2026-12-01',
      billCycleDay: '1',
      billingMode: 'postpaid',
    })
    accounts.push(accountId)
    const item = (description: string, unitPrice: number, taxRate: number, taxCategory?: string): Json => ({
      billAccountId: accountId,
      type: 'recurring',
      billStartDate: '2026-12-01',
      description,
      rateJson: { unit_price: unitPrice },
      taxRate,
      chargeTiming: 'in_advance',
      ...(taxCategory ? { taxCategory } : {}),
    })
    items.push(await createItem(request, token, item('Service 19 %', 100, 19)))
    exemptItem = await createItem(request, token, item('Exempt service', 50, 0, exempt))
    items.push(exemptItem)
    items.push(await createItem(request, token, item('Excluded fee', 30, 0, excluded)))

    const run = await postRun(request, token, { mode: 'test', asOfDate: '2026-12-01', scopedAccountIds: [accountId] })
    expect(run.status, JSON.stringify(run.body)).toBe(201)
    testRuns.push(run.body.billRunId as string)
    const list = await call(request, token, 'GET', `/api/billing/invoices?billAccountId=${accountId}&testRun=true&pageSize=10`)
    const ids = ((list.body.items ?? []) as Json[]).map((row) => row.id as string)
    expect(ids).toHaveLength(1)
    invoiceId = ids[0]
  })

  test.afterAll(async ({ request }) => {
    try {
      for (const id of items) await call(request, token, 'DELETE', '/api/billing/items', { id }).catch(() => undefined)
      for (const billRunId of testRuns) await call(request, token, 'POST', '/api/billing/test-invoices/wipe', { billRunId }).catch(() => undefined)
      for (const id of accounts) await deleteAccount(request, token, id)
      if (savedCategories) await call(request, token, 'PUT', '/api/billing/settings', { taxCategories: savedCategories })
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('the item page shows the VAT category label, not the code', async ({ page }) => {
    await login(page, 'admin')
    await openPage(page, `/backend/billing/items/${exemptItem}`, (p) => p.getByText('VAT category', { exact: true }))
    const field = page.locator('div', { has: page.getByText('VAT category', { exact: true }) }).last()
    await expect(field).toContainText(`Exempt ${tag}`)
    await expect(page.getByText(exempt, { exact: true })).toHaveCount(0)
  })

  test('the invoice VAT summary has one row per rate and category', async ({ page }) => {
    await login(page, 'admin')
    await openPage(page, `/backend/billing/invoices/${invoiceId}`, (p) => p.getByRole('heading', { name: 'VAT summary' }))
    const rows = vatSummaryRows(page)
    // Header + three groups: rate descending, the row without a category first.
    await expect(rows).toHaveCount(4)
    await expect(rows.nth(0)).toContainText('VAT rate')
    await expect(rows.nth(0)).toContainText('VAT category')
    const cells = (index: number) => rows.nth(index).getByRole('cell')
    await expect(cells(1)).toHaveText(['19 %', '-', money(100), money(19), money(119)])
    await expect(cells(2)).toHaveText(['0 %', `Exempt ${tag}`, money(50), money(0), money(50)])
    await expect(cells(3)).toHaveText(['0 %', `Not subject to VAT ${tag}`, money(30), money(0), money(30)])
  })
})
