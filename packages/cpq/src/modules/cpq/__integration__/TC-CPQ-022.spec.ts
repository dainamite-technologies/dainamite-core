import { test, expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { hideFloatingOverlays } from './_helpers/cpqArcFixtures'
import { call, rememberCpqSettings, restoreCpqSettings, type Json } from './_helpers/cpqDatedFixtures'
import { acquireOrgSettingsLock, releaseOrgSettingsLock } from './_helpers/orgSettingsLock'

/**
 * TC-CPQ-022: CPQ settings page (UI)
 * Category: CPQ - UI
 * Priority: Medium
 * Spec: .ai/specs/2026-12-10-cpq-dated-fulfillment-operations.md (Phase 1, UC-C10, CD1, CD2, CD4)
 *
 * Driven in the browser on `/backend/config/cpq`:
 *   1. Save stays disabled until something changes.
 *   2. Turning "Allow processing dates after today" on and setting the daily
 *      status schedule time are saved ("CPQ settings saved") and are still
 *      there after a reload; the API reads the same values.
 *   3. Reset puts back the saved values without saving.
 *
 * The spec holds the organization settings lock (`orgSettingsLock.ts`) from
 * before it remembers the settings until after it restores them.
 */

const PAGE = '/backend/config/cpq'

async function openSettings(page: Page): Promise<void> {
  await page.goto(PAGE, { waitUntil: 'domcontentloaded' })
  await hideFloatingOverlays(page)
  await expect(page.getByRole('heading', { name: 'Processing dates' })).toBeVisible({ timeout: 20_000 })
}

test.describe.serial('TC-CPQ-022: CPQ settings page (UI)', () => {
  let token = ''
  let saved: Json | null = null

  test.beforeAll(async ({ request }) => {
    await acquireOrgSettingsLock()
    token = await getAuthToken(request, 'admin')
    saved = await rememberCpqSettings(request, token)
    const res = await call(request, token, 'PUT', '/api/cpq/settings', { allowFutureProcessingDates: false, statusScheduleTime: '00:15' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
  })

  test.afterAll(async ({ request }) => {
    try {
      await restoreCpqSettings(request, token, saved)
    } finally {
      releaseOrgSettingsLock()
    }
  })

  test('future dates and the status schedule time save and reload', async ({ page, request }) => {
    await login(page, 'admin')
    await openSettings(page)

    const futureDates = page.getByRole('switch', { name: 'Allow processing dates after today' })
    const time = page.getByLabel('Daily run time (UTC)')
    const save = page.getByRole('button', { name: 'Save', exact: true })
    await expect(futureDates).not.toBeChecked()
    await expect(time).toHaveValue('00:15')
    await expect(save).toBeDisabled()

    await futureDates.click()
    await time.fill('05:45')
    await expect(save).toBeEnabled()
    await save.click()
    await expect(page.getByText('CPQ settings saved')).toBeVisible()
    await expect(save).toBeDisabled()

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'Processing dates' })).toBeVisible()
    await expect(futureDates).toBeChecked()
    await expect(time).toHaveValue('05:45')
    expect((await call(request, token, 'GET', '/api/cpq/settings')).body.settings).toMatchObject({
      allowFutureProcessingDates: true,
      statusScheduleTime: '05:45',
    })
  })

  test('Reset puts back the saved values', async ({ page, request }) => {
    await login(page, 'admin')
    await openSettings(page)

    const futureDates = page.getByRole('switch', { name: 'Allow processing dates after today' })
    const time = page.getByLabel('Daily run time (UTC)')
    await futureDates.click()
    await time.fill('23:30')
    await expect(futureDates).not.toBeChecked()
    await page.getByRole('button', { name: 'Reset', exact: true }).click()
    await expect(futureDates).toBeChecked()
    await expect(time).toHaveValue('05:45')
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    expect((await call(request, token, 'GET', '/api/cpq/settings')).body.settings).toMatchObject({
      allowFutureProcessingDates: true,
      statusScheduleTime: '05:45',
    })
  })
})
