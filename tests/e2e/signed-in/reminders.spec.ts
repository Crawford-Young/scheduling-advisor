import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'

// cybond-specs#5 slice 2: the "Remind me" select on the habit dialog and the
// Reminders switch in Settings, in a real browser, in both themes.
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const TALL_VIEWPORT = { width: 1280, height: 1100 }

for (const theme of THEMES) {
  test(`the habit dialog offers Remind me, defaulting to Off, with no axe violations (${theme})`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize(TALL_VIEWPORT)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto('/events')
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    // Retried: a click before hydration opens nothing.
    const remind = page.getByRole('combobox', { name: 'Remind me' })
    await expect(async () => {
      await page.getByRole('button', { name: 'New event' }).click()
      await expect(page.getByRole('dialog', { name: 'New event' })).toBeVisible({ timeout: 1_000 })
    }).toPass()
    // Remind me shows once the event is tracked.
    await page.getByRole('switch', { name: 'Track this event' }).click()
    await expect(remind).toHaveText('Off')
    await remind.click()
    await expect(page.getByRole('option', { name: 'At start' })).toBeVisible()
    await expect(page.getByRole('option', { name: '10 min before' })).toBeVisible()
    await page.getByRole('option', { name: 'At start' }).click()
    await expect(remind).toHaveText('At start')
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })

  test(`Settings shows the Reminders switch, off by default (${theme})`, async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto('/settings')
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    const toggle = page.getByRole('switch', { name: 'Reminders' })
    await expect(toggle).toBeVisible()
    await expect(toggle).not.toBeChecked()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}
