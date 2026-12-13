import type { Locator, Page, Response } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import {
  eventsTitled,
  freshPrefix,
  seedUserEvents,
  type StoredUserEvent,
} from '../support/database'

// #805 (owner ticket): with "Show sleeping hours" on, an event already inside
// the sleeping hours opens, edits (title and time) and deletes like any other,
// in Day, 3 days and Week, at 1440 and 390 px, by pointer and by keyboard; a
// fixed one still asks first. Happy-dom has no layout or hit-testing, so
// whether the press reaches a chip under the shading is measured here. The
// seeded user keeps the columns' default hours (wake 09:00, bedtime 17:00), so
// 02:00 is deep in the sleeping hours. Pinned to a zone that is not the
// server's UTC; each test works on its own week, far past every other calendar
// spec's, in winter (EST all along, no DST change), so no other chip sits there.
const TIME_ZONE = 'America/New_York'
// Mon 6 Dec 2027; test N works on the day N weeks later (EST, UTC−5).
const FIRST_DAY_UTC = Date.UTC(2027, 11, 6)
const DAY_MS = 86_400_000
const DAYS_PER_WEEK = 7
const EST_OFFSET_HOURS = 5
const HOUR_MS = 3_600_000
// Seeded 02:00–03:00, edited to 03:00–04:00: both inside the sleeping hours.
const SEEDED_HOUR = 2
const EDITED_HOUR = 3
const DESKTOP_VIEWPORT = { width: 1440, height: 900 }
const PHONE_VIEWPORT = { width: 390, height: 844 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
// A first load on a cold route plus its refresh, inside COLD_ROUTE_TIMEOUT_MS.
const FIRST_LOAD_TIMEOUT_MS = 60_000
const SETTLE_TIMEOUT_MS = 10_000
const TITLE_SCOPE = 'E2E sleep edit'
// A press this far into the chip from its left: clear of the hover-shrink strip on its right.
const CHIP_GRIP_INSET_PX = 12

test.use({ timezoneId: TIME_ZONE })

type ColumnView = 'day' | '3day' | 'week'
type Input = 'pointer' | 'keyboard'

interface ViewCase {
  readonly view: ColumnView
  readonly region: string
}

const DAY_VIEW: ViewCase = { view: 'day', region: 'Day calendar' }
const WEEK_VIEW: ViewCase = { view: 'week', region: 'Week calendar' }
const VIEWS: readonly ViewCase[] = [DAY_VIEW, { view: '3day', region: '3-day calendar' }, WEEK_VIEW]
const INPUTS: readonly Input[] = ['pointer', 'keyboard']

interface Point {
  readonly x: number
  readonly y: number
}

interface TestDay {
  /** The event's local date, `YYYY-MM-DD`. */
  readonly date: string
  /** Its instant at `hour`:00 New York. */
  readonly at: (hour: number) => string
}

function testDay(index: number): TestDay {
  const day = FIRST_DAY_UTC + index * DAYS_PER_WEEK * DAY_MS
  return {
    date: new Date(day).toISOString().slice(0, 10),
    at: (hour) => new Date(day + (hour + EST_OFFSET_HOURS) * HOUR_MS).toISOString(),
  }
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

/** Opens a column view on `date` (Day shows it, 3 days centre it, Week starts on it) at rest. */
async function openAtRest(
  page: Page,
  view: ColumnView,
  date: string,
  regionName: string,
): Promise<Locator> {
  const [refresh] = await Promise.all([
    page.waitForResponse(isFirstLoadRefresh, { timeout: FIRST_LOAD_TIMEOUT_MS }),
    page.goto(`/calendar?view=${view}&date=${date}`, { timeout: FIRST_LOAD_TIMEOUT_MS }),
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

/** Turns "Show sleeping hours" on, from the toolbar's switch or the phone's view menu. */
async function showSleepingHours(page: Page, phone: boolean, input: Input): Promise<void> {
  if (!phone) {
    const toggle = page.getByRole('switch', { name: 'Show sleeping hours' })
    if (input === 'keyboard') await toggle.press('Space')
    else await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    return
  }
  const menu = page.getByRole('button', { name: /^Calendar view, / })
  if (input === 'keyboard') await menu.press('Enter')
  else await menu.click()
  const toggle = page.getByRole('menuitemcheckbox', { name: 'Show sleeping hours' })
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  if (input === 'keyboard') await toggle.press('Enter')
  else await toggle.click()
  await expect(toggle).toBeHidden()
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A column view's chip for `title` (its name is the title, a space, then the start time). */
function chip(region: Locator, title: string): Locator {
  return region.getByRole('button', { name: new RegExp(`^${escapeRegExp(title)} \\d`) })
}

/** True when a sleep band is drawn over `point`. */
async function bandCovers(region: Locator, point: Point): Promise<boolean> {
  return region.getByTestId('sleep-region').evaluateAll(
    (els, at) =>
      els.some((el) => {
        const r = el.getBoundingClientRect()
        return at.x >= r.left && at.x <= r.right && at.y >= r.top && at.y <= r.bottom
      }),
    point,
  )
}

/**
 * Opens `title`'s popover: a click (or a tap on a phone) inside the chip, under
 * the sleep band, or Enter on the focused chip.
 */
async function openPopover(
  page: Page,
  region: Locator,
  title: string,
  phone: boolean,
  input: Input,
): Promise<Locator> {
  const target = chip(region, title)
  await target.scrollIntoViewIfNeeded()
  const box = await target.boundingBox()
  if (box === null) throw new Error(`the chip "${title}" has no box`)
  const grip = { x: box.x + Math.min(CHIP_GRIP_INSET_PX, box.width / 2), y: box.y + box.height / 2 }
  expect(await bandCovers(region, grip), 'a sleep band covers the chip').toBe(true)
  if (input === 'keyboard') await target.press('Enter')
  else if (phone) await page.touchscreen.tap(grip.x, grip.y)
  else await page.mouse.click(grip.x, grip.y)
  const popover = page.getByRole('dialog', { name: title, exact: true })
  await expect(popover).toBeVisible()
  return popover
}

/** Presses a button by pointer, or by Enter once focused. */
async function press(button: Locator, input: Input): Promise<void> {
  if (input === 'keyboard') await button.press('Enter')
  else await button.click()
}

/** Types an hour into a time field and commits it (the field commits on blur). */
async function typeHour(field: Locator, hour: number): Promise<void> {
  await field.fill(String(hour))
  await field.press('Tab')
}

function snapshot(event: StoredUserEvent): [string, string | undefined, string | undefined] {
  return [event.title, event.startAt?.toISOString(), event.endAt?.toISOString()]
}

/** Every combination of view and input at one width, each on its own week. */
function editAndDeleteTests(phone: boolean, firstIndex: number): void {
  for (const [viewIndex, { view, region: regionName }] of VIEWS.entries()) {
    for (const [inputIndex, input] of INPUTS.entries()) {
      const index = firstIndex + viewIndex * INPUTS.length + inputIndex
      test(`${view}, ${input}: an event in the sleeping hours opens, edits and deletes`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        const day = testDay(index)
        const prefix = await freshPrefix(
          TITLE_SCOPE,
          `${phone ? 'phone' : 'desktop'} ${view} ${input}`,
        )
        const renamed = `${prefix} edited`
        await seedUserEvents([
          {
            title: prefix,
            startAt: new Date(day.at(SEEDED_HOUR)),
            endAt: new Date(day.at(SEEDED_HOUR + 1)),
          },
        ])
        const region = await openAtRest(page, view, day.date, regionName)
        await showSleepingHours(page, phone, input)

        // Edit: the popover's Edit opens the library's short form; its Save
        // opens the app's "Edit event" dialog, where the title and time change.
        const popover = await openPopover(page, region, prefix, phone, input)
        await press(popover.getByRole('button', { name: 'Edit', exact: true }), input)
        await press(popover.getByRole('button', { name: 'Save', exact: true }), input)
        const edit = page.getByRole('dialog', { name: 'Edit event' })
        await edit.getByLabel('Title').fill(renamed)
        await typeHour(edit.getByRole('spinbutton', { name: 'Start time hour' }), EDITED_HOUR)
        await typeHour(edit.getByRole('spinbutton', { name: 'End time hour' }), EDITED_HOUR + 1)
        await press(edit.getByRole('button', { name: 'Save', exact: true }), input)
        await expect(edit).toHaveCount(0)
        await expect
          .poll(async () => (await eventsTitled(prefix)).map(snapshot), {
            timeout: SETTLE_TIMEOUT_MS,
          })
          .toEqual([[renamed, day.at(EDITED_HOUR), day.at(EDITED_HOUR + 1)]])

        // Delete: the popover's Delete asks "Delete event" first.
        const again = await openPopover(page, region, renamed, phone, input)
        await press(again.getByRole('button', { name: 'Delete', exact: true }), input)
        const confirm = page.getByRole('alertdialog', { name: 'Delete event' })
        await press(confirm.getByRole('button', { name: 'Delete', exact: true }), input)
        await expect
          .poll(async () => (await eventsTitled(prefix)).length, { timeout: SETTLE_TIMEOUT_MS })
          .toBe(0)
        await expect(chip(region, renamed)).toHaveCount(0)
      })
    }
  }
}

function fixedQuestion(page: Page): Locator {
  return page.getByRole('alertdialog', { name: 'This is a fixed event' })
}

/**
 * A fixed event in the sleeping hours: Edit and Delete each ask "… anyway?"
 * first, Cancel changes nothing, and the edit dialog keeps its time read-only.
 */
function fixedTest(
  phone: boolean,
  index: number,
  { view, region: regionName }: ViewCase,
  input: Input,
): void {
  test(`${view}, ${input}: a fixed event in the sleeping hours asks before an edit and a delete`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const day = testDay(index)
    const prefix = await freshPrefix(TITLE_SCOPE, `${phone ? 'phone' : 'desktop'} fixed`)
    const renamed = `${prefix} edited`
    const seeded = [day.at(SEEDED_HOUR), day.at(SEEDED_HOUR + 1)] as const
    await seedUserEvents([
      { title: prefix, startAt: new Date(seeded[0]), endAt: new Date(seeded[1]), fixed: true },
    ])
    const stored = async (): Promise<unknown[]> =>
      (await eventsTitled(prefix)).map((e) => [...snapshot(e), e.fixed])
    const region = await openAtRest(page, view, day.date, regionName)
    await showSleepingHours(page, phone, input)

    // The short form's Save asks before the edit opens; Cancel opens nothing.
    let popover = await openPopover(page, region, prefix, phone, input)
    await press(popover.getByRole('button', { name: 'Edit', exact: true }), input)
    await press(popover.getByRole('button', { name: 'Save', exact: true }), input)
    await expect(fixedQuestion(page)).toContainText(`Edit "${prefix}" anyway?`)
    await press(fixedQuestion(page).getByRole('button', { name: 'Cancel' }), input)
    await expect(fixedQuestion(page)).toHaveCount(0)
    await expect(page.getByRole('dialog', { name: 'Edit event' })).toHaveCount(0)

    // "Edit anyway" opens the edit; the time stays read-only while Fixed is on.
    popover = await openPopover(page, region, prefix, phone, input)
    await press(popover.getByRole('button', { name: 'Edit', exact: true }), input)
    await press(popover.getByRole('button', { name: 'Save', exact: true }), input)
    await press(fixedQuestion(page).getByRole('button', { name: 'Edit anyway' }), input)
    const edit = page.getByRole('dialog', { name: 'Edit event' })
    await expect(edit.getByRole('spinbutton', { name: 'Start time hour' })).toBeDisabled()
    await edit.getByLabel('Title').fill(renamed)
    await press(edit.getByRole('button', { name: 'Save', exact: true }), input)
    await expect
      .poll(stored, { timeout: SETTLE_TIMEOUT_MS })
      .toEqual([[renamed, seeded[0], seeded[1], true]])

    // Delete asks first; Cancel keeps it, "Delete anyway" removes it (no second question).
    popover = await openPopover(page, region, renamed, phone, input)
    await press(popover.getByRole('button', { name: 'Delete', exact: true }), input)
    await expect(fixedQuestion(page)).toContainText(`Delete "${renamed}" anyway?`)
    await press(fixedQuestion(page).getByRole('button', { name: 'Cancel' }), input)
    await expect(fixedQuestion(page)).toHaveCount(0)
    await expect(chip(region, renamed)).toHaveCount(1)
    expect(await stored()).toEqual([[renamed, seeded[0], seeded[1], true]])

    popover = await openPopover(page, region, renamed, phone, input)
    await press(popover.getByRole('button', { name: 'Delete', exact: true }), input)
    await press(fixedQuestion(page).getByRole('button', { name: 'Delete anyway' }), input)
    await expect(page.getByRole('alertdialog', { name: 'Delete event' })).toHaveCount(0)
    await expect.poll(stored, { timeout: SETTLE_TIMEOUT_MS }).toEqual([])
  })
}

// Sleeping hours OFF (the default): the grid is cut to the wake-to-bedtime
// window, so a 02:00 event is not drawn; the day's "N while asleep" marker
// lists it, and its chip there opens the same popover.
const MARKER_OPEN_TIMEOUT_MS = 1500
const MARKER_NAME = /^\d+ while asleep before /

/** Opens the day's "N while asleep" marker and returns its list popover. */
async function openMarker(
  page: Page,
  region: Locator,
  input: Input,
  phone: boolean,
): Promise<Locator> {
  const marker = region.getByRole('button', { name: MARKER_NAME })
  await expect(marker).toBeVisible()
  const list = page.getByRole('dialog', { name: /, before / })
  // A press that lands before the marker hydrates does nothing, so press again
  // until it is open (never toggling it shut).
  await expect(async () => {
    if ((await marker.getAttribute('aria-expanded')) !== 'true') {
      if (input === 'keyboard') await marker.press('Enter')
      else if (phone) await marker.tap()
      else await marker.click()
    }
    await expect(list).toBeVisible({ timeout: MARKER_OPEN_TIMEOUT_MS })
  }).toPass({ timeout: SETTLE_TIMEOUT_MS })
  return list
}

/** From the marker's list, opens `title`'s own popover. */
async function openFromMarker(
  page: Page,
  region: Locator,
  title: string,
  phone: boolean,
  input: Input,
): Promise<Locator> {
  const list = await openMarker(page, region, input, phone)
  const listed = chip(list, title)
  if (input === 'keyboard') await listed.press('Enter')
  else if (phone) await listed.tap()
  else await listed.click()
  const popover = page.getByRole('dialog', { name: title, exact: true })
  await expect(popover).toBeVisible()
  return popover
}

/** Every combination of view and input at one width, each on its own week, hours hidden. */
function markerTests(phone: boolean, firstIndex: number): void {
  for (const [viewIndex, { view, region: regionName }] of VIEWS.entries()) {
    for (const [inputIndex, input] of INPUTS.entries()) {
      const index = firstIndex + viewIndex * INPUTS.length + inputIndex
      test(`${view}, ${input}: a hidden event opens from the marker, edits and deletes`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        const day = testDay(index)
        const prefix = await freshPrefix(
          `${TITLE_SCOPE} marker`,
          `${phone ? 'phone' : 'desktop'} ${view} ${input}`,
        )
        const renamed = `${prefix} edited`
        await seedUserEvents([
          {
            title: prefix,
            startAt: new Date(day.at(SEEDED_HOUR)),
            endAt: new Date(day.at(SEEDED_HOUR + 1)),
          },
        ])
        const region = await openAtRest(page, view, day.date, regionName)
        await expect(chip(region, prefix)).toHaveCount(0)

        const popover = await openFromMarker(page, region, prefix, phone, input)
        await press(popover.getByRole('button', { name: 'Edit', exact: true }), input)
        await press(popover.getByRole('button', { name: 'Save', exact: true }), input)
        const edit = page.getByRole('dialog', { name: 'Edit event' })
        await edit.getByLabel('Title').fill(renamed)
        await press(edit.getByRole('button', { name: 'Save', exact: true }), input)
        await expect(edit).toHaveCount(0)
        await expect
          .poll(async () => (await eventsTitled(prefix)).map(snapshot), {
            timeout: SETTLE_TIMEOUT_MS,
          })
          .toEqual([[renamed, day.at(SEEDED_HOUR), day.at(SEEDED_HOUR + 1)]])

        const again = await openFromMarker(page, region, renamed, phone, input)
        await press(again.getByRole('button', { name: 'Delete', exact: true }), input)
        const confirm = page.getByRole('alertdialog', { name: 'Delete event' })
        await press(confirm.getByRole('button', { name: 'Delete', exact: true }), input)
        await expect
          .poll(async () => (await eventsTitled(prefix)).length, { timeout: SETTLE_TIMEOUT_MS })
          .toBe(0)
        await expect(region.getByRole('button', { name: MARKER_NAME })).toHaveCount(0)
      })
    }
  }
}

/** A fixed hidden event: Edit and Delete from the marker each ask "… anyway?" first. */
function markerFixedTest(
  phone: boolean,
  index: number,
  { view, region: regionName }: ViewCase,
  input: Input,
): void {
  test(`${view}, ${input}: a fixed hidden event asks from the marker before an edit and a delete`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const day = testDay(index)
    const prefix = await freshPrefix(
      `${TITLE_SCOPE} marker`,
      `${phone ? 'phone' : 'desktop'} fixed`,
    )
    const renamed = `${prefix} edited`
    const seeded = [day.at(SEEDED_HOUR), day.at(SEEDED_HOUR + 1)] as const
    await seedUserEvents([
      { title: prefix, startAt: new Date(seeded[0]), endAt: new Date(seeded[1]), fixed: true },
    ])
    const stored = async (): Promise<unknown[]> =>
      (await eventsTitled(prefix)).map((e) => [...snapshot(e), e.fixed])
    const region = await openAtRest(page, view, day.date, regionName)

    let popover = await openFromMarker(page, region, prefix, phone, input)
    await press(popover.getByRole('button', { name: 'Edit', exact: true }), input)
    await press(popover.getByRole('button', { name: 'Save', exact: true }), input)
    await expect(fixedQuestion(page)).toContainText(`Edit "${prefix}" anyway?`)
    await press(fixedQuestion(page).getByRole('button', { name: 'Edit anyway' }), input)
    const edit = page.getByRole('dialog', { name: 'Edit event' })
    await edit.getByLabel('Title').fill(renamed)
    await press(edit.getByRole('button', { name: 'Save', exact: true }), input)
    await expect
      .poll(stored, { timeout: SETTLE_TIMEOUT_MS })
      .toEqual([[renamed, seeded[0], seeded[1], true]])

    popover = await openFromMarker(page, region, renamed, phone, input)
    await press(popover.getByRole('button', { name: 'Delete', exact: true }), input)
    await expect(fixedQuestion(page)).toContainText(`Delete "${renamed}" anyway?`)
    await press(fixedQuestion(page).getByRole('button', { name: 'Cancel' }), input)
    expect(await stored()).toEqual([[renamed, seeded[0], seeded[1], true]])

    popover = await openFromMarker(page, region, renamed, phone, input)
    await press(popover.getByRole('button', { name: 'Delete', exact: true }), input)
    await press(fixedQuestion(page).getByRole('button', { name: 'Delete anyway' }), input)
    await expect.poll(stored, { timeout: SETTLE_TIMEOUT_MS }).toEqual([])
  })
}

const COMBINATIONS = VIEWS.length * INPUTS.length
const MARKER_FIRST_INDEX = 4 * COMBINATIONS

test.describe('at 1440px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })
  editAndDeleteTests(false, 0)
  fixedTest(false, 2 * COMBINATIONS, WEEK_VIEW, 'pointer')
  markerTests(false, MARKER_FIRST_INDEX)
  markerFixedTest(false, MARKER_FIRST_INDEX + 2 * COMBINATIONS, WEEK_VIEW, 'pointer')
})

test.describe('at 390px with touch', () => {
  test.use({ viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true })
  editAndDeleteTests(true, COMBINATIONS)
  fixedTest(true, 2 * COMBINATIONS + 1, DAY_VIEW, 'keyboard')
  markerTests(true, MARKER_FIRST_INDEX + COMBINATIONS)
  markerFixedTest(true, MARKER_FIRST_INDEX + 2 * COMBINATIONS + 1, DAY_VIEW, 'keyboard')
})
