import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { seedCalendarWeekChips, seededEventStart } from '../support/database'
import { SEEDED_TODAY_EVENT_TITLE, SIGNED_IN_ENABLED } from '../support/e2e-config'

type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>

// Layout area 5 (company-ops#31 track 1b): below md the calendar shows three
// days at a time with a Days nav (ThreeDayWeekView hides the other columns with
// CSS), and the toolbar is one row with a single "+" Add menu. Happy-dom has no
// layout or media queries, so the column count and overflow are measured here.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const TABLET_VIEWPORT = { width: 800, height: 900 }
const MIN_WEEK_GRID_PX = 640
const PHONE_DAYS = 3
const DESKTOP_DAYS = 7
const MIN_TAP_TARGET_PX = 44
const COLD_ROUTE_TIMEOUT_MS = 90_000
const WEDNESDAY = 3
const DRAG_STEPS = 8
// How far past the last shown column the pointer is released.
const PAST_LAST_COLUMN_PX = 6
// The library gives an expanded day 3fr beside 1fr neighbours.
const EXPANDED_MIN_WIDTH_RATIO = 2
const DAYS_PER_WEEK = 7
const THEMES = ['light', 'dark'] as const
const SETTLE_TIMEOUT_MS = 10_000
// A touch drag down a day, and a swipe up the hour gutter, in px.
const TOUCH_DRAG_PX = 96
const GUTTER_SWIPE_PX = 200
// Where the gutter swipe starts: three quarters down the viewport.
const SWIPE_START_FRACTION = 0.75

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedCalendarWeekChips()
})

async function openCalendar(page: Page, theme?: (typeof THEMES)[number]): Promise<void> {
  if (theme !== undefined) {
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  }
  const seeded = await seededEventStart(SEEDED_TODAY_EVENT_TITLE)
  const day = seeded.toISOString().slice(0, 10)
  await page.clock.setFixedTime(new Date(`${day}T12:20:00Z`))
  await page.goto(`/calendar?week=${day}`)
  await expect(page.getByText(SEEDED_TODAY_EVENT_TITLE).first()).toBeVisible()
}

/** Opens the seeded week on its Wednesday, so the phone window is Wed–Fri. */
async function openOnWednesday(page: Page): Promise<void> {
  const seeded = await seededEventStart(SEEDED_TODAY_EVENT_TITLE)
  const wednesday = new Date(seeded)
  wednesday.setUTCDate(seeded.getUTCDate() - seeded.getUTCDay() + WEDNESDAY)
  await page.clock.setFixedTime(new Date(`${seeded.toISOString().slice(0, 10)}T12:20:00Z`))
  await page.goto(`/calendar?week=${wednesday.toISOString().slice(0, 10)}`)
  await expect(dayHeaders(page).first()).toContainText('Wed')
}

/**
 * The time grid: the region's direct .grid holding the drag cells. Its first
 * child is the hour gutter, then one column per day.
 */
function timeGrid(page: Page): Locator {
  return page
    .getByRole('region', { name: 'Week calendar' })
    .locator(':scope > .grid')
    .filter({ has: page.locator('[data-drag-cell]') })
}

/** The time grid's shown children: the gutter, then the shown day columns. */
function timeGridColumns(page: Page): Locator {
  return timeGrid(page).locator(':scope > div').filter({ visible: true })
}

/** How many times wider the second shown day is than the first. */
async function secondDayWidthRatio(days: Locator): Promise<number> {
  const [first, second] = await Promise.all([days.nth(0).boundingBox(), days.nth(1).boundingBox()])
  return (second?.width ?? 0) / (first?.width ?? 1)
}

/**
 * Drags from the middle shown day's 1pm row (clear of the seeded chips) to
 * `toX` and releases.
 */
async function dragCreateFromMiddleDay(
  page: Page,
  toX: (columns: { gutter: Box; last: Box }) => number,
): Promise<void> {
  const grid = timeGrid(page)
  const columns = timeGridColumns(page)
  await expect(columns).toHaveCount(PHONE_DAYS + 1)
  const onePm = grid
    .locator(':scope > div')
    .first()
    .getByText(/^(1pm|13:00)$/)
  await onePm.scrollIntoViewIfNeeded()
  const row = await onePm.boundingBox()
  const gutter = await columns.nth(0).boundingBox()
  const middle = await columns.nth(2).boundingBox()
  const last = await columns.nth(PHONE_DAYS).boundingBox()
  if (row === null || gutter === null || middle === null || last === null) {
    throw new Error('time grid has no box')
  }
  const y = row.y + row.height / 2
  await page.mouse.move(middle.x + middle.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(toX({ gutter, last }), y, { steps: DRAG_STEPS })
  await page.mouse.up()
}

/** The Days nav's range label, which opens the date picker. */
function datePickerTrigger(page: Page): Locator {
  return page
    .getByRole('navigation', { name: 'Days' })
    .getByRole('button', { name: /^Choose date / })
}

/**
 * A day of the seeded day's month in another week: a week later, or a week
 * earlier when that leaves the month (the picker opens on today's month).
 */
async function otherWeekInSeededMonth(): Promise<Date> {
  const seeded = await seededEventStart(SEEDED_TODAY_EVENT_TITLE)
  const later = new Date(seeded)
  later.setUTCDate(seeded.getUTCDate() + DAYS_PER_WEEK)
  if (later.getUTCMonth() === seeded.getUTCMonth()) return later
  const earlier = new Date(seeded)
  earlier.setUTCDate(seeded.getUTCDate() - DAYS_PER_WEEK)
  return earlier
}

/** The picker's button for a date, named like "Wednesday, December 16th, 2026". */
function pickerDay(page: Page, date: Date): Locator {
  const month = date.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
  const name = new RegExp(`\\b${month} ${date.getUTCDate()}(st|nd|rd|th), ${date.getUTCFullYear()}`)
  return page.getByRole('dialog').getByRole('button', { name })
}

/** `YYYY-MM-DD` of the Sunday starting a UTC date's week. */
function sundayOf(date: Date): string {
  const sunday = new Date(date)
  sunday.setUTCDate(date.getUTCDate() - date.getUTCDay())
  return sunday.toISOString().slice(0, 10)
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

/** The app shell's scroller: the calendar page scrolls inside <main>. */
async function mainScrollTop(page: Page): Promise<number> {
  return page.locator('main').evaluate((main) => main.scrollTop)
}

/** Shows all 24 hours, so the day is taller than the viewport and scrolls. */
async function showFullDay(page: Page): Promise<void> {
  await page.getByRole('switch', { name: 'Sleep mode' }).click()
  await expect(page.getByRole('switch', { name: 'Sleep mode' })).not.toBeChecked()
  await expect
    .poll(() => page.locator('main').evaluate((main) => main.scrollHeight - main.clientHeight))
    .toBeGreaterThan(GUTTER_SWIPE_PX)
}

/** The day header's day buttons (the header grid's children after the gutter). */
function dayHeaders(page: Page): Locator {
  return page
    .getByRole('region', { name: 'Week calendar' })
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

test.describe('at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('shows three days with an in-view Days nav and no sideways scroll', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)

    await expect(dayHeaders(page)).toHaveCount(PHONE_DAYS)
    await expectNoSidewaysOverflow(page)
    const days = page.getByRole('navigation', { name: 'Days' })
    for (const name of ['Previous 3 days', 'Next 3 days', 'Today']) {
      const box = await days.getByRole('button', { name }).boundingBox()
      if (box === null) throw new Error(`${name} has no box`)
      expect(box.x, `${name} left edge`).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width, `${name} right edge`).toBeLessThanOrEqual(PHONE_VIEWPORT.width)
      expect(box.height, `${name} height`).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
    }
    // The library's own week nav bar is replaced on phones.
    await expect(page.getByRole('button', { name: 'Next week' })).toBeHidden()
  })

  test('Next 3 days steps the window and stays on three days', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)
    const days = page.getByRole('navigation', { name: 'Days' })
    const label = datePickerTrigger(page)
    const before = await label.textContent()
    const firstBefore = await dayHeaders(page).first().textContent()

    await days.getByRole('button', { name: 'Next 3 days' }).click()

    await expect(label).not.toHaveText(before ?? '')
    await expect(dayHeaders(page)).toHaveCount(PHONE_DAYS)
    expect(await dayHeaders(page).first().textContent()).not.toBe(firstBefore)
  })

  test('the date label opens a date picker from the keyboard', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)
    const trigger = datePickerTrigger(page)
    const box = await trigger.boundingBox()
    if (box === null) throw new Error('the date label has no box')
    expect(box.height).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
    expect(box.width).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)

    await trigger.focus()
    await page.keyboard.press('Enter')
    const picker = page.getByRole('dialog')
    await expect(picker.getByRole('grid')).toBeVisible()
    await page.keyboard.press('Escape')

    await expect(picker).toBeHidden()
    await expect(trigger).toBeFocused()
  })

  for (const theme of THEMES) {
    test(`the open date picker has no axe violations in the ${theme} theme`, async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openCalendar(page, theme)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))

      await datePickerTrigger(page).click()

      await expect(page.getByRole('dialog').getByRole('grid')).toBeVisible()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }

  // Saturday 2 January 2027: the window is Thu 31 Dec - Sat 2 Jan and the
  // picker opens on January, so its selected day is an outside day.
  for (const theme of THEMES) {
    test(`a selected outside day in the picker has no axe violations in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.clock.setFixedTime(new Date('2027-01-02T12:00:00Z'))
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto('/calendar?week=2027-01-02')
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(datePickerTrigger(page)).toContainText('Dec 31 – Jan 2')

      await datePickerTrigger(page).click()

      const selected = page.locator('td[data-outside][aria-selected="true"]')
      await expect(selected).toHaveAttribute('data-day', '2026-12-31')
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }

  test('the Add menu opens from the keyboard and starts a new event', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)
    const add = page.getByRole('button', { name: 'Add' })
    const box = await add.boundingBox()
    if (box === null) throw new Error('Add has no box')
    expect(box.height).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
    expect(box.width).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)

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

  // The library maps a pointer over no day column to Sunday, which is hidden
  // in a Wed–Fri window; the shim keeps a drag on the shown days instead.
  test('a drag into the hour gutter stays on the shown days', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openOnWednesday(page)
    const [wed, thu] = await dayHeaders(page).allTextContents()

    await dragCreateFromMiddleDay(page, ({ gutter }) => gutter.x + gutter.width / 2)

    await expect(page.getByRole('dialog', { name: 'New event' })).toContainText(
      `Creates 2 events: ${wed}, ${thu}`,
    )
  })

  test('a drag past the last shown day stays on the shown days', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openOnWednesday(page)
    const [, thu, fri] = await dayHeaders(page).allTextContents()

    await dragCreateFromMiddleDay(page, ({ last }) => last.x + last.width + PAST_LAST_COLUMN_PX)

    await expect(page.getByRole('dialog', { name: 'New event' })).toContainText(
      `Creates 2 events: ${thu}, ${fri}`,
    )
  })

  test('expanding a shown day widens its column', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openOnWednesday(page)
    const headers = dayHeaders(page)

    await headers.nth(1).click()

    await expect(headers.nth(1)).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => secondDayWidthRatio(headers)).toBeGreaterThan(EXPANDED_MIN_WIDTH_RATIO)
    // The time grid's day columns (the ones holding drag cells) follow suit.
    const dayColumns = timeGridColumns(page).filter({ has: page.locator('[data-drag-cell]') })
    expect(await secondDayWidthRatio(dayColumns)).toBeGreaterThan(EXPANDED_MIN_WIDTH_RATIO)
    await expectNoSidewaysOverflow(page)
  })

  test('closing the new event dialog returns focus to Add', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)
    const add = page.getByRole('button', { name: 'Add' })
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

test.describe('at 375px with touch', () => {
  test.use({ viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true })

  test('tapping the date label picks a date in another week', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)
    const target = await otherWeekInSeededMonth()
    const trigger = datePickerTrigger(page)

    await trigger.tap()
    await pickerDay(page, target).tap()

    await expect(page.getByRole('dialog')).toBeHidden()
    await expect(page).toHaveURL(new RegExp(`[?&]week=${sundayOf(target)}`))
    await expect(dayHeaders(page)).toHaveCount(PHONE_DAYS)
    await expect(
      dayHeaders(page).filter({ hasText: new RegExp(`\\b${target.getUTCDate()}$`) }),
    ).toHaveCount(1)
    await expect(
      page.getByRole('region', { name: 'Week calendar' }).getByRole('button', { pressed: true }),
    ).toHaveCount(0)
    await expect(trigger).toBeFocused()
  })

  // Without touch-action on the drag cells, Chromium takes a vertical touch
  // drag as a scroll and cancels the pointer, so the library never creates.
  test('a touch drag down a day creates an event without scrolling', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)
    await showFullDay(page)
    const onePm = timeGrid(page)
      .locator(':scope > div')
      .first()
      .getByText(/^(1pm|13:00)$/)
    await onePm.scrollIntoViewIfNeeded()
    const row = await onePm.boundingBox()
    const middle = await timeGridColumns(page).nth(2).boundingBox()
    if (row === null || middle === null) throw new Error('time grid has no box')
    const before = await mainScrollTop(page)
    const x = middle.x + middle.width / 2
    const y = row.y + row.height / 2

    await touchDrag(page, { x, y }, { x, y: y + TOUCH_DRAG_PX })

    await expect(page.getByRole('dialog', { name: 'New event' })).toBeVisible()
    expect(await mainScrollTop(page)).toBe(before)
  })

  test('a touch swipe up the hour gutter still scrolls the day', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)
    await showFullDay(page)
    await page.locator('main').evaluate((main) => main.scrollTo({ top: 0 }))
    const gutter = await timeGridColumns(page).nth(0).boundingBox()
    if (gutter === null) throw new Error('hour gutter has no box')
    const x = gutter.x + gutter.width / 2
    const y = PHONE_VIEWPORT.height * SWIPE_START_FRACTION
    expect(y - GUTTER_SWIPE_PX).toBeGreaterThan(gutter.y)
    expect(y).toBeLessThan(gutter.y + gutter.height)

    await touchDrag(page, { x, y }, { x, y: y - GUTTER_SWIPE_PX })

    await expect.poll(() => mainScrollTop(page)).toBeGreaterThan(0)
    await expect(page.getByRole('dialog', { name: 'New event' })).toBeHidden()
  })
})

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('keeps the full week and the library week nav, with no Days nav', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)

    await expect(dayHeaders(page)).toHaveCount(DESKTOP_DAYS)
    await expectNoSidewaysOverflow(page)
    await expect(page.getByRole('navigation', { name: 'Days' })).toBeHidden()
    await expect(page.getByRole('button', { name: 'Next week' })).toBeVisible()
  })
})

test.describe('at 800px', () => {
  test.use({ viewport: TABLET_VIEWPORT })

  test('keeps a week grid of at least 640px (it scrolls sideways rather than squeezing)', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page)

    await expect(dayHeaders(page)).toHaveCount(DESKTOP_DAYS)
    const region = page.getByRole('region', { name: 'Week calendar' })
    const box = await region.boundingBox()
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(MIN_WEEK_GRID_PX)
  })
})
