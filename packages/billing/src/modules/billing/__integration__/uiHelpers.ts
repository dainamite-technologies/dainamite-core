import { expect, type Locator, type Page } from '@playwright/test'

/**
 * Helpers of the billing UI integration specs (TC-BILL-020 to 023): open a
 * backend page with the floating widgets hidden. Data is set up through the
 * API (`prepaidFixtures.ts`); the specs assert through the rendered pages.
 */

/** Hides the feedback button and the Next.js dev overlay so they never cover a click. */
export async function hideFloatingOverlays(page: Page): Promise<void> {
  await page
    .addStyleTag({
      content: `
        button[aria-label="Open feedback form"],
        nextjs-portal,
        [data-nextjs-toast-wrapper] {
          display: none !important;
        }
      `,
    })
    .catch(() => undefined)
}

/** Goes to a backend page and waits until `ready` is visible. */
export async function openPage(page: Page, path: string, ready: (page: Page) => Locator): Promise<void> {
  await page.goto(path, { waitUntil: 'domcontentloaded' })
  await hideFloatingOverlays(page)
  await expect(ready(page)).toBeVisible({ timeout: 20_000 })
}
