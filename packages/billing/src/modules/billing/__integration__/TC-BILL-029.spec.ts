import { test, expect, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { call, createAccount, createItem, deleteAccount, postRun, serviceItem, uniq, type Json } from './prepaidFixtures'
import { openPage } from './uiHelpers'

/**
 * TC-BILL-029: Usage and bill run outcomes search every column they show
 * Category: BILL - API and UI
 * Priority: High
 * Spec: .ai/specs/2026-12-28-walix-iteration-5-feedback.md (B4)
 *
 * Two postpaid accounts, one test run over both. A test run posts nothing and
 * needs no organization settings, so the spec runs next to the others.
 */

type Row = Json & { id: string; bill_account_id: string }

test.describe.serial('TC-BILL-029: usage and outcome search', () => {
  let token = ''
  let runId = ''
  const tag = uniq()
  const accounts: Record<'perez' | 'other' | 'prepaid', string> = { perez: '', other: '', prepaid: '' }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request, 'admin')
    const account = (name: string) =>
      createAccount(request, token, { name, nextBillDate: '2027-01-05', billCycleDay: '5', billingMode: 'postpaid' })
    accounts.perez = await account(`Carlos Pérez ${tag}`)
    accounts.other = await account(`Other ${tag}`)
    for (const id of [accounts.perez, accounts.other]) await createItem(request, token, serviceItem(id, 100))
    for (const [uomCode, quantity, lineDescription] of [['gb', 12.5, 'Transfer Łódź'], ['min', 40, 'Voice']] as const) {
      const res = await call(request, token, 'POST', '/api/billing/usage', {
        billAccountId: accounts.perez,
        uomCode,
        quantity,
        periodStart: '2026-12-05',
        periodEnd: '2026-12-31',
        lineDescription,
        sourceRef: `tc29-${uomCode}-${tag}`,
      })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
    }
    const run = await postRun(request, token, { mode: 'test', asOfDate: '2027-01-05', scopedAccountIds: [accounts.perez, accounts.other] })
    expect(run.status, JSON.stringify(run.body)).toBe(201)
    runId = run.body.billRunId as string
  })

  test.afterAll(async ({ request }) => {
    for (const id of Object.values(accounts)) if (id) await deleteAccount(request, token, id).catch(() => undefined)
  })

  async function list(request: APIRequestContext, path: string, search: string): Promise<Row[]> {
    const res = await call(request, token, 'GET', `/api/billing/${path}&search=${encodeURIComponent(search)}`)
    expect(res.status, `${path} "${search}": ${JSON.stringify(res.body)}`).toBe(200)
    return (res.body.items ?? []) as Row[]
  }

  test('usage of an account', async ({ request }) => {
    const units = async (term: string) =>
      (await list(request, `usage?billAccountId=${accounts.perez}`, term)).map((row) => row.uom_code).sort()
    expect(await units('lodz transfer')).toEqual(['gb'])
    expect(await units('min')).toEqual(['min'])
    expect(await units('12.5')).toEqual(['gb'])
    expect(await units('unrated')).toEqual(['gb', 'min'])
    expect(await units('Dec 16, 2026')).toEqual(['gb', 'min'])
    expect(await units('Feb 16, 2026')).toEqual([])
    expect(await units('zzz')).toEqual([])
  })

  test('items of an account, by the rate and the billing state too', async ({ request }) => {
    const item = await createItem(request, token, {
      billAccountId: accounts.perez, type: 'one_time', billStartDate: '2020-01-05', description: 'Setup', rateJson: { amount: 321.37 }, taxRate: 0,
    })
    const later = await createItem(request, token, {
      billAccountId: accounts.perez, type: 'recurring', billStartDate: '2090-01-05', description: 'Later', rateJson: { unit_price: 654.5 }, taxRate: 0,
    })
    const found = async (term: string) => (await list(request, `items?billAccountId=${accounts.perez}&pageSize=100`, term)).map((row) => row.id)
    // Lists in a currency without cents show 321.37 as 321.
    expect(await found('321')).toEqual([item])
    expect(await found('321.37')).toEqual([item])
    expect(await found('322')).toEqual([])
    expect(await found('321.30')).toEqual([])
    expect(await found('654.50')).toEqual([later])
    expect(await found('starts')).toEqual([later])
    expect(await found('not billed yet')).toContain(item)
    expect(await found('not billed yet')).not.toContain(later)
    expect(await found('one-time charge')).toEqual([item])
    const yearly = await createItem(request, token, {
      billAccountId: accounts.perez, type: 'recurring', billStartDate: '2090-01-05', billEndDate: '2095-01-04', description: 'Yearly',
      rateJson: { unit_price: 12 }, taxRate: 0, billingPeriodUnit: 'annually', billingPeriodInterval: 2,
    })
    expect(await found('every 2 years')).toEqual([yearly])
    expect(await found('every year')).toEqual([])
    expect(await found('open-ended')).toContain(later)
    expect(await found('open-ended')).not.toContain(yearly)
    // Only the next status is on the tag: "Paused from Mar 1, 2090".
    for (const [status, fromDate, toDate] of [['paused', '2090-03-01', '2090-03-31'], ['suspended', '2090-06-01', '2090-06-30']]) {
      const res = await call(request, token, 'POST', '/api/billing/items/status-periods', { billingItemId: later, status, fromDate, toDate })
      expect(res.status, JSON.stringify(res.body)).toBe(201)
    }
    expect(await found('paused')).toEqual([later])
    expect(await found('Mar 1, 2090')).toEqual([later])
    expect(await found('suspended')).toEqual([])
    // The tab does not show the name of the account.
    expect(await found('Carlos')).toEqual([])
  })

  test('outcomes of a run', async ({ request }) => {
    const rows = await list(request, `run-outcomes?billRunId=${runId}`, '')
    expect(rows).toHaveLength(2)
    const found = async (term: string) => (await list(request, `run-outcomes?billRunId=${runId}`, term)).map((row) => row.bill_account_id)
    expect(await found(`perez ${tag}`)).toEqual([accounts.perez])
    expect(await found('zzz')).toEqual([])
    const number = rows.find((row) => row.bill_account_id === accounts.other)!.invoice_number as string
    expect(number).toBeTruthy()
    expect(await found(number)).toEqual([accounts.other])
    expect(await found('success')).toHaveLength(2)
    // The usage has a unit no item bills: "Usage with no matching item: gb, min".
    const warned = rows.filter((row) => (row.warnings as Json | null)?.unmatched_usage_uoms).map((row) => row.bill_account_id)
    expect(warned).toEqual([accounts.perez])
    expect(await found('no matching item')).toEqual(warned)
    expect(await found('gb')).toContain(accounts.perez)
  })

  test('outcomes of an account', async ({ request }) => {
    const count = async (term: string) => (await list(request, `run-outcomes?billAccountId=${accounts.perez}`, term)).length
    for (const term of ['test', '2027-01-05', new Date().toISOString().slice(0, 10)]) expect(await count(term), term).toBe(1)
    for (const term of ['dry-run', '2020-01-05']) expect(await count(term), term).toBe(0)
    // Without a run or an account the search would read the whole organization.
    expect((await call(request, token, 'GET', '/api/billing/run-outcomes?search=test')).status).toBe(400)
    expect((await call(request, token, 'GET', '/api/billing/run-outcomes?pageSize=1')).status).toBe(200)
  })

  test('the tables have a search box', async ({ page }) => {
    test.setTimeout(60_000)
    await login(page, 'admin')
    await openPage(page, `/backend/billing/runs/${runId}`, (p) => p.getByRole('link', { name: `Other ${tag}` }).first())
    // The sidebar has a search box of its own.
    const main = page.getByRole('main')
    const outcomes = main.getByRole('table').first()
    await main.getByPlaceholder('Search').fill(`perez ${tag}`)
    await expect(outcomes.getByRole('link', { name: `Other ${tag}` })).toHaveCount(0)
    await expect(outcomes.getByRole('link', { name: `Carlos Pérez ${tag}` })).toBeVisible()

    await openPage(page, `/backend/billing/accounts/${accounts.perez}`, (p) => p.getByRole('tab', { name: 'Usage' }))
    await page.getByRole('tab', { name: 'Usage' }).click()
    await expect(main.getByRole('cell', { name: 'Voice', exact: true })).toBeVisible()
    await main.getByPlaceholder('Search').fill('lodz')
    await expect(main.getByRole('cell', { name: 'Voice', exact: true })).toHaveCount(0)
    await expect(main.getByRole('cell', { name: 'Transfer Łódź' })).toBeVisible()
  })

  test('every table of a prepaid account sends its search', async ({ page, request }) => {
    test.setTimeout(90_000)
    accounts.prepaid = await createAccount(request, token, { name: `Prepaid ${tag}`, nextBillDate: '2027-01-05', billCycleDay: '5' })
    await login(page, 'admin')
    await openPage(page, `/backend/billing/accounts/${accounts.prepaid}`, (p) => p.getByRole('tab', { name: 'Items' }))
    for (const [tab, route] of [
      ['Items', 'items'],
      ['Statements', 'statements'],
      ['Bill runs', 'run-outcomes'],
      ['Balance & top-ups', 'transactions'],
    ]) {
      await page.getByRole('tab', { name: tab, exact: true }).click()
      // A visited tab stays in the page, hidden: only the shown panel has the tabpanel role.
      const box = page.getByRole('tabpanel').getByPlaceholder('Search')
      await expect(box).toHaveValue('')
      const sent = page.waitForRequest((req) => req.url().includes(`/api/billing/${route}?`) && req.url().includes('search=zz29'))
      await box.fill('zz29')
      await sent
    }
  })
})
