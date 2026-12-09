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

const DAY_MS = 86_400_000

/**
 * Opens the phone's 3-day view at `date` (the seeded day, or the Sunday of its
 * week) on a clock fixed inside the seeded day, and waits for `title`.
 */
async function openCalendar(
  page: Page,
  theme: string,
  from: 'seeded-day' | 'sunday',
  title: string,
): Promise<Date> {
  const seeded = await seededEventStart(SEEDED_TODAY_EVENT_TITLE)
  const day = seeded.toISOString().slice(0, 10)
  const sunday = new Date(seeded.getTime() - seeded.getUTCDay() * DAY_MS)
  const date = from === 'sunday' ? sunday.toISOString().slice(0, 10) : day
  await page.clock.setFixedTime(new Date(`${day}T${NOW_HOUR_UTC}:${NOW_MINUTE_UTC}:00Z`))
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto(`/calendar?view=3day&date=${date}`)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible()
  return seeded
}

test('every day column chip opens a popover fully inside a phone viewport', async ({ page }) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await openCalendar(page, 'light', 'sunday', weekChipTitle(0))
  // Phones show 3 days around the date: Sat–Mon, Tue–Thu, then Fri–Sun.
  for (let index = 0; index < DAYS_PER_WEEK; index++) {
    const title = weekChipTitle(index)
    if (!(await page.getByText(title, { exact: true }).isVisible())) {
      await page.getByRole('button', { name: 'Next 3 days', exact: true }).click()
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
    const seeded = await openCalendar(page, theme, 'seeded-day', SEEDED_TODAY_EVENT_TITLE)
    const chip = weekChipTitle(seeded.getUTCDay())
    await expect(page.getByText('12:20 PM', { exact: true })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
    await page.getByText(chip, { exact: true }).click()
    await expect(page.getByRole('dialog', { name: chip })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}
