import type { Locator, Page, Response } from '@playwright/test'
import { test, expect } from '../support/signed-in'

// #762 (owner ticket): in Week and 3 days, Today goes to the range holding
// today AND widens today's column to about twice the others; Today again, an
// arrow or a date picker pick restores equal widths; aria-pressed announces it;
// Day and Month keep a plain Today. At 390 the other six Week columns keep the
// library's 40px floor and nothing scrolls sideways. Happy-dom has no layout,
// so the widths are measured here. Same pinned Saturday and zone as
// calendar-rolling-week.spec.ts: the window holding today is Fri 11 – Thu 17
// Dec 2026, with today (Sat 12) its second column.
const TIME_ZONE = 'America/New_York'
// Sat 12 Dec 2026, 10:00 in New York (EST, UTC−5).
const SATURDAY_10AM_NEW_YORK = '2026-12-12T15:00:00Z'
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const PHONE_VIEWPORT = { width: 390, height: 844 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
// A first load on a cold route plus its refresh, inside COLD_ROUTE_TIMEOUT_MS.
const FIRST_LOAD_TIMEOUT_MS = 60_000
const TODAY_WEEK_START = '2026-12-11'
const PREVIOUS_WEEK_START = '2026-12-04'
const NEXT_WEEK_START = '2026-12-18'
const TODAY_HEADER = /^Sat\s*12$/
// "Saturday, December 12, 2026": today in the date picker.
const TODAY_MINI_MONTH = 'Saturday, December 12, 2026'
// Widened, today's track is 2fr against 1fr (#762, "about twice").
const WIDENED_RATIO = 2
// toBeCloseTo's digits: within 0.05 of the ratio.
const RATIO_DIGITS = 1
// Equal tracks agree to within a pixel of rounding.
const EQUAL_TOLERANCE_PX = 1
// The library's floor under every track while a day is widened.
const MIN_COLUMN_PX = 40
// Subpixel rounding under the floor.
const FLOOR_TOLERANCE_PX = 0.5
// At 390 today's column, widened, is at least this much wider than the others.
const PHONE_WIDENING_PX = 20

test.use({ timezoneId: TIME_ZONE })

/**
 * The refresh that ends a browser's first load: the app shell stores the
 * browser's zone in the `tz` cookie, then re-reads the page once.
 */
function isFirstLoadRefresh(response: Response): boolean {
  const request = response.request()
  return (
    request.method() === 'GET' &&
    request.resourceType() === 'fetch' &&
    request.headers()['next-router-prefetch'] === undefined &&
    new URL(response.url()).pathname === '/calendar' &&
    response.ok()
  )
}

async function openAtRest(page: Page, url: string): Promise<void> {
  await page.clock.setFixedTime(new Date(SATURDAY_10AM_NEW_YORK))
  const [refresh] = await Promise.all([
    page.waitForResponse(isFirstLoadRefresh, { timeout: FIRST_LOAD_TIMEOUT_MS }),
    page.goto(url, { timeout: FIRST_LOAD_TIMEOUT_MS }),
  ])
  await refresh.finished()
}

function region(page: Page, name: string): Locator {
  return page.getByRole('region', { name, exact: true })
}

function todayButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Today', exact: true })
}

/** The hour grid's day columns; the header, all-day row and grid share their widths. */
function dayColumns(calendar: Locator): Locator {
  return calendar.locator('div:has(> [data-drag-cell])')
}

function dayHeaders(calendar: Locator): Locator {
  return calendar
    .locator(':scope > .grid')
    .first()
    .locator(':scope > button')
    .filter({ visible: true })
}

interface Widths {
  /** Today's column, or null when the range does not hold today. */
  readonly today: number | null
  readonly others: readonly number[]
}

/** Every day column's width, today's apart (found by its header). */
async function columnWidths(calendar: Locator): Promise<Widths> {
  const headers = await dayHeaders(calendar).allTextContents()
  const todayIndex = headers.findIndex((text) => TODAY_HEADER.test(text.trim()))
  const widths = await dayColumns(calendar).evaluateAll((columns) =>
    columns.map((column) => column.getBoundingClientRect().width),
  )
  return {
    today: todayIndex === -1 ? null : widths[todayIndex]!,
    others: widths.filter((_, i) => i !== todayIndex),
  }
}

function spread(widths: readonly number[]): number {
  return Math.max(...widths) - Math.min(...widths)
}

/** Every column the same width, and Today not pressed. */
async function expectEqual(page: Page, calendar: Locator): Promise<void> {
  await expect(todayButton(page)).toHaveAttribute('aria-pressed', 'false')
  await expect
    .poll(async () => {
      const { today, others } = await columnWidths(calendar)
      return spread(today === null ? others : [today, ...others])
    })
    .toBeLessThan(EQUAL_TOLERANCE_PX)
}

/** Today pressed, its column `ratio`× the others, which stay equal. */
async function expectWidened(page: Page, calendar: Locator, ratio: number): Promise<void> {
  await expect(todayButton(page)).toHaveAttribute('aria-pressed', 'true')
  await expect
    .poll(async () => {
      const { today, others } = await columnWidths(calendar)
      return today === null ? 0 : today / others[0]!
    })
    .toBeCloseTo(ratio, RATIO_DIGITS)
  expect(spread((await columnWidths(calendar)).others)).toBeLessThan(EQUAL_TOLERANCE_PX)
}

/** The URL's range start for the view shown. */
async function expectRangeStart(page: Page, view: string, start: string): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`[?&]view=${view}&date=${start}(&|$)`))
}

/** Nothing on the page or in the calendar scrolls sideways. */
async function expectNoSidewaysScroll(calendar: Locator): Promise<void> {
  const overflow = await calendar.evaluate((el) => ({
    calendar: el.scrollWidth - el.clientWidth,
    page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }))
  expect(overflow).toEqual({ calendar: 0, page: 0 })
}

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('Today widens today about 2× in Week and 3 days; Today again, arrows and a pick restore it', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openAtRest(page, `/calendar?view=week&date=${PREVIOUS_WEEK_START}`)
    const week = region(page, 'Week calendar')
    await expect(week).toBeVisible()
    await expectEqual(page, week)

    // Today: the window holding today, today's column twice the others.
    await todayButton(page).click()
    await expectRangeStart(page, 'week', TODAY_WEEK_START)
    await expectWidened(page, week, WIDENED_RATIO)

    // Today again: the same window at equal widths.
    await todayButton(page).click()
    await expectRangeStart(page, 'week', TODAY_WEEK_START)
    await expectEqual(page, week)

    // An arrow restores equal widths, and stays so coming back.
    await todayButton(page).click()
    await expectWidened(page, week, WIDENED_RATIO)
    await page.getByRole('button', { name: 'Next week', exact: true }).click()
    await expectRangeStart(page, 'week', NEXT_WEEK_START)
    await expectEqual(page, week)
    await page.getByRole('button', { name: 'Previous week', exact: true }).click()
    await expectRangeStart(page, 'week', TODAY_WEEK_START)
    await expectEqual(page, week)

    // A date picker pick, even of today, restores equal widths.
    await todayButton(page).click()
    await expectWidened(page, week, WIDENED_RATIO)
    await page.getByRole('button', { name: /^Choose date, / }).click()
    await page
      .getByRole('dialog', { name: 'Choose date' })
      .getByRole('button', { name: TODAY_MINI_MONTH, exact: true })
      .click()
    await expectEqual(page, week)

    // 3 days widens today the same way.
    await page.keyboard.press('x')
    const threeDays = region(page, '3-day calendar')
    await expect(threeDays).toBeVisible()
    await expectEqual(page, threeDays)
    await todayButton(page).click()
    await expectWidened(page, threeDays, WIDENED_RATIO)
    await todayButton(page).click()
    await expectEqual(page, threeDays)

    // Day and Month are unchanged: a plain Today, never pressed.
    await page.keyboard.press('d')
    const day = region(page, 'Day calendar')
    await expect(day).toBeVisible()
    await expect(todayButton(page)).not.toHaveAttribute('aria-pressed')
    await todayButton(page).click()
    await expect(todayButton(page)).not.toHaveAttribute('aria-pressed')
    await expect(dayColumns(day)).toHaveCount(1)

    await page.keyboard.press('m')
    await expect(page).toHaveURL(/[?&]view=month(&|$)/)
    await expect(todayButton(page)).not.toHaveAttribute('aria-pressed')
    await todayButton(page).click()
    await expect(todayButton(page)).not.toHaveAttribute('aria-pressed')
  })
})

test.describe('at 390px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('Today widens today in Week with the others at 40px or more and no sideways scroll', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openAtRest(page, `/calendar?view=week&date=${TODAY_WEEK_START}`)
    const week = region(page, 'Week calendar')
    await expect(week).toBeVisible()
    await expectEqual(page, week)
    await expectNoSidewaysScroll(week)

    await todayButton(page).click()
    await expect(todayButton(page)).toHaveAttribute('aria-pressed', 'true')
    await expect
      .poll(async () => {
        const widths = await columnWidths(week)
        return widths.today! - widths.others[0]!
      })
      .toBeGreaterThan(PHONE_WIDENING_PX)
    const { today, others } = await columnWidths(week)
    test.info().annotations.push({
      type: 'widths',
      description: `today ${today}px, others ${others.join('/')}px`,
    })
    for (const width of others)
      expect(width).toBeGreaterThanOrEqual(MIN_COLUMN_PX - FLOOR_TOLERANCE_PX)
    expect(spread(others)).toBeLessThan(EQUAL_TOLERANCE_PX)
    await expectNoSidewaysScroll(week)

    await todayButton(page).click()
    await expectEqual(page, week)
  })

  test('Today widens today 2× in 3 days', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openAtRest(page, `/calendar?view=3day&date=${PREVIOUS_WEEK_START}`)
    const threeDays = region(page, '3-day calendar')
    await expect(threeDays).toBeVisible()
    await expectEqual(page, threeDays)
    await todayButton(page).click()
    await expectWidened(page, threeDays, WIDENED_RATIO)
    await expectNoSidewaysScroll(threeDays)
  })
})
