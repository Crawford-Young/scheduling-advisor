import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { HABITS_LAYOUT_TITLES, seedHabitsLayoutFixtures } from '../support/database'
import { SIGNED_IN_ENABLED } from '../support/e2e-config'

// Habits at phone and desktop width (company-ops#31 layout track): habits
// only by default, one "All events" switch for the rest, and rows whose
// titles stay readable beside the week's fit and two 44px buttons.
const VIEWPORTS = [
  { width: 375, height: 812 },
  { width: 1280, height: 800 },
] as const
const THEMES = ['light', 'dark'] as const
const MIN_TOUCH_TARGET_PX = 44
// Layout rounds to fractions of a pixel (a 44px box can measure 43.99998).
const SUBPIXEL_PX = 0.5
// A title's column gets at least half of its row, never a sliver squeezed by the controls.
const MIN_TITLE_SHARE = 0.5
// Sub-pixel rounding between two boxes.
const EPSILON_PX = 1
// Each hydration probe waits this long for the URL before retrying.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 2_000
const SETTLE_TIMEOUT_MS = 10_000
const COLD_ROUTE_TIMEOUT_MS = 90_000
const ALL_EVENTS_URL = /\/habits\?all=1$/
const HABITS_ONLY_URL = /\/habits$/

// Signed out (no E2E_PG_URL) the fixture skips every test; there is no database to seed.
test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedHabitsLayoutFixtures()
})

function allEventsSwitch(page: Page): Locator {
  return page.getByRole('switch', { name: 'All events' })
}

async function openHabits(page: Page, path = '/habits'): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { level: 1, name: 'Habits' })).toBeVisible()
  await expect(page.getByText(HABITS_LAYOUT_TITLES.mobility, { exact: true })).toBeVisible()
}

/** Overflowing px of the document and of the `main` scroller (0 when none). */
async function horizontalOverflow(page: Page): Promise<readonly number[]> {
  return page.evaluate(() =>
    [document.documentElement, document.querySelector('main')].map((el) =>
      el ? el.scrollWidth - el.clientWidth : 0,
    ),
  )
}

for (const viewport of VIEWPORTS) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('lists habits only by default, with no sideways overflow', async ({ page }) => {
      await openHabits(page)
      await expect(page.getByText(HABITS_LAYOUT_TITLES.reading, { exact: true })).toBeVisible()
      await expect(allEventsSwitch(page)).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByText(HABITS_LAYOUT_TITLES.standup)).toHaveCount(0)
      await expect(page.getByText(HABITS_LAYOUT_TITLES.oneOff)).toHaveCount(0)
      await expect(page.getByRole('heading', { name: 'Repeating events' })).toHaveCount(0)
      await expect(page.getByRole('heading', { name: 'One-off events' })).toHaveCount(0)
      expect(await horizontalOverflow(page)).toEqual([0, 0])
    })

    test('the All events switch toggles by keyboard and reveals the other events', async ({
      page,
    }) => {
      await openHabits(page)
      const toggle = allEventsSwitch(page)
      // A key press before hydration does nothing; the URL change is the proof.
      await expect(async () => {
        await toggle.focus()
        await page.keyboard.press('Space')
        await expect(page).toHaveURL(ALL_EVENTS_URL, { timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
      }).toPass()
      await expect(page.getByRole('heading', { name: 'Repeating events' })).toBeVisible()
      await expect(page.getByRole('heading', { name: 'One-off events' })).toBeVisible()
      await expect(page.getByText(HABITS_LAYOUT_TITLES.standup, { exact: true })).toBeVisible()
      await expect(page.getByText(HABITS_LAYOUT_TITLES.oneOff, { exact: true })).toBeVisible()
      await expect(toggle).toHaveAttribute('aria-checked', 'true')
      await expect(toggle).toBeFocused()
      expect(await horizontalOverflow(page)).toEqual([0, 0])

      await page.keyboard.press('Space')
      await expect(page).toHaveURL(HABITS_ONLY_URL)
      await expect(page.getByText(HABITS_LAYOUT_TITLES.oneOff)).toHaveCount(0)
      await expect(toggle).toHaveAttribute('aria-checked', 'false')
    })

    test('the switch label is a 44px-tall target that toggles on click', async ({ page }) => {
      await openHabits(page)
      const label = page.locator('label').filter({ has: allEventsSwitch(page) })
      const box = await label.boundingBox()
      expect(box).not.toBeNull()
      expect(box!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX - SUBPIXEL_PX)
      // The text, not just the 20px switch, takes the tap.
      await expect(async () => {
        await label.getByText('All events').click()
        await expect(page).toHaveURL(ALL_EVENTS_URL, { timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
      }).toPass()
    })

    test('habit titles stay readable beside the fit and two 44px buttons', async ({ page }) => {
      await openHabits(page)
      const row = page.getByRole('listitem').filter({ hasText: HABITS_LAYOUT_TITLES.mobility })
      const title = row.getByText(HABITS_LAYOUT_TITLES.mobility, { exact: true })
      const measured = await title.evaluate((el) => {
        const li = el.closest('li') as HTMLElement
        // The title's text column (title line over the meta line).
        const column = el.parentElement?.parentElement as HTMLElement
        return {
          columnWidth: column.getBoundingClientRect().width,
          rowWidth: li.getBoundingClientRect().width,
          clipped: el.scrollWidth > el.clientWidth + 1,
          rowRight: li.getBoundingClientRect().right,
        }
      })
      expect(measured.columnWidth).toBeGreaterThanOrEqual(measured.rowWidth * MIN_TITLE_SHARE)
      expect(measured.clipped).toBe(false)
      await expect(row.getByRole('progressbar')).toBeVisible()
      for (const name of [/^Edit habit:/, /^Delete habit:/]) {
        const button = await row.getByRole('button', { name }).boundingBox()
        expect(button).not.toBeNull()
        expect(button!.width).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX - SUBPIXEL_PX)
        expect(button!.height).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET_PX - SUBPIXEL_PX)
        expect(button!.x + button!.width).toBeLessThanOrEqual(measured.rowRight + EPSILON_PX)
      }
    })

    for (const theme of THEMES) {
      test(`has no WCAG AA axe violations in the ${theme} theme`, async ({ page }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        await openHabits(page)
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  })
}
