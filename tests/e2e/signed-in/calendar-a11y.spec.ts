import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { seedCalendarWeekChips, seededEventStart, weekChipTitle } from '../support/database'
import { SEEDED_TODAY_EVENT_TITLE, SIGNED_IN_ENABLED } from '../support/e2e-config'

// #99: the chip popover ran off the left edge at phone width. #100: browser
// axe on /calendar (popover name, day-header names, current-time contrast).
// Happy-dom has no layout or contrast, so both are measured in a real browser.
const PHONE_VIEWPORT = { width: 390, height: 844 }
const DAYS_PER_WEEK = 7
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Inside the default 9-17 window, so the current-time line renders whatever the CI clock says.
const NOW_HOUR_UTC = 12
const NOW_MINUTE_UTC = 20
const THEMES = ['light', 'dark'] as const

test.use({ viewport: PHONE_VIEWPORT })

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedCalendarWeekChips()
})

async function openCalendar(page: Page, theme: string): Promise<void> {
  const seeded = await seededEventStart(SEEDED_TODAY_EVENT_TITLE)
  const day = seeded.toISOString().slice(0, 10)
  await page.clock.setFixedTime(new Date(`${day}T${NOW_HOUR_UTC}:${NOW_MINUTE_UTC}:00Z`))
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto(`/calendar?week=${day}`)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(page.getByText(SEEDED_TODAY_EVENT_TITLE).first()).toBeVisible()
}

test('every day column chip opens a popover fully inside a phone viewport', async ({ page }) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await openCalendar(page, 'light')
  // Phones show three days at a time: back to Sun–Tue, then step forward.
  const days = page.getByRole('navigation', { name: 'Days' })
  const windowStart = page.locator('[data-day-range-start]')
  while ((await windowStart.getAttribute('data-day-range-start')) !== '0') {
    await days.getByRole('button', { name: 'Previous 3 days' }).click()
  }
  for (let index = 0; index < DAYS_PER_WEEK; index++) {
    const title = weekChipTitle(index)
    if (!(await page.getByText(title, { exact: true }).isVisible())) {
      await days.getByRole('button', { name: 'Next 3 days' }).click()
    }
    await page.getByText(title, { exact: true }).click()
    const popover = page.getByRole('dialog', { name: title })
    await expect(popover).toBeVisible()
    const box = await popover.boundingBox()
    if (box === null) throw new Error(`Popover for ${title} has no box`)
    expect(box.x, `${title} left edge`).toBeGreaterThanOrEqual(0)
    expect(box.y, `${title} top edge`).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width, `${title} right edge`).toBeLessThanOrEqual(PHONE_VIEWPORT.width)
    expect(box.y + box.height, `${title} bottom edge`).toBeLessThanOrEqual(PHONE_VIEWPORT.height)
    await page.keyboard.press('Escape')
    await expect(popover).toBeHidden()
  }
})

for (const theme of THEMES) {
  test(`/calendar has no axe violations, popover open and current-time label shown, in the ${theme} theme`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page, theme)
    await expect(page.getByText('12:20 PM', { exact: true })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
    await page.getByText(weekChipTitle(0), { exact: true }).click()
    await expect(page.getByRole('dialog', { name: weekChipTitle(0) })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}
