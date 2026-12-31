import type { BrowserContext, Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { openAfterFirstLoad } from '../support/first-load'
import { axeViolations } from '../support/axe'
import {
  REFLECTION_EVENT_TITLES,
  createSession,
  deleteEventsTitled,
  deleteUser,
  eventsOfUser,
  freshPrefix,
  seedCalendarWeekChips,
  seedHoursUser,
  seedReflectionUser,
  seededEventStart,
  seedUserEvents,
} from '../support/database'
import { expandAnswers } from '../support/day-answers'
import {
  E2E_TIMEZONE,
  SEEDED_TODAY_EVENT_TITLE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
} from '../support/e2e-config'

// The calendar's Day / 3 days / Week / Month views (cybond-specs#18), the
// phone's one-row header and the one "+" Add menu (company-ops#31 track 1b).
// Happy-dom has no layout, media queries, contrast or touch, so widths, tap
// targets, axe, the title's date picker and the library's swipe are measured here.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const TABLET_VIEWPORT = { width: 800, height: 900 }
const MIN_WEEK_GRID_PX = 640
const MIN_TAP_TARGET_PX = 44
// cybond-specs#18: on a phone the grid starts well within the screen's first
// half; one header row with no quote line above it puts it inside the first sixth.
const PHONE_GRID_TOP_MAX_PX = PHONE_VIEWPORT.height / 6
const COLD_ROUTE_TIMEOUT_MS = 90_000
// Inside the default waking hours, so the searched event is drawn.
const SEARCHED_HOUR = 12
const SEARCHED_LENGTH_MS = 3_600_000
const SETTLE_TIMEOUT_MS = 10_000
const DAYS_PER_WEEK = 7
// The accent bar under a joined group's chosen button.
const MARK_BAR_WIDTH = '2px'
const DAY_MS = 86_400_000
const THEMES = ['light', 'dark'] as const
const VIEWS = ['day', '3day', 'week', 'month'] as const
// A horizontal touch swipe across the day header, in px (the library steps past 48).
const SWIPE_PX = 160
const DRAG_STEPS = 8
// The middle of a 3-day range that crosses a year, so its title is the longest one.
const LONGEST_TITLE_DATE = '2027-01-01'
const PHONE_WIDTHS = [375, 390] as const
const TITLE_MAX_LINES = 2
const MIN_TITLE_WIDTH_PX = 140
// A Monday, for the per-day override.
const OVERRIDE_MONDAY = '2027-03-15'
const HOURS_PER_DAY = 24
const MINUTES_PER_HOUR = 60
// Band edges are compared to a tenth of an hour.
const BAND_PRECISION = 10
// Whole hours: the user's own day, unlike the app's 7 to 23, and their Mondays.
const SAVED_HOURS = { wake: 8, sleep: 22 } as const
const MONDAY_HOURS = { wake: 10, sleep: 20 } as const

type View = (typeof VIEWS)[number]
type Theme = (typeof THEMES)[number]

const REGION_NAMES: Readonly<Record<View, string>> = {
  day: 'Day calendar',
  '3day': '3-day calendar',
  week: 'Week calendar',
  month: 'Month calendar',
}
const DAY_COUNTS: Readonly<Record<Exclude<View, 'month'>, number>> = {
  day: 1,
  '3day': 3,
  week: DAYS_PER_WEEK,
}
const STEP_NOUNS: Readonly<Record<View, string>> = {
  day: 'day',
  '3day': '3 days',
  week: 'week',
  month: 'month',
}
const VIEW_LABELS: Readonly<Record<View, string>> = {
  day: 'Day',
  '3day': '3 days',
  week: 'Week',
  month: 'Month',
}

test.use({ timezoneId: E2E_TIMEZONE })

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedCalendarWeekChips()
})

/** `YYYY-MM-DD` of the seeded day (the browser and server both run in UTC). */
async function seededDay(): Promise<string> {
  return (await seededEventStart(SEEDED_TODAY_EVENT_TITLE)).toISOString().slice(0, 10)
}

/** `YYYY-MM-DD` `days` after another `YYYY-MM-DD`. */
function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/** A day of `day`'s month a week away, so it lies outside any Day, 3-day or Week range. */
function otherWeekInMonth(day: string): string {
  const later = addDays(day, DAYS_PER_WEEK)
  return later.slice(0, 7) === day.slice(0, 7) ? later : addDays(day, -DAYS_PER_WEEK)
}

/** The MiniMonth's name for a day: "Sunday, December 13, 2026". */
function miniMonthDayName(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

/** The Month grid's name for a day's number: "Sunday, December 13". */
function monthDayName(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

interface OpenOptions {
  readonly theme?: Theme
  /** `YYYY-MM-DD`; defaults to the seeded day. */
  readonly date?: string
}

/**
 * Opens `view` at a date on a clock fixed inside the seeded day and waits for
 * the client-only navigator and the view's grid.
 */
async function openView(page: Page, view: View, options: OpenOptions = {}): Promise<string> {
  const { theme } = options
  if (theme !== undefined) {
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  }
  const today = await seededDay()
  const date = options.date ?? today
  await page.clock.setFixedTime(new Date(`${today}T12:20:00Z`))
  await openAfterFirstLoad(page, `/calendar?view=${view}&date=${date}`)
  if (theme !== undefined) {
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  }
  await expect(titleButton(page)).toBeVisible()
  await expect(viewRegion(page, view)).toBeVisible()
  return date
}

function viewRegion(page: Page, view: View): Locator {
  return page.getByRole('region', { name: REGION_NAMES[view], exact: true })
}

/** The header title, which opens the month calendar popover. */
function titleButton(page: Page): Locator {
  return page.getByRole('button', { name: /^Choose date, / })
}

/** The navigator's header row: the parent of the Previous / Today / Next group. */
function headerRow(page: Page): Locator {
  return page.getByRole('button', { name: /^Previous / }).locator('xpath=../..')
}

/** The phone header's view menu trigger, named for the view it shows. */
function viewMenu(page: Page): Locator {
  return page.getByRole('button', { name: /^Calendar view, / })
}

/** Picks a view from the phone header's view menu. */
async function chooseView(page: Page, view: View): Promise<void> {
  await viewMenu(page).click()
  await page.getByRole('menuitemradio', { name: VIEW_LABELS[view], exact: true }).click()
  await expect(viewRegion(page, view)).toBeVisible()
}

/**
 * The phone header is ONE 44 px row (cybond-specs#18): the steps, Today, the
 * title, the view menu and Add sit inside it side by side, and the title's
 * text stays inside its button.
 */
async function expectOnePhoneRow(page: Page, label: string): Promise<void> {
  const header = await boxOf(headerRow(page), 'the header')
  expect(Math.round(header.height), `${label}: header height`).toBe(MIN_TAP_TARGET_PX)
  const parts = {
    steps: await boxOf(page.getByRole('button', { name: /^Previous / }).locator('..'), 'steps'),
    title: await boxOf(titleButton(page), 'the title'),
    view: await boxOf(viewMenu(page), 'the view menu'),
    add: await boxOf(page.getByRole('button', { name: 'Add', exact: true }), 'Add'),
  }
  const entries = Object.entries(parts)
  for (const [name, box] of entries) {
    expect(contains(header, box), `${label}: ${name} inside the header`).toBe(true)
    expect(box.x + box.width, `${label}: ${name} right edge`).toBeLessThanOrEqual(
      PHONE_VIEWPORT.width,
    )
  }
  for (const [i, [a, boxA]] of entries.entries()) {
    for (const [b, boxB] of entries.slice(i + 1)) {
      expect(overlaps(boxA, boxB), `${label}: ${a} vs ${b}`).toBe(false)
    }
  }
  const spill = await titleButton(page).evaluate((el) => [
    el.scrollHeight - el.clientHeight,
    el.scrollWidth - el.clientWidth,
  ])
  expect(spill, `${label}: title text spill`).toEqual([0, 0])
}

/** A column view's day header buttons (the header grid's children after the gutter). */
function dayHeaders(page: Page, view: Exclude<View, 'month'>): Locator {
  return viewRegion(page, view)
    .locator(':scope > .grid')
    .first()
    .locator(':scope > button')
    .filter({ visible: true })
}

async function expectNoSidewaysOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() =>
    [document.documentElement, document.querySelector('main')].map((el) =>
      el === null ? -1 : el.scrollWidth - el.clientWidth,
    ),
  )
  expect(overflow).toEqual([0, 0])
}

/** Inside the viewport's width and at least 44 px tall (and wide, unless `heightOnly`). */
async function expectTapTarget(target: Locator, label: string, heightOnly = false): Promise<void> {
  const box = await target.boundingBox()
  if (box === null) throw new Error(`${label} has no box`)
  expect(box.x, `${label} left edge`).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width, `${label} right edge`).toBeLessThanOrEqual(PHONE_VIEWPORT.width)
  expect(box.height, `${label} height`).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
  if (!heightOnly) expect(box.width, `${label} width`).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

/** Drags one touch point through CDP, so Chromium's own gesture handling sees it. */
async function touchDrag(
  page: Page,
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
): Promise<void> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
  for (let step = 1; step <= DRAG_STEPS; step++) {
    const x = from.x + ((to.x - from.x) * step) / DRAG_STEPS
    const y = from.y + ((to.y - from.y) * step) / DRAG_STEPS
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] })
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

/** Swipes horizontally across the middle of a column view's day header. */
async function swipeDayHeader(
  page: Page,
  view: Exclude<View, 'month'>,
  direction: 'left' | 'right',
): Promise<void> {
  const header = viewRegion(page, view).locator(':scope > .grid').first()
  const box = await header.boundingBox()
  if (box === null) throw new Error('the day header has no box')
  const y = box.y + box.height / 2
  const centre = box.x + box.width / 2
  const half = (direction === 'left' ? SWIPE_PX : -SWIPE_PX) / 2
  const from = { x: centre + half, y }
  // Right after a navigation, hit testing can still pass through the page (a
  // touch there lands on <html>); start the drag once a touch would reach the header.
  await expect
    .poll(() =>
      header.evaluate(
        (el, point) => el.contains(document.elementFromPoint(point.x, point.y)),
        from,
      ),
    )
    .toBe(true)
  await touchDrag(page, from, { x: centre - half, y })
}

/**
 * The box of `CalendarHeaderSkeleton` as the server draws it: measured on a
 * page whose script chunks never load, so React never hydrates; the inline
 * streaming scripts still swap the page's own server render in (with scripts
 * off entirely, both skeletons stay hidden).
 */
async function serverHeaderSkeleton(page: Page, url: string): Promise<Box> {
  const serverOnly = await page.context().newPage()
  await serverOnly.route('**/_next/static/**/*.js', (route) => route.abort())
  await serverOnly.goto(url)
  // Count and measure in ONE page evaluation, retried until it finds the
  // skeleton: a separate visible-count check and boundingBox() let the
  // streaming swap hide it in between (#724).
  let skeleton: Box | null = null
  try {
    await expect
      .poll(
        async () => {
          const seen = await serverOnly.evaluate(() => {
            const visible = [
              ...document.querySelectorAll('[data-testid="calendar-header-skeleton"]'),
            ].filter((el) => {
              const rect = el.getBoundingClientRect()
              return (
                rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden'
              )
            })
            const [only] = visible
            if (visible.length !== 1 || only === undefined)
              return { count: visible.length, box: null }
            const { x, y, width, height } = only.getBoundingClientRect()
            return { count: 1, box: { x, y, width, height } }
          })
          skeleton = seen.box
          return seen.count
        },
        { message: 'exactly one header skeleton is visible (received: the visible count)' },
      )
      .toBe(1)
  } finally {
    await serverOnly.close()
  }
  if (skeleton === null) throw new Error('the header skeleton has no box')
  return skeleton
}

interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

interface ButtonPaint {
  /** The button's own background colour. */
  readonly fill: string
  /** The width of the bar drawn along its foot. */
  readonly bar: string
}

async function paintOf(button: Locator): Promise<ButtonPaint> {
  return button.evaluate((el) => ({
    fill: getComputedStyle(el).backgroundColor,
    bar: getComputedStyle(el, '::after').borderBottomWidth,
  }))
}

async function boxOf(target: Locator, label: string): Promise<Box> {
  const box = await target.boundingBox()
  if (box === null) throw new Error(`${label} has no box`)
  return box
}

// Sub-pixel layout can put touching edges a fraction apart.
const EDGE_TOLERANCE_PX = 0.5

function overlaps(a: Box, b: Box): boolean {
  return (
    a.x + a.width > b.x + EDGE_TOLERANCE_PX &&
    b.x + b.width > a.x + EDGE_TOLERANCE_PX &&
    a.y + a.height > b.y + EDGE_TOLERANCE_PX &&
    b.y + b.height > a.y + EDGE_TOLERANCE_PX
  )
}

/** Joined buttons touch but never overlap, which would take a pixel off a 44px target. */
async function expectJoinedWithoutOverlap(group: Locator, label: string): Promise<void> {
  const boxes = await group
    .locator(':scope > button')
    .evaluateAll((buttons) => buttons.map((el) => el.getBoundingClientRect().toJSON() as Box))
  expect(boxes.length, `${label}: buttons`).toBeGreaterThan(1)
  for (const [i, box] of boxes.slice(1).entries()) {
    const before = boxes[i]!
    const gap = Math.abs(box.x - (before.x + before.width))
    expect(gap, `${label}: gap after button ${i + 1}`).toBeLessThan(EDGE_TOLERANCE_PX)
  }
}

function contains(outer: Box, inner: Box): boolean {
  return (
    inner.x >= outer.x - EDGE_TOLERANCE_PX &&
    inner.y >= outer.y - EDGE_TOLERANCE_PX &&
    inner.x + inner.width <= outer.x + outer.width + EDGE_TOLERANCE_PX &&
    inner.y + inner.height <= outer.y + outer.height + EDGE_TOLERANCE_PX
  )
}

async function expectUrlAt(page: Page, view: View, date: string): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`[?&]view=${view}(&|$)`))
  await expect(page).toHaveURL(new RegExp(`[?&]date=${date}(&|$)`))
}

test.describe('at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  for (const view of VIEWS) {
    for (const theme of THEMES) {
      test(`${view} fits, with 44px header targets and no axe violations, in the ${theme} theme`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await openView(page, view, { theme })
        if (view !== 'month') await expect(dayHeaders(page, view)).toHaveCount(DAY_COUNTS[view])

        await expectNoSidewaysOverflow(page)
        const noun = STEP_NOUNS[view]
        // One joined control; each step is a 44 px target both ways.
        const previous = page.getByRole('button', { name: `Previous ${noun}`, exact: true })
        await expectTapTarget(previous, 'Previous')
        await expectTapTarget(page.getByRole('button', { name: 'Today', exact: true }), 'Today')
        await expectTapTarget(
          page.getByRole('button', { name: `Next ${noun}`, exact: true }),
          'Next',
        )
        await expectJoinedWithoutOverlap(previous.locator('..'), 'the steps')
        await expectTapTarget(titleButton(page), 'the title')
        await expectTapTarget(viewMenu(page), 'the view menu')
        await expect(viewMenu(page)).toHaveAccessibleName(`Calendar view, ${VIEW_LABELS[view]}`)
        await expectTapTarget(page.getByRole('button', { name: 'Add', exact: true }), 'Add')
        // The desktop switcher and toolbar are gone: one header row, the grid under it.
        await expect(page.getByRole('radiogroup', { name: 'Calendar view' })).toHaveCount(0)
        await expect(page.getByRole('switch', { name: 'Show sleeping hours' })).toBeHidden()
        await expectOnePhoneRow(page, view)
        const grid = await boxOf(viewRegion(page, view), 'the grid')
        expect(grid.y, 'the grid top').toBeLessThanOrEqual(PHONE_GRID_TOP_MAX_PX)
        const header = await boxOf(headerRow(page), 'the header')
        expect(grid.y, 'the grid under the header').toBeGreaterThanOrEqual(header.y + header.height)
        // The month calendar is the title's popover; there is no side column.
        await expect(page.getByRole('complementary', { name: 'Mini calendar' })).toHaveCount(0)
        await expectNoAxeViolations(page)
      })
    }
  }

  // The server and hydration draw CalendarHeaderSkeleton; the real header must
  // take the same height, or the grid jumps when the navigator mounts. The
  // longest title ("Dec 31, 2026 – Jan 2, 2027") still fits the one row.
  for (const view of VIEWS) {
    test(`the ${view} header keeps the skeleton's height and one row, even with the longest title`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const url = `/calendar?view=${view}&date=${LONGEST_TITLE_DATE}`
      const skeleton = await serverHeaderSkeleton(page, url)

      await page.goto(url)
      await expect(titleButton(page)).toBeVisible()
      const header = await boxOf(headerRow(page), 'the header')

      expect(Math.round(header.height)).toBe(Math.round(skeleton.height))
      expect(Math.round(header.y)).toBe(Math.round(skeleton.y))
      await expectOnePhoneRow(page, view)
      await expectNoSidewaysOverflow(page)
    })
  }

  test('the view menu changes the view and the URL', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const date = await openView(page, '3day')

    await viewMenu(page).click()
    const menu = page.getByRole('menu')
    await expect(menu.getByRole('menuitemradio')).toHaveText(['Day', '3 days', 'Week', 'Month'])
    await expect(menu.getByRole('menuitemradio', { checked: true })).toHaveText('3 days')
    await menu.getByRole('menuitemradio', { name: 'Month', exact: true }).click()

    await expect(viewRegion(page, 'month')).toBeVisible()
    await expectUrlAt(page, 'month', date)
    await expect(viewMenu(page)).toHaveAccessibleName('Calendar view, Month')
  })

  test('the view menu works from the keyboard and hands focus back', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const date = await openView(page, '3day')
    const trigger = viewMenu(page)

    await trigger.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('menuitemradio', { name: 'Day', exact: true })).toBeFocused()
    // Radix moves focus a task after each arrow, so a second press sent at
    // once would start from the same item: wait for each move.
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('menuitemradio', { name: '3 days', exact: true })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('menuitemradio', { name: 'Week', exact: true })).toBeFocused()
    await page.keyboard.press('Enter')

    await expect(viewRegion(page, 'week')).toBeVisible()
    // Week keeps the day second, and its URL names the window's first day (#754).
    await expectUrlAt(page, 'week', addDays(date, -1))
    await expect(viewMenu(page)).toBeFocused()
  })

  test('the view menu shows and hides the sleeping hours', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, 'day')
    const sleep = page.getByRole('menuitemcheckbox', { name: 'Show sleeping hours' })
    const grid = viewRegion(page, 'day')
    const windowed = (await boxOf(grid, 'the grid')).height

    await viewMenu(page).click()
    await expect(sleep).toHaveAttribute('aria-checked', 'false')
    await expectTapTarget(sleep, 'Show sleeping hours', true)
    await sleep.click()

    // The whole day: the grid grows past the seeded window's hours.
    await expect.poll(async () => (await boxOf(grid, 'the grid')).height).toBeGreaterThan(windowed)
    await viewMenu(page).click()
    await expect(sleep).toHaveAttribute('aria-checked', 'true')
    await sleep.click()
    await expect.poll(async () => (await boxOf(grid, 'the grid')).height).toBe(windowed)
  })

  for (const theme of THEMES) {
    test(`the open view menu has no axe violations in the ${theme} theme`, async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openView(page, '3day', { theme })

      await viewMenu(page).click()

      await expect(page.getByRole('menu')).toBeVisible()
      await expectNoAxeViolations(page)
    })
  }

  // Owner ruling (cybond-specs#18): 3 days entered by any route are centred on
  // the day in focus, which stays the URL's date; leaving them keeps it.
  test('the view menu enters 3 days centred on the day and leaves on it', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const today = await seededDay()
    const focus = addDays(today, DAYS_PER_WEEK)
    await openView(page, 'day', { date: focus })

    await chooseView(page, '3day')
    await expectUrlAt(page, '3day', focus)
    await expect(dayHeaders(page, '3day')).toHaveText(
      [addDays(focus, -1), focus, addDays(focus, 1)].map(
        (day) => new RegExp(`\\b${Number(day.slice(-2))}$`),
      ),
    )

    await chooseView(page, 'day')
    await expectUrlAt(page, 'day', focus)
  })

  test('Next steps the 3-day range by three days', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const date = await openView(page, '3day')
    const before = await titleButton(page).textContent()

    await page.getByRole('button', { name: 'Next 3 days', exact: true }).click()

    await expectUrlAt(page, '3day', addDays(date, DAY_COUNTS['3day']))
    await expect(titleButton(page)).not.toHaveText(before ?? '')
    await expect(dayHeaders(page, '3day')).toHaveCount(DAY_COUNTS['3day'])
  })

  test('the title opens the month calendar from the keyboard', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, '3day')
    const trigger = titleButton(page)

    await trigger.focus()
    await page.keyboard.press('Enter')
    const picker = page.getByRole('dialog', { name: 'Choose date' })
    await expect(picker.getByRole('grid')).toBeVisible()
    // It fits the 375px phone, month and year selects included.
    const box = await boxOf(picker, 'the month calendar')
    expect(box.x, 'left edge').toBeGreaterThanOrEqual(0)
    expect(box.x + box.width, 'right edge').toBeLessThanOrEqual(page.viewportSize()!.width)
    await expect(picker.getByRole('combobox', { name: 'Month' })).toBeVisible()
    await expect(picker.getByRole('combobox', { name: 'Year' })).toBeVisible()
    await page.keyboard.press('Escape')

    await expect(picker).toBeHidden()
    await expect(trigger).toBeFocused()
  })

  for (const theme of THEMES) {
    test(`the open month calendar has no axe violations in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openView(page, '3day', { theme })

      await titleButton(page).click()

      await expect(
        page.getByRole('dialog', { name: 'Choose date' }).getByRole('grid'),
      ).toBeVisible()
      await expectNoAxeViolations(page)
    })
  }

  test('the Add menu opens from the keyboard and starts a new event', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, '3day')
    const add = page.getByRole('button', { name: 'Add', exact: true })
    await expectTapTarget(add, 'Add')

    await add.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('menuitem', { name: 'Event' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('menuitem', { name: 'Habit' })).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(page.getByRole('menuitem', { name: 'Event' })).toBeFocused()
    await page.keyboard.press('Enter')

    await expect(page.getByRole('dialog', { name: 'New event' })).toBeVisible()
  })

  test('closing the new event dialog returns focus to Add', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, '3day')
    const add = page.getByRole('button', { name: 'Add', exact: true })
    await add.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('menuitem', { name: 'Event' })).toBeFocused()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'New event' })
    await expect(dialog).toBeVisible()

    await page.keyboard.press('Escape')

    await expect(dialog).toBeHidden()
    await expect(add).toBeFocused()
  })
})

// Owner ruling: a phone opens on 3 days, "yesterday, today, and day after".
test.describe('the phone default at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  /** Opens `/calendar` with no view or date, on a clock inside the seeded day. */
  async function openDefault(page: Page, theme?: Theme): Promise<string> {
    if (theme !== undefined) {
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    }
    const today = await seededDay()
    await page.clock.setFixedTime(new Date(`${today}T12:20:00Z`))
    await openAfterFirstLoad(page, '/calendar')
    if (theme !== undefined) {
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    }
    await expect(viewRegion(page, '3day')).toBeVisible()
    return today
  }

  /** The day-of-month numbers that end each header, as the library prints them. */
  function headerDays(...days: readonly string[]): RegExp[] {
    return days.map((day) => new RegExp(`\\b${Number(day.slice(-2))}$`))
  }

  for (const theme of THEMES) {
    test(`opens 3 days on yesterday, today and tomorrow with no axe violations in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const today = await openDefault(page, theme)

      await expect(dayHeaders(page, '3day')).toHaveText(
        headerDays(addDays(today, -1), today, addDays(today, 1)),
      )
      await expect(viewMenu(page)).toHaveAccessibleName('Calendar view, 3 days')
      await expectNoSidewaysOverflow(page)
      await expectNoAxeViolations(page)
    })
  }

  test('Next and Previous step 3 days and Today re-centres on today', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const today = await openDefault(page)

    await page.getByRole('button', { name: 'Next 3 days', exact: true }).click()
    await expectUrlAt(page, '3day', addDays(today, 3))
    await expect(dayHeaders(page, '3day')).toHaveText(
      headerDays(addDays(today, 2), addDays(today, 3), addDays(today, 4)),
    )
    await page.getByRole('button', { name: 'Previous 3 days', exact: true }).click()
    await page.getByRole('button', { name: 'Previous 3 days', exact: true }).click()
    await expectUrlAt(page, '3day', addDays(today, -3))

    await page.getByRole('button', { name: 'Today', exact: true }).click()
    await expectUrlAt(page, '3day', today)
    await expect(dayHeaders(page, '3day')).toHaveText(
      headerDays(addDays(today, -1), today, addDays(today, 1)),
    )
  })

  // The reviewer's case: a date-only link (search, a session breadcrumb) once
  // made the date the FIRST of 3 days, so Day then opened the day after it.
  test('a date-only link opens 3 days around its date, and Day on that date', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const today = await seededDay()
    const date = addDays(today, DAYS_PER_WEEK)
    await page.clock.setFixedTime(new Date(`${today}T12:20:00Z`))
    await openAfterFirstLoad(page, `/calendar?date=${date}`)
    await expect(viewRegion(page, '3day')).toBeVisible()

    await expect(dayHeaders(page, '3day')).toHaveText(
      headerDays(addDays(date, -1), date, addDays(date, 1)),
    )
    await chooseView(page, 'day')
    await expectUrlAt(page, 'day', date)
    await expect(dayHeaders(page, 'day')).toHaveText(headerDays(date))
  })

  // Sun 1 Nov 2026: yesterday is in last week and last month, so a switch that
  // went by the 3 days' first day would open Day, Week and Month in the past.
  test('switching away opens Day, Week and Month on today, not yesterday', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const today = '2026-11-01'
    await page.clock.setFixedTime(new Date(`${today}T12:20:00Z`))
    await openAfterFirstLoad(page, '/calendar')
    await expect(viewRegion(page, '3day')).toBeVisible()
    const backToDefault = async (): Promise<void> => {
      await chooseView(page, '3day')
      await page.getByRole('button', { name: 'Today', exact: true }).click()
      await expectUrlAt(page, '3day', today)
    }

    await chooseView(page, 'day')
    await expectUrlAt(page, 'day', today)
    await expect(titleButton(page)).toHaveText('Sun, Nov 1, 2026')

    await backToDefault()
    await chooseView(page, 'week')
    // The rolling week (#754) runs from yesterday, across the month boundary,
    // and its URL names that first day.
    await expectUrlAt(page, 'week', addDays(today, -1))
    await expect(titleButton(page)).toHaveText('Oct 31 – Nov 6, 2026')
    await expect(dayHeaders(page, 'week').first()).toHaveText(headerDays(addDays(today, -1))[0]!)

    await backToDefault()
    await chooseView(page, 'month')
    await expectUrlAt(page, 'month', today)
    await expect(titleButton(page)).toHaveText('November 2026')
  })

  test('a retired ?view=4day link opens 3 days around its date', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const today = await seededDay()
    await page.clock.setFixedTime(new Date(`${today}T12:20:00Z`))
    await page.goto(`/calendar?view=4day&date=${today}`)

    await expect(viewRegion(page, '3day')).toBeVisible()
    await expect(dayHeaders(page, '3day')).toHaveText(
      headerDays(addDays(today, -1), today, addDays(today, 1)),
    )
  })
})

// Owner ruling (cybond-specs#18): Week by default on desktop, then the view
// the person last picked, remembered per device and apart for phone and
// desktop widths, so a phone-width pick never changes the desktop's.
test.describe('the remembered view', () => {
  /** Opens `/calendar` with no view or date and waits for `view`'s grid. */
  async function openPlain(page: Page, view: View): Promise<void> {
    await page.goto('/calendar')
    await expect(viewRegion(page, view)).toBeVisible()
    await expect(page).not.toHaveURL(/[?&]view=/)
  }

  /** Picks a view from the desktop header's switcher. */
  async function switchTo(page: Page, view: View): Promise<void> {
    await page
      .getByRole('radiogroup', { name: 'Calendar view' })
      .getByRole('radio', { name: VIEW_LABELS[view], exact: true })
      .click()
    await expect(viewRegion(page, view)).toBeVisible()
  }

  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date(`${await seededDay()}T12:20:00Z`))
  })

  test.describe('at 1280px', () => {
    test.use({ viewport: DESKTOP_VIEWPORT })

    test('opens on Week, then on the view last picked, which a phone width does not get', async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openPlain(page, 'week')
      await expect(page.getByRole('radio', { name: 'Week', exact: true })).toHaveAttribute(
        'aria-checked',
        'true',
      )

      await switchTo(page, 'day')
      await openPlain(page, 'day')

      await page.setViewportSize(PHONE_VIEWPORT)
      await openPlain(page, '3day')
      await expect(viewMenu(page)).toHaveAccessibleName('Calendar view, 3 days')
    })

    // Owner ruling (#246), "No, keep Month": only the view menu, the keys or
    // the switcher change the remembered view; opening a day from Month does not.
    test('drilling into a day from Month keeps Month remembered', async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const today = await seededDay()
      await openPlain(page, 'week')
      await switchTo(page, 'month')

      await viewRegion(page, 'month')
        .getByRole('button', { name: monthDayName(today), exact: true })
        .click()
      await expect(viewRegion(page, 'day')).toBeVisible()
      await expectUrlAt(page, 'day', today)

      await openPlain(page, 'month')
    })
  })

  test.describe('at 375px', () => {
    test.use({ viewport: PHONE_VIEWPORT })

    test('a phone remembers its own pick, which neither reaches a desktop width nor beats the URL', async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openPlain(page, '3day')

      await chooseView(page, 'month')
      await openPlain(page, 'month')

      await page.setViewportSize(DESKTOP_VIEWPORT)
      await openPlain(page, 'week')

      await page.setViewportSize(PHONE_VIEWPORT)
      await openPlain(page, 'month')
      await page.goto('/calendar?view=day')
      await expect(viewRegion(page, 'day')).toBeVisible()
    })
  })
})

test.describe('at 375px with touch', () => {
  test.use({ viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true })

  test('tapping a Month day opens it in Day view', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const date = await openView(page, 'month')

    await viewRegion(page, 'month')
      .getByRole('button', { name: monthDayName(date), exact: true })
      .tap()

    await expect(viewRegion(page, 'day')).toBeVisible()
    await expectUrlAt(page, 'day', date)
    await expect(dayHeaders(page, 'day')).toHaveCount(1)
    await expect(page.getByText(SEEDED_TODAY_EVENT_TITLE).first()).toBeVisible()
  })

  test('tapping a day in the title date picker moves the range there', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const date = await openView(page, '3day')
    const target = otherWeekInMonth(date)
    const trigger = titleButton(page)

    await trigger.tap()
    await page
      .getByRole('dialog', { name: 'Choose date' })
      .getByRole('button', { name: miniMonthDayName(target), exact: true })
      .tap()

    await expect(page.getByRole('dialog', { name: 'Choose date' })).toBeHidden()
    await expectUrlAt(page, '3day', target)
    const targetDate = Number(target.slice(-2))
    // The picked day is the middle of the 3.
    await expect(dayHeaders(page, '3day').nth(1)).toHaveText(new RegExp(`\\b${targetDate}$`))
    await expect(trigger).toBeFocused()
  })

  for (const view of ['day', '3day'] as const) {
    test(`a sideways swipe on the ${view} header steps the range both ways`, async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const date = await openView(page, view)
      const step = DAY_COUNTS[view]

      await swipeDayHeader(page, view, 'left')
      await expectUrlAt(page, view, addDays(date, step))

      await swipeDayHeader(page, view, 'right')
      await expectUrlAt(page, view, date)
      await expect(page.getByRole('dialog', { name: 'New event' })).toBeHidden()
    })
  }
})

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  for (const view of VIEWS) {
    for (const theme of THEMES) {
      test(`${view} takes the full width with no axe violations in the ${theme} theme`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await openView(page, view, { theme })
        if (view !== 'month') await expect(dayHeaders(page, view)).toHaveCount(DAY_COUNTS[view])

        await expectNoSidewaysOverflow(page)
        await expect(page.getByRole('complementary', { name: 'Mini calendar' })).toHaveCount(0)
        // The navigator drives the range: the library's own nav bar is hidden.
        await expect(
          viewRegion(page, view).getByRole('button', { name: /^(Previous|Next) / }),
        ).toHaveCount(0)
        await expectNoAxeViolations(page)
      })
    }
  }

  test('the Add button shows its word, so focus adds no tooltip', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, 'day')
    const add = page.getByRole('button', { name: 'Add', exact: true })
    const word = await add.getByText('Add', { exact: true }).boundingBox()
    expect(word?.width).toBeGreaterThan(20)

    // Next names itself on keyboard focus (proof tooltips open here); Add does not.
    await page.keyboard.press('Shift')
    await page
      .getByRole('button', { name: /^Next / })
      .first()
      .focus()
    await expect(page.getByRole('tooltip')).toBeVisible()
    await add.focus()
    await expect(add).toBeFocused()
    await expect(page.getByRole('tooltip')).toHaveCount(0)
  })

  test('Add is the header’s one accent fill; the view showing and a pressed Today take a bar', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, 'week', { theme: 'dark' })
    const add = page.getByRole('button', { name: 'Add', exact: true })
    const switcher = page.getByRole('radiogroup', { name: 'Calendar view' })
    const today = page.getByRole('button', { name: 'Today', exact: true })
    const next = page.getByRole('button', { name: /^Next / })

    await today.click()
    // Hovering a step paints the marked fill, never Add's accent; it also takes
    // the pointer off Today, whose fill is then its pressed one.
    await next.hover()
    // Both sides are read on every try: either colour may still be fading in.
    await expect
      .poll(async () => {
        const week = await paintOf(switcher.getByRole('radio', { name: 'Week' }))
        const month = await paintOf(switcher.getByRole('radio', { name: 'Month' }))
        const previous = await paintOf(page.getByRole('button', { name: /^Previous / }))
        const pressed = await paintOf(today)
        const hovered = await paintOf(next)
        const accent = (await paintOf(add)).fill
        return {
          weekBar: week.bar,
          todayBar: pressed.bar,
          plainBars: [month, previous].filter(({ bar }) => bar === MARK_BAR_WIDTH).length,
          sameFill: pressed.fill === week.fill && hovered.fill === week.fill,
          plainDiffers: month.fill !== week.fill && previous.fill !== pressed.fill,
          otherAccents: [week, month, previous, pressed, hovered].filter(
            ({ fill }) => fill === accent,
          ).length,
        }
      })
      .toEqual({
        weekBar: MARK_BAR_WIDTH,
        todayBar: MARK_BAR_WIDTH,
        plainBars: 0,
        sameFill: true,
        plainDiffers: true,
        otherAccents: 0,
      })
  })

  test('a day picked in the title month calendar moves the range there', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const date = await openView(page, 'day')
    const target = otherWeekInMonth(date)
    const before = await titleButton(page).textContent()

    await titleButton(page).click()
    await page
      .getByRole('dialog', { name: 'Choose date' })
      .getByRole('button', { name: miniMonthDayName(target), exact: true })
      .click()

    await expectUrlAt(page, 'day', target)
    await expect(titleButton(page)).not.toHaveText(before ?? '')
  })

  // cybond-specs#47: hovering the range opens the month calendar, whose month
  // and year are selects.
  test('hovering the title opens the month calendar with month and year selects', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, 'day')
    await titleButton(page).hover()
    const picker = page.getByRole('dialog', { name: 'Choose date' })
    await expect(picker).toBeVisible()
    await expect(picker.getByRole('combobox', { name: 'Month' })).toBeVisible()
    await expect(picker.getByRole('combobox', { name: 'Year' })).toBeVisible()
    await expect(picker.getByRole('button', { name: 'Previous month' })).toBeVisible()
    await page.mouse.move(0, 0)
    await expect(picker).toBeHidden()
  })

  test('the month select jumps the displayed month without moving the range', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, 'day')
    const before = await titleButton(page).textContent()
    await titleButton(page).click()
    const picker = page.getByRole('dialog', { name: 'Choose date' })
    const month = picker.getByRole('combobox', { name: 'Month' })
    const shown = await month.textContent()
    await month.click()
    await page
      .getByRole('option')
      .filter({ hasNotText: shown ?? '' })
      .first()
      .click()
    await expect(month).not.toHaveText(shown ?? '')
    await expect(titleButton(page)).toHaveText(before ?? '')
  })

  test('the d/x/w/m view keys, j/k steps and t switch the view and range', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    // A Week URL names its window's first day (#754): opened on yesterday, it
    // shows today second, and today is the day the other views open on.
    const start = await openView(page, 'week', { date: addDays(await seededDay(), -1) })
    const date = addDays(start, 1)

    await page.keyboard.press('d')
    await expect(viewRegion(page, 'day')).toBeVisible()
    await expectUrlAt(page, 'day', date)
    // Entering 3 days centres them on the day, which stays the URL's date.
    await page.keyboard.press('x')
    await expect(viewRegion(page, '3day')).toBeVisible()
    await expectUrlAt(page, '3day', date)
    await expect(dayHeaders(page, '3day')).toHaveText(
      [addDays(date, -1), date, addDays(date, 1)].map(
        (day) => new RegExp(`\\b${Number(day.slice(-2))}$`),
      ),
    )
    await page.keyboard.press('m')
    await expect(viewRegion(page, 'month')).toBeVisible()
    await expectUrlAt(page, 'month', date)
    await page.keyboard.press('w')
    await expect(viewRegion(page, 'week')).toBeVisible()
    await expectUrlAt(page, 'week', start)

    await page.keyboard.press('j')
    await expectUrlAt(page, 'week', addDays(start, DAYS_PER_WEEK))
    await page.keyboard.press('j')
    await page.keyboard.press('k')
    await expectUrlAt(page, 'week', addDays(start, DAYS_PER_WEEK))
    await page.keyboard.press('t')
    await expectUrlAt(page, 'week', start)
  })

  test('? opens the shortcut sheet, which has no axe violations', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const date = await openView(page, 'week')

    await page.keyboard.press('?')

    const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
    await expect(sheet).toBeVisible()
    await expect(sheet).toContainText('Month view')
    await expectNoAxeViolations(page)
    // A view key inside the open sheet is not a shortcut. (The modal sheet
    // hides the page from the accessibility tree, so the view is read after.)
    await page.keyboard.press('m')
    await page.keyboard.press('Escape')
    await expect(sheet).toBeHidden()
    await expect(viewRegion(page, 'week')).toBeVisible()
    await expectUrlAt(page, 'week', date)
  })

  test('/ opens the global search', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, 'week')

    await page.keyboard.press('/')

    const search = page.getByRole('combobox', { name: 'Global search' })
    await expect(search).toBeFocused()
    // The slash was the shortcut, not typed text.
    await expect(search).toHaveValue('')
  })

  test('choosing an event in search focuses that event', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const title = await freshPrefix('search-focus', 'dentist')
    const startAt = new Date()
    startAt.setHours(SEARCHED_HOUR, 0, 0, 0)
    await seedUserEvents([
      { title, startAt, endAt: new Date(startAt.getTime() + SEARCHED_LENGTH_MS) },
    ])
    try {
      await openView(page, 'week')

      await page.keyboard.press('/')
      await page.getByRole('combobox', { name: 'Global search' }).fill(title)
      await expect(page.getByRole('option', { name: title })).toBeVisible()
      await page.keyboard.press('Enter')

      await expect(page.getByRole('button', { name: new RegExp(`^${title}`) })).toBeFocused()
    } finally {
      await deleteEventsTitled(title)
    }
  })
})

test.describe('at 800px', () => {
  test.use({ viewport: TABLET_VIEWPORT })

  test('keeps a week grid of at least 640px (it scrolls sideways rather than squeezing)', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openView(page, 'week')

    await expect(dayHeaders(page, 'week')).toHaveCount(DAYS_PER_WEEK)
    const box = await viewRegion(page, 'week').boundingBox()
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(MIN_WEEK_GRID_PX)
  })
})

// The longest range crosses a year: it must stay readable beside 44 px steps.
for (const width of PHONE_WIDTHS) {
  test(`at ${width}px the cross-year 3-day title takes two lines inside 44px`, async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize({ width, height: PHONE_VIEWPORT.height })
    await openView(page, '3day', { date: LONGEST_TITLE_DATE })

    const title = titleButton(page)
    const box = await boxOf(title, 'the title')
    expect(Math.round(box.height), 'title height').toBe(MIN_TAP_TARGET_PX)
    const text = await title.evaluate((el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      // One rect per fragment: count the distinct line tops.
      const tops = [...range.getClientRects()]
        .filter((rect) => rect.width > 0 && rect.height < el.clientHeight)
        .map((rect) => Math.round(rect.top))
      return {
        lines: new Set(tops).size,
        spill: [el.scrollHeight - el.clientHeight, el.scrollWidth - el.clientWidth],
      }
    })
    expect(text.lines, 'title lines').toBeLessThanOrEqual(TITLE_MAX_LINES)
    expect(text.spill, 'title text spill').toEqual([0, 0])

    for (const name of ['Previous 3 days', 'Next 3 days', 'Today', 'Add']) {
      await expectTapTarget(page.getByRole('button', { name, exact: true }), name)
    }
    const group = await boxOf(page.getByRole('group', { name: 'Move the date' }), 'the steps')
    expect(Math.round(group.height), 'step control height').toBe(MIN_TAP_TARGET_PX)
    await expectNoSidewaysOverflow(page)
  })
}

// From md the app sidebar is expanded beside the calendar, so the header has
// far less room than the viewport suggests (cybond-specs#18 review: the title
// once wrapped to three lines between 768 and ~900 px). Since #803 the header
// is ONE row at every width: under a 43rem header (768-900 px beside the
// sidebar) the switcher and the sleeping-hours switch fold into the view menu;
// from 43rem (992 px up) they sit in the row, and from 53rem (1152 px up) Add
// spells its name beside its icon.
const HEADER_TIERS = [
  { width: 768, folded: true, addLabel: false },
  { width: 800, folded: true, addLabel: false },
  { width: 900, folded: true, addLabel: false },
  // 992 and 1152 put the header container at exactly 43rem and 53rem (256px
  // sidebar and 48px of gutters beside it).
  { width: 992, folded: false, addLabel: false },
  { width: 1024, folded: false, addLabel: false },
  { width: 1152, folded: false, addLabel: true },
  { width: 1280, folded: false, addLabel: true },
  { width: 1440, folded: false, addLabel: true },
] as const

for (const { width, folded, addLabel } of HEADER_TIERS) {
  test.describe(`at ${width}px with the sidebar expanded`, () => {
    test.use({ viewport: { width, height: TABLET_VIEWPORT.height } })

    test(`every view's header is one 44px row, the skeleton's, with nothing overlapping`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS * VIEWS.length)
      for (const view of VIEWS) {
        const url = `/calendar?view=${view}&date=${LONGEST_TITLE_DATE}`
        const skeleton = await serverHeaderSkeleton(page, url)
        await page.goto(url)
        await expect(titleButton(page)).toBeVisible()
        await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible()

        // From the title.
        const row = titleButton(page).locator('xpath=../..')
        const header = await boxOf(row, 'the header')
        expect(Math.round(header.height), `${view} header height`).toBe(MIN_TAP_TARGET_PX)
        expect(Math.round(header.height), `${view} skeleton height`).toBe(
          Math.round(skeleton.height),
        )
        expect(Math.round(header.y), `${view} header top`).toBe(Math.round(skeleton.y))

        const switcher = page.getByRole('radiogroup', { name: 'Calendar view' })
        const sleep = page.getByRole('switch', { name: 'Show sleeping hours' })
        if (folded) {
          await expect(switcher).toBeHidden()
          await expect(sleep).toBeHidden()
        } else {
          await expect(viewMenu(page)).toBeHidden()
          await expectJoinedWithoutOverlap(switcher, `${view}: the view switcher`)
        }
        await expectJoinedWithoutOverlap(
          row.getByRole('button', { name: /^Previous / }).locator('..'),
          `${view}: the steps`,
        )
        const add = page.getByRole('button', { name: 'Add', exact: true })
        await expect(add.getByText('Add')).toBeVisible({ visible: addLabel })
        const title = await boxOf(titleButton(page), 'the title')
        // The room the row leaves the title: a short title's own button is narrower.
        const slot = await boxOf(titleButton(page).locator('xpath=..'), 'the title slot')
        expect(slot.width, `${view}: title room`).toBeGreaterThanOrEqual(MIN_TITLE_WIDTH_PX)
        const parts: Record<string, Box> = {
          steps: await boxOf(
            row.getByRole('button', { name: /^Previous / }).locator('..'),
            'steps',
          ),
          title,
          ...(folded
            ? { viewMenu: await boxOf(viewMenu(page), 'the view menu') }
            : {
                switcher: await boxOf(switcher, 'switcher'),
                sleep: await boxOf(sleep.locator('..'), 'the sleeping-hours switch'),
              }),
          add: await boxOf(add, 'Add'),
        }
        const entries = Object.entries(parts)
        for (const [name, box] of entries) {
          expect(contains(header, box), `${view}: ${name} inside the header`).toBe(true)
        }
        for (const [i, [name, box]] of entries.entries()) {
          for (const [other, otherBox] of entries.slice(i + 1)) {
            expect(overlaps(box, otherBox), `${view}: ${name} vs ${other}`).toBe(false)
          }
        }
        // The title's text stays inside its 44 px button, two lines at most.
        const spill = await titleButton(page).evaluate((el) => [
          el.scrollHeight - el.clientHeight,
          el.scrollWidth - el.clientWidth,
        ])
        expect(spill, `${view}: title text spill`).toEqual([0, 0])
        expect(title.height, `${view}: title height`).toBe(MIN_TAP_TARGET_PX)
      }
    })
  })
}

// These write data, so each signs in as its own fresh user; the seeded user's
// hours and events, which the tests above measure, are never touched.
test.describe('saved data on the phone calendar at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  /** Swaps the fixture's seeded-user cookie for `userId`'s own session. */
  async function signInAs(
    context: BrowserContext,
    baseURL: string | undefined,
    userId: string,
  ): Promise<void> {
    const token = await createSession(userId)
    await context.addCookies([
      { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
    ])
  }

  /**
   * The hours the Day view's two sleeping-hours bands cover, measured against
   * the day column: [midnight to wake, bedtime to midnight] as [wake, bedtime].
   */
  async function bandHours(page: Page): Promise<number[]> {
    const column = viewRegion(page, 'day').locator('div:has(> [data-drag-cell])')
    return column.evaluate(
      (el, { hoursPerDay, precision }) => {
        const day = el.getBoundingClientRect()
        const [morning, night] = [...el.querySelectorAll('[data-testid="sleep-region"]')].map(
          (band) => band.getBoundingClientRect(),
        )
        if (morning === undefined || night === undefined) return []
        const hourAt = (y: number): number =>
          Math.round(((y - day.top) / day.height) * hoursPerDay * precision) / precision
        return [hourAt(morning.bottom), hourAt(night.top)]
      },
      { hoursPerDay: HOURS_PER_DAY, precision: BAND_PRECISION },
    )
  }

  test('a day override moves that day’s sleeping-hours band and not the next day’s', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    // Day overrides are keyed by weekday: "1" is Monday.
    const userId = await seedHoursUser({
      workingHoursStart: SAVED_HOURS.wake * MINUTES_PER_HOUR,
      workingHoursEnd: SAVED_HOURS.sleep * MINUTES_PER_HOUR,
      dayOverrides: {
        '1': {
          wake: MONDAY_HOURS.wake * MINUTES_PER_HOUR,
          sleep: MONDAY_HOURS.sleep * MINUTES_PER_HOUR,
        },
      },
    })
    try {
      await signInAs(context, baseURL, userId)
      await page.clock.setFixedTime(new Date(`${OVERRIDE_MONDAY}T12:20:00Z`))
      await openAfterFirstLoad(page, `/calendar?view=day&date=${OVERRIDE_MONDAY}`)
      await viewMenu(page).click()
      await page.getByRole('menuitemcheckbox', { name: 'Show sleeping hours' }).click()

      await expect.poll(() => bandHours(page)).toEqual([MONDAY_HOURS.wake, MONDAY_HOURS.sleep])

      await page.getByRole('button', { name: 'Next day', exact: true }).click()
      await expectUrlAt(page, 'day', addDays(OVERRIDE_MONDAY, 1))
      await expect.poll(() => bandHours(page)).toEqual([SAVED_HOURS.wake, SAVED_HOURS.sleep])
    } finally {
      await deleteUser(userId)
    }
  })

  test('a saved check-in strikes its event through on the Day view', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const { walk, read } = REFLECTION_EVENT_TITLES
    const user = await seedReflectionUser()
    try {
      await signInAs(context, baseURL, user.id)
      const start = (await eventsOfUser(user.id)).find((event) => event.id === user.walkId)?.startAt
      if (!start) throw new Error('the walk has no start')
      const url = `/calendar?view=day&date=${start.toISOString().slice(0, 10)}`
      const title = (name: string): Locator =>
        viewRegion(page, 'day').getByText(name, { exact: true })

      await openAfterFirstLoad(page, url)
      await expect(title(walk)).toHaveCSS('text-decoration-line', 'none')

      await page.goto('/check-in')
      await expandAnswers(page)
      await page
        .getByRole('radiogroup', { name: `Did you do it? ${walk}` })
        .getByRole('radio', { name: 'Did', exact: true })
        .click()
      await page.getByRole('button', { name: 'Save check-in' }).click()
      await expect(page.getByText('Saved.', { exact: true })).toBeVisible()

      await page.goto(url)
      await title(walk).scrollIntoViewIfNeeded()
      await expect(title(walk)).toBeInViewport({ ratio: 1 })
      await expect(title(walk)).toHaveCSS('text-decoration-line', 'line-through')
      // The event with no check-in is the control.
      await expect(title(read)).toHaveCSS('text-decoration-line', 'none')
    } finally {
      await deleteUser(user.id)
    }
  })
})
