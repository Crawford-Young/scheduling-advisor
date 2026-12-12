import type { Locator, Page, Response } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { readCalendarPrefs, seedFixedEvents, type FixedEventSeed } from '../support/database'
import { SEEDED_USER } from '../support/e2e-config'

// #761 (owner ticket): "Show sleeping hours" controls only whether the
// sleeping hours SHOW. Off, the grid runs from wake to bedtime (the seeded
// user's 09:00 and 17:00), an event inside the sleeping hours, Sleep included,
// does not stretch it, and an event crossing wake or bedtime is drawn cut at
// that edge: the library squares the cut edge and drops its resize strip. On,
// the whole day shows (calendar-sleep-create.spec.ts covers creating there).
// Happy-dom has no layout or Tailwind, so the window and the cut edges are
// measured here. Pinned to a zone that is not the server's UTC, with a fixed
// clock, on a week no other spec seeds; the fixtures are read-only under fixed
// ids, so parallel repeats share them.
const TIME_ZONE = 'America/New_York'
// Sat 13 Nov 2027, 10:00 in New York (EST, UTC−5).
const SATURDAY_10AM_NEW_YORK = '2027-11-13T15:00:00Z'
// Week puts the URL's date first: Fri 12 – Thu 18 Nov.
const WEEK_START = '2027-11-12'
const DAYS_PER_WEEK = 7
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
// A first load on a cold route plus its refresh, inside COLD_ROUTE_TIMEOUT_MS.
const FIRST_LOAD_TIMEOUT_MS = 60_000
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
// The seeded user's prefs row keeps the columns' defaults, 09:00 and 17:00,
// with no day overrides; the test checks that before it relies on them.
const WAKE_HOUR = 9
const BEDTIME_HOUR = 17
// A chip edge sits on its hour line to within this many pixels.
const EDGE_TOLERANCE_PX = 1.5

test.use({ timezoneId: TIME_ZONE })

// The fixtures, in New York time; each id is fixed so a rerun inserts nothing.
const SLEEP: FixedEventSeed = {
  id: '00000000-0000-4000-8000-000000761001',
  title: 'Sleep',
  // Fri 12 23:00 – Sat 13 07:00, wholly in the sleeping hours.
  startAt: new Date('2027-11-13T04:00:00Z'),
  endAt: new Date('2027-11-13T12:00:00Z'),
}
const NIGHT_FEED: FixedEventSeed = {
  id: '00000000-0000-4000-8000-000000761002',
  title: 'Night feed',
  // Sat 13 02:00 – 02:30, in the sleeping hours.
  startAt: new Date('2027-11-13T07:00:00Z'),
  endAt: new Date('2027-11-13T07:30:00Z'),
}
const EARLY_SWIM: FixedEventSeed = {
  id: '00000000-0000-4000-8000-000000761003',
  title: 'Early swim',
  // Sat 13 08:00 – 10:00: crosses wake, so it is cut at 09:00.
  startAt: new Date('2027-11-13T13:00:00Z'),
  endAt: new Date('2027-11-13T15:00:00Z'),
}
const MATINEE: FixedEventSeed = {
  id: '00000000-0000-4000-8000-000000761004',
  title: 'Matinee',
  // Sun 14 16:00 – 18:00: crosses bedtime, so it is cut at 17:00.
  startAt: new Date('2027-11-14T21:00:00Z'),
  endAt: new Date('2027-11-14T23:00:00Z'),
}
const TEAM_LUNCH: FixedEventSeed = {
  id: '00000000-0000-4000-8000-000000761005',
  title: 'Team lunch',
  // Sat 13 12:00 – 13:00, wholly awake: the uncut control.
  startAt: new Date('2027-11-13T17:00:00Z'),
  endAt: new Date('2027-11-13T18:00:00Z'),
}
const FIXTURES = [SLEEP, NIGHT_FEED, EARLY_SWIM, MATINEE, TEAM_LUNCH] as const

/** The gutter's label for an hour, as the library writes it in 12-hour time: "9am", "4pm". */
function hourLabel(hour: number): string {
  const twelve = hour % 12 || 12
  return `${twelve}${hour < 12 ? 'am' : 'pm'}`
}

/** The gutter labels from `first` to `last` hour, both included. */
function hourLabels(first: number, last: number): string[] {
  return Array.from({ length: last - first + 1 }, (_, i) => hourLabel(first + i))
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

async function openWeek(page: Page): Promise<Locator> {
  await seedFixedEvents(FIXTURES)
  await page.clock.setFixedTime(new Date(SATURDAY_10AM_NEW_YORK))
  const [refresh] = await Promise.all([
    page.waitForResponse(isFirstLoadRefresh, { timeout: FIRST_LOAD_TIMEOUT_MS }),
    page.goto(`/calendar?view=week&date=${WEEK_START}`, { timeout: FIRST_LOAD_TIMEOUT_MS }),
  ])
  await refresh.finished()
  const region = page.getByRole('region', { name: 'Week calendar', exact: true })
  await expect(region).toBeVisible()
  return region
}

/** The hour grid's day columns, each a stack of one drag cell per hour row. */
function dayColumns(region: Locator): Locator {
  return region.locator('div:has(> [data-drag-cell])')
}

/** The gutter's hour labels (the now label, a test id, is not one). */
function gutterLabels(region: Locator): Locator {
  return region
    .locator('.grid:has(> div > [data-drag-cell])')
    .locator(':scope > div')
    .first()
    .locator(':scope > div:not([data-testid])')
}

/** An event's chip: the library's root box around its popover trigger. */
function chip(region: Locator, event: FixedEventSeed): Locator {
  return region.getByRole('button', { name: new RegExp(`^${event.title}\\b`) }).locator('xpath=..')
}

/** The grid's hours: every column holds one row per hour, and the gutter names them. */
async function expectHours(region: Locator, first: number, last: number): Promise<void> {
  await expect(gutterLabels(region)).toHaveText(hourLabels(first, last))
  const rows = last - first + 1
  await expect(dayColumns(region)).toHaveCount(DAYS_PER_WEEK)
  for (let column = 0; column < DAYS_PER_WEEK; column++) {
    await expect(dayColumns(region).nth(column).locator(':scope > [data-drag-cell]')).toHaveCount(
      rows,
    )
  }
}

interface ChipEdges {
  readonly topRadius: string
  readonly bottomRadius: string
  readonly startStrip: boolean
  readonly endStrip: boolean
  readonly top: number
  readonly bottom: number
}

/** What the DOM exposes of a chip's ends: its corner radii, its resize strips, its box. */
async function chipEdges(target: Locator): Promise<ChipEdges> {
  return target.evaluate((root) => {
    const style = getComputedStyle(root)
    const shown = (edge: 'start' | 'end'): boolean => {
      const strip = root.querySelector<HTMLElement>(`[data-resize="${edge}"]`)
      return strip !== null && getComputedStyle(strip).display !== 'none'
    }
    const box = root.getBoundingClientRect()
    return {
      topRadius: style.borderTopLeftRadius,
      bottomRadius: style.borderBottomLeftRadius,
      startStrip: shown('start'),
      endStrip: shown('end'),
      top: box.top,
      bottom: box.bottom,
    }
  })
}

interface RowEdges {
  readonly top: number
  readonly bottom: number
}

/** The top and bottom y of hour row `row` (0 = the grid's first row) in a day column. */
async function rowEdges(region: Locator, column: number, row: number): Promise<RowEdges> {
  const box = await dayColumns(region)
    .nth(column)
    .locator(':scope > [data-drag-cell]')
    .nth(row)
    .boundingBox()
  if (box === null) throw new Error(`hour row ${row} of column ${column} has no box`)
  return { top: box.y, bottom: box.y + box.height }
}

/** A chip runs from row `first`'s top line down to row `last`'s bottom line. */
function expectSpansRows(edges: ChipEdges, first: RowEdges, last: RowEdges): void {
  expect(Math.abs(edges.top - first.top)).toBeLessThan(EDGE_TOLERANCE_PX)
  expect(Math.abs(edges.bottom - last.bottom)).toBeLessThan(EDGE_TOLERANCE_PX)
}

// Fri 12 is the window's first column, so Sat 13 is the second and Sun 14 the third.
const SATURDAY_COLUMN = 1
const SUNDAY_COLUMN = 2

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('hidden sleeping hours hold the grid to wake–bedtime and cut events at its edges', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefs = await readCalendarPrefs(SEEDED_USER.id)
    expect(prefs).toMatchObject({
      workingHoursStart: WAKE_HOUR * MINUTES_PER_HOUR,
      workingHoursEnd: BEDTIME_HOUR * MINUTES_PER_HOUR,
      dayOverrides: null,
    })
    const region = await openWeek(page)
    const toggle = page.getByRole('switch', { name: 'Show sleeping hours' })
    await expect(toggle).toHaveAttribute('aria-checked', 'false')

    // Wake (09:00) to bedtime (17:00): the first row is 9am, the last 4pm,
    // though Sleep and a night feed sit in the window's sleeping hours.
    await expectHours(region, WAKE_HOUR, BEDTIME_HOUR - 1)
    await expect(region.getByTestId('sleep-region')).toHaveCount(0)
    await expect(chip(region, SLEEP)).toHaveCount(0)
    await expect(chip(region, NIGHT_FEED)).toHaveCount(0)

    // Early swim (08:00–10:00) is cut at wake: square top with no resize
    // strip, from the grid's top line to 10:00; its bottom is whole.
    const swim = await chipEdges(chip(region, EARLY_SWIM))
    expect(swim).toMatchObject({ topRadius: '0px', startStrip: false, endStrip: true })
    expect(swim.bottomRadius).not.toBe('0px')
    const wakeRow = await rowEdges(region, SATURDAY_COLUMN, 0)
    expectSpansRows(swim, wakeRow, wakeRow)

    // Matinee (16:00–18:00) is cut at bedtime: square bottom, no end strip,
    // down to the grid's last line; its top is whole.
    const lastRow = BEDTIME_HOUR - WAKE_HOUR - 1
    const matinee = await chipEdges(chip(region, MATINEE))
    expect(matinee).toMatchObject({ bottomRadius: '0px', startStrip: true, endStrip: false })
    expect(matinee.topRadius).not.toBe('0px')
    const bedtimeRow = await rowEdges(region, SUNDAY_COLUMN, lastRow)
    expectSpansRows(matinee, bedtimeRow, bedtimeRow)

    // The uncut control: both corners round and both strips there.
    const lunch = await chipEdges(chip(region, TEAM_LUNCH))
    expect(lunch).toMatchObject({ startStrip: true, endStrip: true })
    expect(lunch.topRadius).not.toBe('0px')
    expect(lunch.bottomRadius).not.toBe('0px')

    // A cut event is still an event: a click opens its popover.
    await region.getByRole('button', { name: /^Early swim\b/ }).click()
    await expect(page.getByRole('dialog', { name: EARLY_SWIM.title })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: EARLY_SWIM.title })).toBeHidden()

    // Shown, the whole day is the grid: Sleep and the night feed draw, the
    // sleeping hours are shaded, and nothing is cut.
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    await expectHours(region, 0, HOURS_PER_DAY - 1)
    await expect(region.getByTestId('sleep-region').first()).toBeAttached()
    // Sleep crosses midnight, so it draws as two chips, one per day (#671).
    await expect(chip(region, SLEEP)).toHaveCount(2)
    await expect(chip(region, NIGHT_FEED)).toHaveCount(1)
    const wholeSwim = await chipEdges(chip(region, EARLY_SWIM))
    expect(wholeSwim).toMatchObject({ startStrip: true, endStrip: true })
    expect(wholeSwim.topRadius).not.toBe('0px')
    const wholeMatinee = await chipEdges(chip(region, MATINEE))
    expect(wholeMatinee.endStrip).toBe(true)

    // Hidden again, the window is wake–bedtime again.
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await expectHours(region, WAKE_HOUR, BEDTIME_HOUR - 1)
  })
})
