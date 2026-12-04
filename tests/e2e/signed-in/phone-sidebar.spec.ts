import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'

// Issue #91 / #87: at phone width the sidebar starts collapsed so the page
// keeps a usable column, unless the person stored a choice.
const PHONE_VIEWPORT = { width: 390, height: 844 }
const MIN_MAIN_WIDTH_PX = 300
// The library sidebar is w-64 (16rem) expanded, w-14 (3.5rem) collapsed.
const EXPANDED_SIDEBAR_WIDTH_PX = 256
// Its width change is a `duration-200` transition; settle well past it.
const SIDEBAR_SETTLE_MS = 600
// After settling, sample the width this many times this far apart.
const STABLE_SAMPLES = 4
const STABLE_SAMPLE_GAP_MS = 150
// Each Ctrl+K attempt waits this long for focus before retrying.
const FOCUS_ATTEMPT_TIMEOUT_MS = 500

const SIDEBAR = 'aside[aria-label="Main sidebar"]'

test.use({ viewport: PHONE_VIEWPORT })

/**
 * Resolves once the page is hydrated. The server renders the sidebar expanded
 * and ResponsiveSidebar only applies the stored or phone-width choice after
 * hydration, so a width read before then proves nothing. Ctrl+K focusing the
 * global search is an effect-registered window listener (GlobalSearch's
 * useEffect): an SSR-only page ignores the key, a hydrated one focuses.
 */
async function waitForHydration(page: Page): Promise<void> {
  const search = page.getByRole('combobox', { name: 'Global search' })
  await expect(async () => {
    await page.keyboard.press('Control+k')
    await expect(search).toBeFocused({ timeout: FOCUS_ATTEMPT_TIMEOUT_MS })
  }).toPass()
  // Close the dropdown again; it plays no part in the layout under test.
  await page.keyboard.press('Escape')
}

for (const path of ['/calendar', '/habits']) {
  test(`${path}: with no stored choice the sidebar collapses and main keeps ${MIN_MAIN_WIDTH_PX}px`, async ({
    page,
  }) => {
    await page.goto(path)
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    const main = page.locator('main')
    await expect(main).toBeVisible()
    await waitForHydration(page)
    await expect
      .poll(async () => (await main.boundingBox())?.width ?? 0)
      .toBeGreaterThanOrEqual(MIN_MAIN_WIDTH_PX)
  })
}

test('a stored expanded choice wins over the phone-width default', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('sidebar-collapsed', 'false')
  })
  await page.goto('/calendar')
  const sidebar = page.locator(SIDEBAR)
  await expect(sidebar).toBeVisible()
  await waitForHydration(page)
  // A collapse would have started by now; let any transition finish, then
  // require the full width on every sample, not just the first.
  await page.waitForTimeout(SIDEBAR_SETTLE_MS)
  for (let sample = 0; sample < STABLE_SAMPLES; sample += 1) {
    expect((await sidebar.boundingBox())?.width).toBe(EXPANDED_SIDEBAR_WIDTH_PX)
    await page.waitForTimeout(STABLE_SAMPLE_GAP_MS)
  }
})

// WP1 (F-05, F-08, F-22): at 390x844 the collapsed sidebar keeps Sign out
// reachable and no primary route grows a horizontal page scrollbar.
const MIN_TAP_TARGET_PX = 40
const CLICK_TIMEOUT_MS = 5000
const OVERFLOW_ROUTES = ['/calendar', '/habits', '/friends', '/settings', '/tokens']

test('collapsed sidebar: Sign out is visible, clickable and at least 40px square', async ({
  page,
}) => {
  await page.goto('/calendar')
  await waitForHydration(page)
  await expect
    .poll(async () => (await page.locator(SIDEBAR).boundingBox())?.width ?? 0)
    .toBeLessThan(EXPANDED_SIDEBAR_WIDTH_PX)

  const signOut = page.locator(SIDEBAR).getByRole('button', { name: 'Sign out' })
  await expect(signOut).toBeVisible()
  const box = await signOut.boundingBox()
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
  // It lies fully inside the sidebar (not clipped by overflow-hidden).
  const sidebarBox = await page.locator(SIDEBAR).boundingBox()
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
    (sidebarBox?.x ?? 0) + (sidebarBox?.width ?? 0),
  )
  // Clickable: a real click lands on it and signs the user out. Next's dev-only indicator badge
  // sits over the bottom-left corner of the viewport, exactly where the collapsed Sign out is;
  // it does not exist in a production build, so take it out of the hit test.
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' })
  await signOut.click({ timeout: CLICK_TIMEOUT_MS })
  await expect(page).toHaveURL(/\/login/)
})

for (const path of OVERFLOW_ROUTES) {
  test(`${path}: no horizontal page overflow at 390px`, async ({ page }) => {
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
