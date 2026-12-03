import { test, expect } from '../support/signed-in'

// Issue #91 / #87: at phone width the sidebar starts collapsed so the page
// keeps a usable column, unless the person stored a choice.
const PHONE_VIEWPORT = { width: 390, height: 844 }
const MIN_MAIN_WIDTH_PX = 300
// The library sidebar is w-64 (16rem) expanded, w-14 (3.5rem) collapsed.
const EXPANDED_SIDEBAR_WIDTH_PX = 256

const SIDEBAR = 'aside[aria-label="Main sidebar"]'

test.use({ viewport: PHONE_VIEWPORT })

for (const path of ['/calendar', '/habits']) {
  test(`${path}: with no stored choice the sidebar collapses and main keeps ${MIN_MAIN_WIDTH_PX}px`, async ({
    page,
  }) => {
    await page.goto(path)
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    const main = page.locator('main')
    await expect(main).toBeVisible()
    // The server renders the sidebar expanded; it collapses after hydration.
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
  // Wait for hydration (the global search is interactive only once hydrated),
  // then confirm the sidebar did NOT collapse.
  await expect(page.getByRole('combobox', { name: 'Global search' })).toBeEditable()
  await expect
    .poll(async () => (await sidebar.boundingBox())?.width ?? 0)
    .toBe(EXPANDED_SIDEBAR_WIDTH_PX)
})
