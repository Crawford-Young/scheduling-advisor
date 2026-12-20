import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { TAB_BAR_HEIGHT_REM } from '@/lib/tab-bar'
import { CHAT_FIXTURE_ID } from '../support/database'
import { SEEDED_SESSION_EVENT_ID } from '../support/e2e-config'

// Issue #91 / #87, reshaped by company-ops#31 track 1b: below md the sidebar is
// gone and a 4rem tab bar at the bottom carries the five primary destinations.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const MIN_MAIN_WIDTH_PX = 343
// Default root font size 16px: the bar is TAB_BAR_HEIGHT_REM rem tall.
const TAB_BAR_HEIGHT_PX = TAB_BAR_HEIGHT_REM * 16
const MIN_TAP_TARGET_PX = 44
// Layout rounds to fractions of a pixel (a 44px box can measure 43.99998).
const SUBPIXEL_PX = 0.5
const TAB_COUNT = 5
const TAB_LABELS = ['Calendar', 'Events', 'Cy', 'Friends', 'Me']
// Each Ctrl+K attempt waits this long for focus before retrying.
const FOCUS_ATTEMPT_TIMEOUT_MS = 500
const CLICK_TIMEOUT_MS = 5000
// Sub-pixel layout rounding allowance when comparing edges.
const EDGE_TOLERANCE_PX = 1
const OVERFLOW_ROUTES = [
  '/calendar',
  '/events',
  '/friends',
  '/reflections',
  '/me',
  '/settings',
  '/tokens',
  `/sessions/${SEEDED_SESSION_EVENT_ID}`,
]

const SIDEBAR = 'aside[aria-label="Main sidebar"]'
const TAB_BAR = 'nav[aria-label="Main"]'

test.use({ viewport: PHONE_VIEWPORT })

/**
 * Resolves once the page is hydrated: Ctrl+K focusing the global search is an
 * effect-registered window listener, so an SSR-only page ignores the key.
 */
async function waitForHydration(page: Page): Promise<void> {
  const search = page.getByRole('combobox', { name: 'Global search' })
  await expect(async () => {
    await page.keyboard.press('Control+k')
    await expect(search).toBeFocused({ timeout: FOCUS_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  await page.keyboard.press('Escape')
}

for (const path of ['/calendar', '/events']) {
  test(`${path}: no sidebar, and main keeps ${MIN_MAIN_WIDTH_PX}px`, async ({ page }) => {
    await page.goto(path)
    const main = page.locator('main')
    await expect(main).toBeVisible()
    await waitForHydration(page)
    await expect(page.locator(SIDEBAR)).toBeHidden()
    await expect
      .poll(async () => (await main.boundingBox())?.width ?? 0)
      .toBeGreaterThanOrEqual(MIN_MAIN_WIDTH_PX)
  })
}

test('the tab bar is 4rem tall and sits at the bottom of the viewport', async ({ page }) => {
  await page.goto('/calendar')
  const bar = page.locator(TAB_BAR)
  await expect(bar).toBeVisible()
  const box = await bar.boundingBox()
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(TAB_BAR_HEIGHT_PX)
  expect(box?.width ?? 0).toBe(PHONE_VIEWPORT.width)
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeGreaterThanOrEqual(
    PHONE_VIEWPORT.height - EDGE_TOLERANCE_PX,
  )
  // Main ends above the bar rather than running underneath it.
  const main = await page.locator('main').boundingBox()
  expect((main?.y ?? 0) + (main?.height ?? 0)).toBeLessThanOrEqual(
    (box?.y ?? 0) + EDGE_TOLERANCE_PX,
  )
})

test('five tabs, each at least 44px square', async ({ page }) => {
  await page.goto('/calendar')
  const links = page.locator(TAB_BAR).getByRole('link')
  await expect(links).toHaveCount(TAB_COUNT)
  await expect(links).toHaveText(TAB_LABELS)
  for (let index = 0; index < TAB_COUNT; index += 1) {
    const box = await links.nth(index).boundingBox()
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX - SUBPIXEL_PX)
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX - SUBPIXEL_PX)
  }
})

test('a phone has no floating Cy button, and the Cy tab opens Reflections', async ({ page }) => {
  await page.goto('/calendar')
  await waitForHydration(page)
  await expect(page.getByRole('button', { name: 'Open Cy' })).toBeHidden()
  await page.locator(TAB_BAR).getByRole('link', { name: 'Cy' }).click()
  await expect(page).toHaveURL(/\/reflections$/)
})

test('the Cy tab opens Reflections and stays lit there and in a chat', async ({ page }) => {
  await page.goto('/calendar')
  await waitForHydration(page)
  const cyTab = page.locator(TAB_BAR).getByRole('link', { name: 'Cy' })
  await cyTab.click()
  // Reflections, never a chat (owner ruling): see cy-tab.spec.ts.
  await expect(page).toHaveURL(/\/reflections$/)
  await expect(page.getByRole('textbox', { name: 'Message Cy' })).toHaveCount(0)
  await expect(cyTab).toHaveAttribute('aria-current', 'page')
  await page.goto(`/chat/${CHAT_FIXTURE_ID}`)
  await expect(page.getByRole('textbox', { name: 'Message Cy' })).toBeVisible()
  await expect(cyTab).toHaveAttribute('aria-current', 'page')
  await page.getByRole('button', { name: 'Back to reflections' }).click()
  await expect(page).toHaveURL(/\/reflections$/)
  await expect(cyTab).toHaveAttribute('aria-current', 'page')
})

test('Sign out is reachable through the Me tab and signs the user out', async ({ page }) => {
  await page.goto('/calendar')
  await waitForHydration(page)
  await page.locator(TAB_BAR).getByRole('link', { name: 'Me' }).click()
  await expect(page).toHaveURL(/\/me$/)
  // Next's dev-only indicator badge can sit over the viewport corner; it does
  // not exist in a production build, so take it out of the hit test.
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' })
  await page.getByRole('button', { name: 'Sign out' }).click({ timeout: CLICK_TIMEOUT_MS })
  await expect(page).toHaveURL(/\/login/)
})

for (const path of OVERFLOW_ROUTES) {
  test(`${path}: no horizontal page overflow at ${PHONE_VIEWPORT.width}px`, async ({ page }) => {
    await page.goto(path)
    await expect(page.locator('main')).toBeVisible()
    await waitForHydration(page)
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth)
    const mainOverflow = await page
      .locator('main')
      .evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(mainOverflow).toBeLessThanOrEqual(0)
  })
}

// Track 1b area 7: offers are compact rows on phones, one 44px button each,
// not a card stack.
const OFFER_ROW_MAX_HEIGHT_PX = 90

test('/tokens: offers are compact rows with 44px buttons', async ({ page }) => {
  await page.goto('/tokens')
  await expect(page.locator('main')).toBeVisible()
  const rows = page.locator('main section ul > li')
  await expect(rows).toHaveCount(6)
  for (const row of await rows.all()) {
    const box = await row.boundingBox()
    expect(box?.height ?? Infinity).toBeLessThanOrEqual(OFFER_ROW_MAX_HEIGHT_PX)
    const button = await row.getByRole('button').boundingBox()
    expect(button?.height ?? 0).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX - SUBPIXEL_PX)
  }
})
