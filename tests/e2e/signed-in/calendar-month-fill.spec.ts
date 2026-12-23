import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { seededEventStart } from '../support/database'
import { SEEDED_TODAY_EVENT_TITLE } from '../support/e2e-config'

// cybond-specs#25: Month fills the height the page has (owner ruling), on a
// tall desktop as on a phone. On a phone too short for the rows, they keep
// their minimum height and the page scrolls instead. The fill is app CSS over the library's grid
// (calendar-client.tsx), so only a real browser can show where the grid ends.
// The reporter's viewport: 1438x1134.
const TALL_DESKTOP_VIEWPORT = { width: 1438, height: 1134 }
// Five minimum rows fit a 375x812 phone, so the scroll needs a shorter one.
const SHORT_PHONE_VIEWPORT = { width: 375, height: 667 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// From md the (app) shell pads its content 96px at the bottom (`md:pb-24`):
// the Cy fab's 80px (56px plus its 24px inset) and a 16px gap, so a filling
// grid ends that far above the scroller's bottom and the fab covers no cell.
const SHELL_PADDING_PX = 96
// The library's week cells are `min-h-28`.
const MIN_WEEK_ROW_PX = 112
// Subpixel rounding between boxes.
const LAYOUT_EPSILON_PX = 1
const THEMES = ['light', 'dark'] as const
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR

type Theme = (typeof THEMES)[number]

interface Box {
  readonly top: number
  readonly bottom: number
  readonly height: number
}

async function openMonth(page: Page, theme: Theme): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  const today = (await seededEventStart(SEEDED_TODAY_EVENT_TITLE)).toISOString().slice(0, 10)
  await page.goto(`/calendar?view=month&date=${today}`)
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  await expect(monthGrid(page)).toBeVisible()
  // The route's reveal is a view transition; measure once it has settled.
  await page.waitForFunction(
    () => !(document as Document & { activeViewTransition?: unknown }).activeViewTransition,
  )
}

function monthGrid(page: Page): Locator {
  return page.getByRole('region', { name: 'Month calendar', exact: true }).getByRole('grid')
}

/** The week rows: every row after the weekday header. */
function weekRows(page: Page): Locator {
  return monthGrid(page).locator(':scope > [role="row"]:not(:first-child)')
}

function box(target: Locator): Promise<Box> {
  return target.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, height: r.height }
  })
}

async function rowHeights(page: Page): Promise<number[]> {
  return Promise.all((await weekRows(page).all()).map(async (row) => (await box(row)).height))
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

async function capture(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
}

test.describe('on a tall desktop (1438x1134)', () => {
  test.use({ viewport: TALL_DESKTOP_VIEWPORT })

  for (const theme of THEMES) {
    test(`Month fills the scroller's height with equal week rows, in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openMonth(page, theme)
      const main = page.locator('main')

      await expect
        .poll(async () => (await box(main)).bottom - (await box(monthGrid(page))).bottom)
        .toBeLessThanOrEqual(SHELL_PADDING_PX + LAYOUT_EPSILON_PX)
      const gap = (await box(main)).bottom - (await box(monthGrid(page))).bottom
      expect(gap).toBeGreaterThanOrEqual(SHELL_PADDING_PX - LAYOUT_EPSILON_PX)
      // Filled, not overflowing: the scroller has nothing to scroll.
      expect(await main.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(
        LAYOUT_EPSILON_PX,
      )

      const heights = await rowHeights(page)
      expect(heights.length).toBeGreaterThanOrEqual(4)
      for (const height of heights) {
        expect(height).toBeGreaterThan(MIN_WEEK_ROW_PX)
        expect(Math.abs(height - heights[0]!)).toBeLessThanOrEqual(LAYOUT_EPSILON_PX)
      }
      // A stretched row stretches its cells too (the picked-day ring spans them).
      const cell = await box(weekRows(page).first().getByRole('gridcell').first())
      expect(Math.abs(cell.height - heights[0]!)).toBeLessThanOrEqual(LAYOUT_EPSILON_PX)

      await expectNoAxeViolations(page)
      if (theme === 'light') await capture(page, 'month-fill-1438x1134-light')
    })
  }

  test('Week keeps its own height: nothing under it stretches', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const today = (await seededEventStart(SEEDED_TODAY_EVENT_TITLE)).toISOString().slice(0, 10)
    await page.goto(`/calendar?view=week&date=${today}`)
    const region = page.getByRole('region', { name: 'Week calendar', exact: true })
    await expect(region).toBeVisible()
    const wrapper = page.getByTestId('week-calendar')
    expect((await box(wrapper)).height).toBeCloseTo((await box(region)).height, 0)
  })
})

test.describe('on a short phone (375x667)', () => {
  test.use({ viewport: SHORT_PHONE_VIEWPORT })

  for (const theme of THEMES) {
    test(`Month rows keep their minimum height and the page scrolls, in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openMonth(page, theme)

      const heights = await rowHeights(page)
      expect(heights.length).toBeGreaterThanOrEqual(4)
      for (const height of heights) {
        expect(height).toBeGreaterThanOrEqual(MIN_WEEK_ROW_PX - LAYOUT_EPSILON_PX)
      }
      // The rows do not fit under the header here, so the scroller scrolls.
      const main = page.locator('main')
      expect(await main.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
      // No sideways overflow on the page or in the scroller.
      expect(await main.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        ),
      ).toBeLessThanOrEqual(0)

      await expectNoAxeViolations(page)
      if (theme === 'light') await capture(page, 'month-fill-375x667-light')
    })
  }
})
