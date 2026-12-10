import { test, expect } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { call, createAccount, createItem, deleteAccount, postRun, putSettings, uniq, type Json } from './prepaidFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'

/**
 * TC-BILL-015: VAT category next to the VAT rate (UC-B11)
 * Category: BILL - API
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (Phase 2, rules 25 and 26, BD10)
 *
 *   1. Settings keep the organization's codes with localized labels.
 *   2. Items take an optional `taxCategory`: an unknown code answers 422
 *      `billing.item.tax_category_unknown`, a malformed one 400.
 *   3. A TEST Bill Run draft with a 19 % line, an exempt 0 % line and an
 *      excluded 0 % line snapshots code and label on the lines, and the
 *      invoice JSON `vat_summary` lists three rows by (rate, category):
 *      rate descending, the row without a category first, then by code.
 *   4. Removing a code still set on an item answers 409
 *      `billing.settings.error.tax_category_in_use` with `codes`.
 *
 * Self-contained: codes unique per run, own postpaid account. Teardown
 * deletes the items, wipes the TEST run and writes the original list back.
 *
 * Parallel workers: the spec holds the organization settings lock
 * (`orgSettingsLock.ts`) from before it remembers the settings until after
 * it restores them, so other workers neither see nor restore its values.
 */

type Line = { net_amount: string; tax_rate: string; tax_category_code: string | null; tax_category_label: string | null }

test.describe.serial('TC-BILL-015: VAT category (UC-B11)', () => {
  let token = ''
  let savedCategories: Json[] | null = null
  const tag = uniq()
  const exempt = `ex_${tag}`
  const excluded = `nx_${tag}`
  const items: string[] = []
  const accounts: string[] = []
  const testRuns: string[] = []

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    const settings = await call(request, token, 'GET', '/api/billing/settings')
    savedCategories = ((settings.body.settings as Json).taxCategories ?? []) as Json[]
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

  test('settings keep the codes and their labels', async ({ request }) => {
    const body = await putSettings(request, token, {
      taxCategories: [
        ...(savedCategories ?? []),
        { code: exempt, labels: { en: 'Exempt', pl: 'Zwolniony' } },
        { code: excluded, labels: { en: 'Not subject to VAT', de: '' } },
      ],
    })
    const stored = ((body.settings as Json).taxCategories ?? []) as Json[]
    expect(stored.find((entry) => entry.code === exempt)).toEqual({ code: exempt, labels: { en: 'Exempt', pl: 'Zwolniony' } })
    // Empty labels are dropped.
    expect(stored.find((entry) => entry.code === excluded)).toEqual({ code: excluded, labels: { en: 'Not subject to VAT' } })
  })

  test('items, invoice lines and the VAT summary by (rate, category)', async ({ request }) => {
    const accountId = await createAccount(request, token, {
      name: `TC-BILL-015 ${tag}`,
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

    const unknown = await call(request, token, 'POST', '/api/billing/items', item('Unknown', 1, 0, `zz_${tag}`))
    expect(unknown.status, JSON.stringify(unknown.body)).toBe(422)
    expect(unknown.body).toMatchObject({ code: 'billing.item.tax_category_unknown', taxCategory: `zz_${tag}` })
    const malformed = await call(request, token, 'POST', '/api/billing/items', item('Malformed', 1, 0, 'Not A Code'))
    expect(malformed.status, JSON.stringify(malformed.body)).toBe(400)

    items.push(await createItem(request, token, item('Service 19 %', 100, 19)))
    items.push(await createItem(request, token, item('Exempt service', 50, 0, exempt)))
    items.push(await createItem(request, token, item('Excluded fee', 30, 0, excluded)))

    const run = await postRun(request, token, { mode: 'test', asOfDate: '2026-12-01', scopedAccountIds: [accountId] })
    expect(run.status, JSON.stringify(run.body)).toBe(201)
    testRuns.push(run.body.billRunId as string)
    const list = await call(request, token, 'GET', `/api/billing/invoices?billAccountId=${accountId}&testRun=true&pageSize=10`)
    const invoiceIds = ((list.body.items ?? []) as Json[]).map((row) => row.id as string)
    expect(invoiceIds).toHaveLength(1)
    const invoice = await call(request, token, 'GET', `/api/billing/invoices/${invoiceIds[0]}`)
    expect(invoice.status, JSON.stringify(invoice.body)).toBe(200)

    const lines = (invoice.body.lines ?? []) as Line[]
    const byNet = (net: string) => lines.find((line) => line.net_amount === net)
    expect(byNet('100.0000')).toMatchObject({ tax_rate: '19.0000', tax_category_code: null, tax_category_label: null })
    expect(byNet('50.0000')).toMatchObject({ tax_rate: '0.0000', tax_category_code: exempt, tax_category_label: 'Exempt' })
    expect(byNet('30.0000')).toMatchObject({ tax_rate: '0.0000', tax_category_code: excluded, tax_category_label: 'Not subject to VAT' })

    expect(invoice.body.vat_summary).toEqual([
      { rate: '19', net: '100.0000', tax: '19.0000', gross: '119.0000' },
      { rate: '0', net: '50.0000', tax: '0.0000', gross: '50.0000', category: exempt, categoryLabel: 'Exempt' },
      { rate: '0', net: '30.0000', tax: '0.0000', gross: '30.0000', category: excluded, categoryLabel: 'Not subject to VAT' },
    ])
  })

  test('a code still used by an item cannot be removed', async ({ request }) => {
    const res = await call(request, token, 'PUT', '/api/billing/settings', { taxCategories: savedCategories ?? [] })
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body.code).toBe('billing.settings.error.tax_category_in_use')
    expect(res.body.codes).toEqual(expect.arrayContaining([exempt, excluded]))
  })
})
