import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { seedCalendarWeekChips, seededEventStart } from '../support/database'
import { SEEDED_TODAY_EVENT_TITLE, SIGNED_IN_ENABLED } from '../support/e2e-config'

type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>

// Layout area 5 (company-ops#31 track 1b): below md the calendar shows three
// days at a time with a Days nav (ThreeDayWeekView hides the other columns with
// CSS), and the toolbar is one row with a single "+" Add menu. Happy-dom has no
// layout or media queries, so the column count and overflow are measured here.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const PHONE_DAYS = 3
const DESKTOP_DAYS = 7
const MIN_TAP_TARGET_PX = 44
const COLD_ROUTE_TIMEOUT_MS = 90_000
const WEDNESDAY = 3
const DRAG_STEPS = 8
// How far past the last shown column the pointer is released.
const PAST_LAST_COLUMN_PX = 6

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedCalendarWeekChips()
})

async function openCalendar(page: Page): Promise<void> {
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
 * Drags from the middle shown day's 1pm row (clear of the seeded chips) to
 * `toX` and releases. The time grid is the region's direct .grid holding the
 * drag cells; its first child is the hour gutter.
 */
async function dragCreateFromMiddleDay(
  page: Page,
  toX: (columns: { gutter: Box; last: Box }) => number,
): Promise<void> {
  const region = page.getByRole('region', { name: 'Week calendar' })
  const grid = region.locator(':scope > .grid').filter({ has: page.locator('[data-drag-cell]') })
  const columns = grid.locator(':scope > div').filter({ visible: true })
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
    const label = days.getByRole('paragraph')
    const before = await label.textContent()
    const firstBefore = await dayHeaders(page).first().textContent()

    await days.getByRole('button', { name: 'Next 3 days' }).click()

    await expect(label).not.toHaveText(before ?? '')
    await expect(dayHeaders(page)).toHaveCount(PHONE_DAYS)
    expect(await dayHeaders(page).first().textContent()).not.toBe(firstBefore)
  })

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
