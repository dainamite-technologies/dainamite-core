import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  deleteCustomer,
  deleteSubscription,
  hideFloatingOverlays,
  seedActiveSubscription,
  seedCustomer,
} from './_helpers/cpqArcFixtures'

/**
 * TC-CPQ-029: Stopped items and the subscription's status
 * Category: CPQ - UI
 * Priority: Medium
 * Spec: .ai/specs/2026-12-15-walix-iteration-3-feedback.md (C1),
 *   .ai/specs/2026-12-30-walix-iteration-6-feedback.md (C1)
 *
 * A subscription with two items, one put in grace:
 *   1. The subscription stays active; its page says "1 of 2 items in grace
 *      period" next to the status, and the customer's Inventory tab says the same.
 *   2. After the item is resumed the label is gone.
 *   3. Both items suspended: the subscription is suspended, on its page and in
 *      the list filtered by that status. Resuming one item runs it again.
 *
 * Self-contained: own company and subscription, deleted after.
 */

type SubscriptionDetail = { status: string; items: Array<{ id: string; name: string; status: string }> }

test.describe('TC-CPQ-029: item stops on the subscription', () => {
  test('one item in grace is named next to the active status', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const label = '1 of 2 items in grace period'
    const customerId = await seedCustomer(request, token)
    let subscriptionId = ''
    try {
      const sub = await seedActiveSubscription(request, token, {
        customerId,
        items: [{ name: 'Server A', mrcAmount: 100 }, { name: 'Server B', mrcAmount: 50 }],
      })
      subscriptionId = sub.id
      const read = async () =>
        (await (
          await apiRequest(request, 'GET', `/api/cpq/inventory/subscriptions?id=${sub.id}`, { token })
        ).json()) as SubscriptionDetail
      const act = async (action: 'grace' | 'suspend' | 'resume', subscriptionItemId: string) => {
        const res = await apiRequest(request, 'POST', '/api/cpq/inventory/subscriptions/actions', {
          token,
          data: { subscriptionId: sub.id, subscriptionItemId, action },
        })
        expect(res.ok(), `${action} returned ${res.status()}: ${await res.text()}`).toBeTruthy()
      }

      const item = (await read()).items.find((row) => row.name === 'Server A')
      expect(item).toBeTruthy()
      await act('grace', item!.id)
      const stopped = await read()
      expect(stopped.status).toBe('active')
      expect(stopped.items.map((row) => `${row.name}:${row.status}`).sort()).toEqual(['Server A:grace', 'Server B:active'])

      await login(page, 'admin')
      await page.goto(`/backend/cpq/inventory/subscriptions/${sub.id}`, { waitUntil: 'domcontentloaded' })
      await hideFloatingOverlays(page)
      await expect(page.getByText(label, { exact: true })).toBeVisible({ timeout: 20_000 })
      await page.screenshot({ path: test.info().outputPath('subscription.png') })

      await page.goto(`/backend/customers/companies-v2/${customerId}`, { waitUntil: 'domcontentloaded' })
      await hideFloatingOverlays(page)
      await page.getByRole('tab', { name: /Inventory/ }).click({ timeout: 20_000 })
      await expect(page.getByText(label, { exact: true })).toBeVisible({ timeout: 20_000 })
      await page.screenshot({ path: test.info().outputPath('inventory-tab.png') })

      await act('resume', item!.id)
      await page.goto(`/backend/cpq/inventory/subscriptions/${sub.id}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText('Server A').first()).toBeVisible({ timeout: 20_000 })
      await expect(page.getByText(label, { exact: true })).toHaveCount(0)

      const listed = async (status: string) =>
        ((await (
          await apiRequest(request, 'GET', `/api/cpq/inventory/subscriptions?customerId=${customerId}&status=${status}`, { token })
        ).json()) as { items: Array<{ id: string }> }).items.map((row) => row.id)
      const items = (await read()).items
      await act('suspend', items[0].id)
      expect((await read()).status).toBe('active')
      await act('suspend', items[1].id)
      expect((await read()).status).toBe('suspended')
      expect(await listed('suspended')).toEqual([sub.id])
      expect(await listed('active')).toEqual([])
      await page.goto(`/backend/cpq/inventory/subscriptions/${sub.id}`, { waitUntil: 'domcontentloaded' })
      await hideFloatingOverlays(page)
      await expect(page.getByText('Server A').first()).toBeVisible({ timeout: 20_000 })
      await expect(page.getByText(/items suspended/)).toHaveCount(0)
      await page.screenshot({ path: test.info().outputPath('suspended.png') })

      await act('resume', items[0].id)
      expect((await read()).status).toBe('active')
      expect(await listed('active')).toEqual([sub.id])
    } finally {
      if (subscriptionId) await deleteSubscription(request, token, subscriptionId)
      await deleteCustomer(request, token, customerId)
    }
  })
})
