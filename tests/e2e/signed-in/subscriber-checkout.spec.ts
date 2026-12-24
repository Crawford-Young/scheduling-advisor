import type { Page } from '@playwright/test'
import { test, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { waitForHydration } from '../support/hydration'
import { settle } from '../support/settle'
import { createSession, deleteSession, deleteUser, seedOAuthUser } from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// A plan button pressed by a person who has a subscription: the dialog, its
// size on a phone and a desktop, its focus and the way to billing. Both Stripe
// routes are answered here, so the server asks Stripe nothing. Each test signs
// in as its own fresh user on the Starter plan.
const VIEWPORTS = [
  { name: 'phone', width: 320, height: 640 },
  { name: 'desktop', width: 1280, height: 800 },
] as const
const MIN_TAP_TARGET_PX = 44
// Sub-pixel layout reads 44px as 43.99998.
const EDGE_TOLERANCE_PX = 1
const PHONE_GUTTER_PX = 16
const COLD_ROUTE_TIMEOUT_MS = 90_000
const BILLING_PATH = '/tokens?billing=1'
// Three plans and three token packs.
const OFFER_COUNT = 6

test.use({ timezoneId: E2E_TIMEZONE })

let userId: string | null = null
let sessionToken: string | null = null

test.beforeEach(async ({ context, baseURL }) => {
  test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  userId = (await seedOAuthUser('starter')).id
  sessionToken = await createSession(userId)
  await context.addCookies([
    { name: SESSION_COOKIE, value: sessionToken, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
  await context.route('**/api/stripe/checkout', (route) =>
    route.fulfill({ status: 409, json: { error: 'Already subscribed' } }),
  )
  await context.route('**/api/stripe/portal', (route) =>
    route.fulfill({ json: { url: BILLING_PATH } }),
  )
})

test.afterEach(async () => {
  if (sessionToken !== null) await deleteSession(sessionToken)
  if (userId !== null) await deleteUser(userId)
  userId = null
  sessionToken = null
})

async function openTokens(page: Page): Promise<void> {
  await page.goto('/tokens', { timeout: COLD_ROUTE_TIMEOUT_MS })
  await waitForHydration(page, 'main button')
  await settle(page)
}

for (const { name, ...viewport } of VIEWPORTS) {
  test(`a plan button leads a subscriber to billing (${name})`, async ({ page }, testInfo) => {
    test.setTimeout(2 * COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize(viewport)
    await openTokens(page)

    const dialog = page.getByRole('alertdialog', { name: 'You already have a subscription' })
    const opener = page.getByRole('button', { name: 'Switch to Growth' })
    await opener.click()
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAccessibleDescription('You can manage it in billing.')
    await settle(page)

    const box = (await dialog.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(PHONE_GUTTER_PX - EDGE_TOLERANCE_PX)
    expect(box.x + box.width).toBeLessThanOrEqual(
      viewport.width - PHONE_GUTTER_PX + EDGE_TOLERANCE_PX,
    )
    for (const button of await dialog.getByRole('button').all()) {
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(
        MIN_TAP_TARGET_PX - EDGE_TOLERANCE_PX,
      )
    }
    expect(await axeViolations(page)).toEqual([])
    await page.screenshot({ path: testInfo.outputPath(`subscriber-${name}.png`) })

    await dialog.getByRole('button', { name: 'Not now' }).click()
    await expect(dialog).toBeHidden()
    await expect(opener).toBeFocused()

    await page.getByRole('button', { name: 'Switch to Pro' }).click()
    await dialog.getByRole('button', { name: 'Open billing' }).click()
    await page.waitForURL(`**${BILLING_PATH}`)
  })

  test(`the current plan opens billing at once (${name})`, async ({ page }) => {
    test.setTimeout(2 * COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize(viewport)
    await openTokens(page)
    await page.getByRole('button', { name: 'Manage Starter' }).click()
    await page.waitForURL(`**${BILLING_PATH}`)
  })
}

// Beside the sidebar the page is narrowest for its layout at 768 and at 1024.
for (const width of [320, 768, 1024]) {
  test(`every button holds its label at ${width}px`, async ({ page }) => {
    test.setTimeout(2 * COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize({ width, height: 900 })
    await openTokens(page)
    const buttons = page.getByRole('main').getByRole('button', { name: /^(Manage|Switch to|Buy) / })
    await expect(buttons).toHaveCount(OFFER_COUNT)
    const tooWide = await buttons.evaluateAll((all) =>
      all.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent),
    )
    expect(tooWide).toEqual([])
  })
}
