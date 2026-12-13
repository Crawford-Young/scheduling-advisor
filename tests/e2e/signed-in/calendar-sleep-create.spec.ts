import type { CDPSession, Locator, Page, Response } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import {
  eventsTitled,
  freshPrefix,
  seedUserEvents,
  type StoredUserEvent,
} from '../support/database'

// #759 (owner ticket): with "Show sleeping hours" on, the shaded sleeping
// hours take a create like any other hour. A drag (desktop) or a held touch
// (phone, in Day and in 3 days) starting at 02:00 opens the create form at
// 02:00, and saving it stores the event there; an event already in the
// sleeping hours opens on a click and moves on a drag (#784). Happy-dom has no
// layout or pointer hit-testing, so whether a press reaches the hour cell or
// chip under the shading is measured here. Pinned to a zone that is not the
// server's UTC, with a clock installed at a fixed start, on days far past every
// other calendar spec's weeks, so no other chip sits at 02:00; each test works
// on its own day, so another test's event never takes the press.
const TIME_ZONE = 'America/New_York'
// Wed 15 Sep 2027, 10:00 in New York (EDT, UTC−4).
const WEDNESDAY_10AM_NEW_YORK = '2027-09-15T14:00:00Z'
// Desktop creates on Wed 15 Sep: Week puts the URL's date first, so it is the
// second column of the window from Tue 14.
const WEEK_START = '2027-09-14'
const WEEK_TARGET_COLUMN = 1
const DESKTOP_CREATED = ['2027-09-15T06:00:00.000Z', '2027-09-15T07:00:00.000Z'] as const
// The phone creates on Thu 16 Sep, in Day.
const PHONE_DAY = '2027-09-16'
const PHONE_CREATED = ['2027-09-16T06:00:00.000Z', '2027-09-16T07:00:00.000Z'] as const
// The phone's 3 days create on Sat 18 Sep, the middle day of Fri 17 – Sun 19.
const THREE_DAY_MIDDLE = '2027-09-18'
const THREE_DAY_TARGET_COLUMN = 1
const THREE_DAY_CREATED = ['2027-09-18T06:00:00.000Z', '2027-09-18T07:00:00.000Z'] as const
// The existing event: Mon 27 Sep 02:00–03:00 New York, the first day of the
// Week from Mon 27, moved an hour later to 03:00–04:00.
const EXISTING_WEEK_START = '2027-09-27'
const EXISTING_SEEDED = ['2027-09-27T06:00:00.000Z', '2027-09-27T07:00:00.000Z'] as const
const EXISTING_MOVED = ['2027-09-27T07:00:00.000Z', '2027-09-27T08:00:00.000Z'] as const
// A press this far into the chip from its left: clear of the hover-shrink strip on its right.
const CHIP_GRIP_INSET_PX = 12
const CREATE_HOUR = 2
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const PHONE_VIEWPORT = { width: 390, height: 844 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
// A first load on a cold route plus its refresh, inside COLD_ROUTE_TIMEOUT_MS.
const FIRST_LOAD_TIMEOUT_MS = 60_000
const SETTLE_TIMEOUT_MS = 10_000
const TITLE_SCOPE = 'E2E sleep create'
// A press this far below an hour row's top lands in its first quarter hour.
const ROW_TOP_INSET_PX = 2
// A release in the row's last quarter hour makes the event one hour long.
const ROW_LAST_QUARTER = 7 / 8
const DRAG_STEPS = 6
// Past the library's 250 ms touch hold that arms a create on Day and 3 days;
// the page clock runs it, never a real wait (#784).
const TOUCH_HOLD_MS = 400
// How far ahead of the page's own time its clock pauses before a touch hold.
const PAUSE_LEAD_MS = 1_000

test.use({ timezoneId: TIME_ZONE })

interface Point {
  readonly x: number
  readonly y: number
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

/**
 * Opens a calendar view with the page clock installed at a fixed start (time
 * then flows, so the page loads normally, until a touch hold pauses it) and
 * waits until its first load is at rest.
 */
async function openAtRest(page: Page, url: string, regionName: string): Promise<Locator> {
  await page.clock.install({ time: new Date(WEDNESDAY_10AM_NEW_YORK) })
  const [refresh] = await Promise.all([
    page.waitForResponse(isFirstLoadRefresh, { timeout: FIRST_LOAD_TIMEOUT_MS }),
    page.goto(url, { timeout: FIRST_LOAD_TIMEOUT_MS }),
  ])
  await refresh.finished()
  const region = page.getByRole('region', { name: regionName, exact: true })
  await expect(region).toBeVisible()
  // While a view transition runs the browser hit-tests every press to <html>.
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
  )
  return region
}

/** Hour row `hour` of day column `column`; with the sleeping hours shown, row 0 is 00:00. */
function hourCell(region: Locator, column: number, hour: number): Locator {
  return region
    .locator('div:has(> [data-drag-cell])')
    .nth(column)
    .locator(':scope > [data-drag-cell]')
    .nth(hour)
}

interface CreateTarget {
  /** Just inside the 02:00 row's top: its first quarter hour. */
  readonly press: Point
  /** In the same row's last quarter hour. */
  readonly release: Point
}

/**
 * Where a create at 02:00 starts and ends in a column, after checking that a
 * sleep band is drawn over that point: the press starts inside the shading.
 */
async function createTarget(region: Locator, column: number): Promise<CreateTarget> {
  const cell = hourCell(region, column, CREATE_HOUR)
  await cell.scrollIntoViewIfNeeded()
  const box = await cell.boundingBox()
  if (box === null) throw new Error('the 02:00 cell has no box')
  const press = { x: box.x + box.width / 2, y: box.y + ROW_TOP_INSET_PX }
  const release = { x: press.x, y: box.y + box.height * ROW_LAST_QUARTER }
  expect(await bandCovers(region, column, press), 'a sleep band covers the 02:00 press').toBe(true)
  return { press, release }
}

/**
 * A held touch from `press` down to `release`. The page clock pauses, the
 * touch starts, and the clock runs past the library's hold (no fixed wait);
 * time then flows again and the drag goes on once the grid shows the create
 * armed (its drag state: `select-none cursor-grabbing`).
 */
async function touchCreate(
  page: Page,
  region: Locator,
  { press, release }: CreateTarget,
): Promise<void> {
  const cdp: CDPSession = await page.context().newCDPSession(page)
  const pageNow = await page.evaluate(() => Date.now())
  await page.clock.pauseAt(pageNow + PAUSE_LEAD_MS)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [press] })
  await page.clock.runFor(TOUCH_HOLD_MS)
  await page.clock.resume()
  await expect(region.locator('.cursor-grabbing')).toHaveCount(1)
  for (let step = 1; step <= DRAG_STEPS; step++) {
    const y = press.y + ((release.y - press.y) * step) / DRAG_STEPS
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: press.x, y }],
    })
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

/** Turns "Show sleeping hours" on from a phone's view menu. */
async function showSleepOnPhone(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Calendar view, / }).click()
  const toggle = page.getByRole('menuitemcheckbox', { name: 'Show sleeping hours' })
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await toggle.click()
  await expect(toggle).toBeHidden()
}

/** Turns "Show sleeping hours" on from the desktop toolbar. */
async function showSleepOnDesktop(page: Page): Promise<void> {
  const toggle = page.getByRole('switch', { name: 'Show sleeping hours' })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A column view's chip for `title` (its name is the title, a space, then the start time). */
function chip(region: Locator, title: string): Locator {
  return region.getByRole('button', { name: new RegExp(`^${escapeRegExp(title)} \\d`) })
}

/** True when a sleep band in day column `column` is drawn over `point`. */
async function bandCovers(region: Locator, column: number, point: Point): Promise<boolean> {
  const bands = region
    .locator('div:has(> [data-drag-cell])')
    .nth(column)
    .getByTestId('sleep-region')
  return bands.evaluateAll(
    (els, at) =>
      els.some((el) => {
        const r = el.getBoundingClientRect()
        return at.x >= r.left && at.x <= r.right && at.y >= r.top && at.y <= r.bottom
      }),
    point,
  )
}

/** The create form opened at 02:00–03:00: named it and saved it. */
async function expectFormAtTwoAndSave(page: Page, title: string): Promise<void> {
  const form = page.getByRole('dialog', { name: 'New event' })
  await expect(form).toHaveCount(1)
  await expect(form.getByRole('spinbutton', { name: 'Start hour' })).toHaveAttribute(
    'aria-valuenow',
    String(CREATE_HOUR),
  )
  await expect(form.getByRole('spinbutton', { name: 'Start minute' })).toHaveAttribute(
    'aria-valuenow',
    '0',
  )
  await expect(form.getByRole('spinbutton', { name: 'End hour' })).toHaveAttribute(
    'aria-valuenow',
    String(CREATE_HOUR + 1),
  )
  await form.getByLabel('Event title').fill(title)
  await form.getByRole('button', { name: 'Create' }).click()
}

function instants(event: StoredUserEvent): [string | undefined, string | undefined] {
  return [event.startAt?.toISOString(), event.endAt?.toISOString()]
}

/** One event stored under `prefix`, at `created` (start and end instants). */
async function expectStoredAt(prefix: string, created: readonly [string, string]): Promise<void> {
  await expect
    .poll(async () => (await eventsTitled(prefix)).map(instants), { timeout: SETTLE_TIMEOUT_MS })
    .toEqual([created])
}

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('a drag at 02:00 in the sleeping hours opens the form at 02:00 and saves it there', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'desktop drag')
    const region = await openAtRest(page, `/calendar?view=week&date=${WEEK_START}`, 'Week calendar')

    await showSleepOnDesktop(page)

    const { press, release } = await createTarget(region, WEEK_TARGET_COLUMN)
    await page.mouse.move(press.x, press.y)
    await page.mouse.down()
    for (let step = 1; step <= DRAG_STEPS; step++) {
      await page.mouse.move(press.x, press.y + ((release.y - press.y) * step) / DRAG_STEPS)
    }
    await page.mouse.up()

    await expectFormAtTwoAndSave(page, prefix)
    await expectStoredAt(prefix, DESKTOP_CREATED)
  })

  test('an event in the sleeping hours opens on a click and moves on a drag', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'existing event')
    await seedUserEvents([
      {
        title: prefix,
        startAt: new Date(EXISTING_SEEDED[0]),
        endAt: new Date(EXISTING_SEEDED[1]),
      },
    ])
    const region = await openAtRest(
      page,
      `/calendar?view=week&date=${EXISTING_WEEK_START}`,
      'Week calendar',
    )
    await showSleepOnDesktop(page)

    const target = chip(region, prefix)
    await target.scrollIntoViewIfNeeded()
    const box = await target.boundingBox()
    if (box === null) throw new Error('the 02:00 chip has no box')
    const grip = { x: box.x + CHIP_GRIP_INSET_PX, y: box.y + box.height / 2 }
    expect(await bandCovers(region, 0, grip), 'a sleep band covers the chip').toBe(true)

    await page.mouse.click(grip.x, grip.y)
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)

    // One hour row down: the 03:00 row's top is the 02:00 row's bottom.
    const two = await hourCell(region, 0, CREATE_HOUR).boundingBox()
    if (two === null) throw new Error('the 02:00 cell has no box')
    await page.mouse.move(grip.x, grip.y)
    await page.mouse.down()
    for (let step = 1; step <= DRAG_STEPS; step++) {
      await page.mouse.move(grip.x, grip.y + (two.height * step) / DRAG_STEPS)
    }
    await page.mouse.up()

    await expectStoredAt(prefix, EXISTING_MOVED)
  })
})

test.describe('at 390px with touch', () => {
  test.use({ viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true })

  test('a held touch at 02:00 in the sleeping hours opens the form at 02:00 and saves it there', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'phone touch')
    const region = await openAtRest(page, `/calendar?view=day&date=${PHONE_DAY}`, 'Day calendar')

    await showSleepOnPhone(page)

    await touchCreate(page, region, await createTarget(region, 0))

    await expectFormAtTwoAndSave(page, prefix)
    await expectStoredAt(prefix, PHONE_CREATED)
  })

  test('a held touch at 02:00 in 3 days opens the form at 02:00 and saves it there', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'phone three days')
    const region = await openAtRest(
      page,
      `/calendar?view=3day&date=${THREE_DAY_MIDDLE}`,
      '3-day calendar',
    )
    await showSleepOnPhone(page)

    await touchCreate(page, region, await createTarget(region, THREE_DAY_TARGET_COLUMN))

    await expectFormAtTwoAndSave(page, prefix)
    await expectStoredAt(prefix, THREE_DAY_CREATED)
  })
})
