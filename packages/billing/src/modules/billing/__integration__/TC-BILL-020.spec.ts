import { test, expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { call, putSettings, rememberSettings, restoreSettings, uniq, type Json } from './prepaidFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './orgSettingsLock'
import { openPage } from './uiHelpers'

/**
 * TC-BILL-020: Billing settings page, funding and VAT category fields (UI)
 * Category: BILL - UI
 * Priority: High
 * Spec: .ai/specs/2026-12-10-billing-prepaid-funding-lifecycle.md (UC-B1, UC-B2, UC-B3, UC-B11)
 *
 * Driven in the browser on `/backend/config/billing`:
 *   1. The "Allow processing dates after today" switch and a new VAT
 *      category (code + English and Polish labels) are saved and are still
 *      there after a reload.
 *   2. "Invoice settled from the wallet" is disabled, with its hint, while VAT
 *      is charged at top-up, and enabled at billing; the choice persists.
 *   3. The grace day fields and the unfunded days policy show only while
 *      "Reserve funds for the open period" is on. Renewal grace 28 is refused
 *      with the localized "Enter whole days from 0 to 27" and nothing is
 *      saved; 3 / 2 days and "Waive the days after the grace" are saved and reload. Turning the
 *      reservation off hides the fields again.
 *
 * Setup and restore go through the API. The spec holds the organization
 * settings lock (`orgSettingsLock.ts`) from before it remembers the settings
 * until after it restores them (funding fields and the VAT category list).
 */

const PAGE = '/backend/config/billing'

const ready = (page: Page) => page.getByRole('heading', { name: 'VAT categories' })

test.describe.serial('TC-BILL-020: billing settings page (UI)', () => {
  let token = ''
  let saved: Json | null = null
  let savedCategories: Json[] | null = null
  const tag = uniq()
  const code = `ui_${tag}`

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberSettings(request, token)
    const settings = await call(request, token, 'GET', '/api/billing/settings')
    savedCategories = ((settings.body.settings as Json).taxCategories ?? []) as Json[]
    await putSettings(request, token, {
      prepaidFundingMode: 'off',
      prepaidCloseDocument: 'statement',
      prepaidTaxPoint: 'topup',
      allowFutureProcessingDates: false,
      unfundedDaysPolicy: 'charge',
      defaultRenewalGraceDays: 0,
      defaultInstallationGraceDays: 0,
    })
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreSettings(request, token, saved)
      if (savedCategories) await call(request, token, 'PUT', '/api/billing/settings', { taxCategories: savedCategories })
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('future processing dates and a new VAT category persist after a reload', async ({ page, request }) => {
    await login(page, 'admin')
    await openPage(page, PAGE, ready)

    const futureDates = page.getByRole('switch', { name: 'Allow processing dates after today' })
    await expect(futureDates).not.toBeChecked()
    await futureDates.click()
    await expect(futureDates).toBeChecked()

    const section = page.locator('section', { has: ready(page) })
    await section.getByRole('button', { name: 'Add VAT category' }).click()
    const row = section.getByRole('listitem').last()
    await row.getByRole('textbox', { name: 'Code' }).fill(code)
    await row.getByRole('textbox', { name: 'Label (English)' }).fill(`Exempt ${tag}`)
    await row.getByRole('textbox', { name: 'Label (Polski)' }).fill(`Zwolniony ${tag}`)
    await expect(row.getByRole('button', { name: `Remove VAT category ${code}` })).toBeVisible()

    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Billing settings saved')).toBeVisible()

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(ready(page)).toBeVisible()
    await expect(page.getByRole('switch', { name: 'Allow processing dates after today' })).toBeChecked()
    const savedRow = page
      .locator('section', { has: ready(page) })
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: `Remove VAT category ${code}` }) })
    await expect(savedRow.getByRole('textbox', { name: 'Code' })).toHaveValue(code)
    await expect(savedRow.getByRole('textbox', { name: 'Label (English)' })).toHaveValue(`Exempt ${tag}`)
    await expect(savedRow.getByRole('textbox', { name: 'Label (Polski)' })).toHaveValue(`Zwolniony ${tag}`)

    const stored = (await call(request, token, 'GET', '/api/billing/settings')).body.settings as Json
    expect((stored.taxCategories as Json[]).find((entry) => entry.code === code)).toEqual({
      code,
      labels: { en: `Exempt ${tag}`, pl: `Zwolniony ${tag}` },
    })
  })

  test('the invoice close document needs VAT at billing', async ({ page }) => {
    await login(page, 'admin')
    await openPage(page, PAGE, ready)

    const invoice = page.getByRole('radio', { name: 'Invoice settled from the wallet' })
    const hint = page.getByText('An invoice at close needs VAT charged at billing.')
    await expect(page.getByRole('radio', { name: 'At top-up' })).toBeChecked()
    await expect(invoice).toBeDisabled()
    await expect(hint).toBeVisible()

    await page.getByRole('radio', { name: 'At billing' }).click()
    await expect(invoice).toBeEnabled()
    await expect(hint).toBeHidden()
    await invoice.click()
    await expect(invoice).toBeChecked()

    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Billing settings saved')).toBeVisible()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(ready(page)).toBeVisible()
    await expect(page.getByRole('radio', { name: 'At billing' })).toBeChecked()
    await expect(page.getByRole('radio', { name: 'Invoice settled from the wallet' })).toBeChecked()
  })

  test('grace days and the unfunded days policy show in reserve mode only', async ({ page, request }) => {
    await login(page, 'admin')
    await openPage(page, PAGE, ready)

    const reserve = page.getByRole('switch', { name: 'Reserve funds for the open period' })
    const renewal = page.getByRole('spinbutton', { name: 'Renewal grace (days)' })
    const installation = page.getByRole('spinbutton', { name: 'Installation grace (days)' })
    const waive = page.getByRole('radio', { name: 'Waive the days after the grace' })
    await expect(reserve).not.toBeChecked()
    await expect(renewal).toBeHidden()
    await expect(installation).toBeHidden()
    await expect(waive).toBeHidden()

    await reserve.click()
    await expect(renewal).toBeVisible()
    await expect(installation).toBeVisible()
    await expect(page.getByRole('radio', { name: 'Charge them' })).toBeChecked()

    // 28 is out of range: the save is refused with the localized message, nothing is stored.
    await renewal.fill('28')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText(/Renewal grace \(days\): Enter whole days from 0 to 27/)).toBeVisible()
    expect((await call(request, token, 'GET', '/api/billing/settings')).body.settings).toMatchObject({
      prepaidFundingMode: 'off',
      defaultRenewalGraceDays: 0,
    })

    await renewal.fill('3')
    await installation.fill('2')
    await waive.click()
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Billing settings saved')).toBeVisible()

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(ready(page)).toBeVisible()
    await expect(reserve).toBeChecked()
    await expect(renewal).toHaveValue('3')
    await expect(installation).toHaveValue('2')
    await expect(waive).toBeChecked()
    expect((await call(request, token, 'GET', '/api/billing/settings')).body.settings).toMatchObject({
      prepaidFundingMode: 'reserve',
      defaultRenewalGraceDays: 3,
      defaultInstallationGraceDays: 2,
      unfundedDaysPolicy: 'waive',
    })

    await reserve.click()
    await expect(renewal).toBeHidden()
    await expect(waive).toBeHidden()
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('Billing settings saved')).toBeVisible()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(ready(page)).toBeVisible()
    await expect(reserve).not.toBeChecked()
    await expect(renewal).toBeHidden()
  })
})
