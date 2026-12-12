import type { Locator, Page, Response } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { eventsTitled, freshPrefix, type StoredUserEvent } from '../support/database'

// #759 (owner ticket): with "Show sleeping hours" on, the shaded sleeping
// hours take a create like any other hour. A drag (desktop) or a held touch
// (phone) starting at 02:00 opens the create form at 02:00, and saving it
// stores the event there. Happy-dom has no layout or pointer hit-testing, so
// whether a press reaches the hour cell under the shading is measured here.
// Pinned to a zone that is not the server's UTC, with a fixed clock, on a day
// far past every other calendar spec's weeks, so no chip sits at 02:00; each
// test creates on its own day, so the other test's event never takes the press.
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
// Longer than the library's 250 ms touch hold that arms a create on Day.
const TOUCH_HOLD_MS = 400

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

/** Opens a calendar view at a fixed clock and waits until its first load is at rest. */
async function openAtRest(page: Page, url: string, regionName: string): Promise<Locator> {
  await page.clock.setFixedTime(new Date(WEDNESDAY_10AM_NEW_YORK))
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
  const bands = region
    .locator('div:has(> [data-drag-cell])')
    .nth(column)
    .getByTestId('sleep-region')
  const covering = await bands.evaluateAll(
    (els, point) =>
      els.some((el) => {
        const r = el.getBoundingClientRect()
        return point.x >= r.left && point.x <= r.right && point.y >= r.top && point.y <= r.bottom
      }),
    press,
  )
  expect(covering, 'a sleep band covers the 02:00 press').toBe(true)
  return { press, release }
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

/** One event stored under `prefix`, from 02:00 to 03:00 New York time on its day. */
async function expectStoredAtTwo(
  prefix: string,
  created: readonly [string, string],
): Promise<void> {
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

    const toggle = page.getByRole('switch', { name: 'Show sleeping hours' })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'true')

    const { press, release } = await createTarget(region, WEEK_TARGET_COLUMN)
    await page.mouse.move(press.x, press.y)
    await page.mouse.down()
    for (let step = 1; step <= DRAG_STEPS; step++) {
      await page.mouse.move(press.x, press.y + ((release.y - press.y) * step) / DRAG_STEPS)
    }
    await page.mouse.up()

    await expectFormAtTwoAndSave(page, prefix)
    await expectStoredAtTwo(prefix, DESKTOP_CREATED)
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

    await page.getByRole('button', { name: /^Calendar view, / }).click()
    const toggle = page.getByRole('menuitemcheckbox', { name: 'Show sleeping hours' })
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await toggle.click()
    await expect(toggle).toBeHidden()

    const { press, release } = await createTarget(region, 0)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [press] })
    await page.waitForTimeout(TOUCH_HOLD_MS)
    for (let step = 1; step <= DRAG_STEPS; step++) {
      const y = press.y + ((release.y - press.y) * step) / DRAG_STEPS
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: press.x, y }],
      })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

    await expectFormAtTwoAndSave(page, prefix)
    await expectStoredAtTwo(prefix, PHONE_CREATED)
  })
})
