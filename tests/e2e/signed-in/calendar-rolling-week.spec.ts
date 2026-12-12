import type { Locator, Page, Response } from '@playwright/test'
import { test, expect } from '../support/signed-in'

// #754 (owner spec): Week is a rolling window, yesterday and the next five
// days; the arrows move it by 7 and Today resets it; dates are local and
// DST-safe; the title follows the window; the mini-month highlights its 7 days
// and a picked date becomes its second day; the URL stores the window's first
// day. Pinned to a zone that is not the server's UTC, on a Saturday, so a
// Sunday-first week or a UTC day would show on every assertion.
const TIME_ZONE = 'America/New_York'
// Sat 12 Dec 2026, 10:00 in New York (EST, UTC−5).
const SATURDAY_NOON_UTC = '2026-12-12T15:00:00Z'
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const PHONE_VIEWPORT = { width: 390, height: 844 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
// A first load on a cold route plus its refresh, inside COLD_ROUTE_TIMEOUT_MS.
const FIRST_LOAD_TIMEOUT_MS = 60_000
const DAYS_PER_WEEK = 7
const PICKED_COLUMN = 1

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

interface WeekWindow {
  /** The window's first day, `YYYY-MM-DD`: the URL's `date`. */
  readonly start: string
  readonly title: string
}

const OPENED: WeekWindow = { start: '2026-12-11', title: 'Dec 11 – 17, 2026' }
const NEXT: WeekWindow = { start: '2026-12-18', title: 'Dec 18 – 24, 2026' }
const PREVIOUS: WeekWindow = { start: '2026-12-04', title: 'Dec 4 – 10, 2026' }
// Picking Tue 22 Dec puts it second: Mon 21 – Sun 27.
const PICKED_DAY = '2026-12-22'
const PICKED: WeekWindow = { start: '2026-12-21', title: 'Dec 21 – 27, 2026' }

test.use({ timezoneId: TIME_ZONE })

/** `YYYY-MM-DD` `days` after another `YYYY-MM-DD` (calendar arithmetic, no zone). */
function addDays(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(Date.UTC(year!, month! - 1, date! + days)).toISOString().slice(0, 10)
}

/** The window's 7 days from its first. */
function windowDays(start: string): string[] {
  return Array.from({ length: DAYS_PER_WEEK }, (_, i) => addDays(start, i))
}

/** A Week column header's text for a day: "Fri 11". */
function headerText(day: string): RegExp {
  const weekday = WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]!
  return new RegExp(`^${weekday}\\s*${Number(day.slice(-2))}$`)
}

/** The MiniMonth's name for a day: "Friday, December 11, 2026". */
function miniMonthDayName(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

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

/** Opens a calendar URL in a fresh context and waits until its first load is at rest. */
async function gotoAtRest(page: Page, url: string): Promise<void> {
  const [refresh] = await Promise.all([
    page.waitForResponse(isFirstLoadRefresh, { timeout: FIRST_LOAD_TIMEOUT_MS }),
    page.goto(url, { timeout: FIRST_LOAD_TIMEOUT_MS }),
  ])
  await refresh.finished()
}

function weekRegion(page: Page): Locator {
  return page.getByRole('region', { name: 'Week calendar', exact: true })
}

function dayHeaders(page: Page): Locator {
  return weekRegion(page)
    .locator(':scope > .grid')
    .first()
    .locator(':scope > button')
    .filter({ visible: true })
}

function titleButton(page: Page): Locator {
  return page.getByRole('button', { name: /^Choose date, / })
}

/** The days a mini-month highlights, by their names. */
async function highlighted(miniMonth: Locator): Promise<string[]> {
  return miniMonth
    .locator('button[data-in-range="true"]')
    .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-label') ?? ''))
}

async function expectWindow(page: Page, shown: WeekWindow): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`[?&]view=week&date=${shown.start}(&|$)`))
  await expect(dayHeaders(page)).toHaveText(windowDays(shown.start).map(headerText))
  await expect(titleButton(page)).toHaveText(shown.title)
}

async function step(page: Page, name: 'Previous week' | 'Next week' | 'Today'): Promise<void> {
  await page.getByRole('button', { name, exact: true }).click()
}

async function openWeek(page: Page, url: string): Promise<void> {
  await page.clock.setFixedTime(new Date(SATURDAY_NOON_UTC))
  await gotoAtRest(page, url)
  await expect(weekRegion(page)).toBeVisible()
}

/** Steps the window both ways from where it opened and back with Today. */
async function expectSteps(page: Page): Promise<void> {
  await step(page, 'Next week')
  await expectWindow(page, NEXT)
  await step(page, 'Previous week')
  await expectWindow(page, OPENED)
  await step(page, 'Previous week')
  await expectWindow(page, PREVIOUS)
  await step(page, 'Today')
  await expectWindow(page, OPENED)
}

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('Week on a Saturday runs Friday to Thursday, steps by 7 and the URL holds its start', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openWeek(page, '/calendar?view=week')
    await expect(dayHeaders(page)).toHaveText(windowDays(OPENED.start).map(headerText))
    await expect(titleButton(page)).toHaveText(OPENED.title)
    const sidebar = page.getByRole('complementary', { name: 'Mini calendar' })
    await expect
      .poll(() => highlighted(sidebar))
      .toEqual(windowDays(OPENED.start).map(miniMonthDayName))

    await expectSteps(page)

    await sidebar.getByRole('button', { name: miniMonthDayName(PICKED_DAY), exact: true }).click()
    await expectWindow(page, PICKED)
    await expect(dayHeaders(page).nth(PICKED_COLUMN)).toHaveText(headerText(PICKED_DAY))
    await expect
      .poll(() => highlighted(sidebar))
      .toEqual(windowDays(PICKED.start).map(miniMonthDayName))
  })

  test('a Week URL opens on its date as the first day', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openWeek(page, `/calendar?view=week&date=${PICKED.start}`)
    await expect(dayHeaders(page)).toHaveText(windowDays(PICKED.start).map(headerText))
    await expect(titleButton(page)).toHaveText(PICKED.title)

    await step(page, 'Today')
    await expectWindow(page, OPENED)
  })

  // New York leaves DST on Sun 1 Nov 2026 and enters it on Sun 14 Mar 2027:
  // each window still holds 7 distinct local days, and a step keeps them.
  const DST_WINDOWS = [
    { start: '2026-10-30', title: 'Oct 30 – Nov 5, 2026', next: 'Nov 6 – 12, 2026' },
    { start: '2027-03-12', title: 'Mar 12 – 18, 2027', next: 'Mar 19 – 25, 2027' },
  ] as const
  for (const shown of DST_WINDOWS) {
    test(`a window across a DST change from ${shown.start} keeps 7 local days`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openWeek(page, `/calendar?view=week&date=${shown.start}`)
      await expect(dayHeaders(page)).toHaveText(windowDays(shown.start).map(headerText))
      await expect(titleButton(page)).toHaveText(shown.title)

      await step(page, 'Next week')
      const next = addDays(shown.start, DAYS_PER_WEEK)
      await expectWindow(page, { start: next, title: shown.next })
    })
  }
})

test.describe('at 390px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('Week on a Saturday runs Friday to Thursday, steps by 7 and a pick lands second', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openWeek(page, '/calendar?view=week')
    await expect(dayHeaders(page)).toHaveText(windowDays(OPENED.start).map(headerText))
    await expect(titleButton(page)).toHaveText(OPENED.title)

    await expectSteps(page)

    await titleButton(page).click()
    const chooser = page.getByRole('dialog', { name: 'Choose date' })
    await expect
      .poll(() => highlighted(chooser))
      .toEqual(windowDays(OPENED.start).map(miniMonthDayName))
    await chooser.getByRole('button', { name: miniMonthDayName(PICKED_DAY), exact: true }).click()
    await expect(chooser).toBeHidden()
    await expectWindow(page, PICKED)
    await expect(dayHeaders(page).nth(PICKED_COLUMN)).toHaveText(headerText(PICKED_DAY))
  })
})
