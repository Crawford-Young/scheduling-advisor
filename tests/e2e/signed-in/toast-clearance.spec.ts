import { test, expect } from '../support/signed-in'

// #220: Sonner swaps to its mobile offset only up to 600px, but the tab bar shows up
// to 48rem. A toast at 700px (a landscape phone) must still rest above the bar. A
// stylesheet-text test cannot see the cascade, so this reads the computed style.
const COLD_ROUTE_TIMEOUT_MS = 90_000
const TAB_BAR = 'nav[aria-label="Main"]'
const LANDSCAPE_PHONE = { width: 700, height: 400 }
const PORTRAIT_PHONE = { width: 375, height: 812 }
// Layout rounds to fractions of a pixel.
const EDGE_TOLERANCE_PX = 1

for (const viewport of [PORTRAIT_PHONE, LANDSCAPE_PHONE]) {
  test(`a toast clears the tab bar at ${viewport.width}px`, async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize(viewport)
    await page.goto('/settings')
    const bio = page.getByLabel('Bio')
    const save = page.getByRole('group', { name: 'Unsaved changes' }).getByRole('button', {
      name: 'Save',
    })
    // Retried: a fill before hydration is overwritten by the client render.
    await expect(async () => {
      await bio.fill(`Toast clearance at ${viewport.width}`)
      await expect(save).toBeEnabled({ timeout: 1_000 })
    }).toPass()
    await save.click()
    const toast = page.getByText('Settings saved.')
    await expect(toast).toBeVisible()

    const barTop = (await page.locator(TAB_BAR).boundingBox())?.y ?? 0
    const toastBottom = await page
      .locator('[data-sonner-toaster]')
      .evaluate((el) => el.getBoundingClientRect().bottom)
    expect(barTop).toBeGreaterThan(0)
    expect(toastBottom).toBeLessThanOrEqual(barTop + EDGE_TOLERANCE_PX)
  })
}
