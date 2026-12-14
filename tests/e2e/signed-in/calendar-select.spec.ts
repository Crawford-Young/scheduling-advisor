import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import {
  eventsTitled,
  seededEventStart,
  seedUserEvents,
  type StoredUserEvent,
  freshPrefix,
} from '../support/database'
import { SEEDED_TODAY_EVENT_TITLE } from '../support/e2e-config'
import { recordServerActions } from '../support/server-actions'

// Drag-create, Repeat on, multi-select and the fixed-event question
// (cybond-specs#19). Happy-dom has no pointer layout, so the library's real
// gestures, the one-call batching, tap targets and axe are measured here.
// Every test works in its own week well past the seeded one, under its own
// title prefix, so parallel specs never see each other's rows.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const MIN_TAP_TARGET_PX = 44
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
// Every title this spec seeds starts with it.
const TITLE_SCOPE = 'E2E select'
const DAYS_PER_WEEK = 7
const DRAG_STEPS = 10
// A press this far in from a chip's left edge lands on its title.
const CHIP_GRIP_INSET_PX = 12
// Weeks after the seeded one: past every other calendar spec's range.
const FIRST_FREE_WEEK = 6
const THEMES = ['light', 'dark'] as const
// A held touch longer than the library's 500 ms long-press.
const LONG_PRESS_MS = 700
// Mid-morning UTC, inside the default 9-17 window.
const MORNING_HOUR_UTC = 10
const AFTERNOON_HOUR_UTC = 13

type Theme = (typeof THEMES)[number]
type ColumnView = 'week' | '3day'

const REGION_NAMES: Readonly<Record<ColumnView | 'month', string>> = {
  week: 'Week calendar',
  '3day': '3-day calendar',
  month: 'Month calendar',
}

/** Each test's week, as an offset from FIRST_FREE_WEEK, so no two tests share one. */
const WEEKS = {
  plainDrag: 0,
  shiftDrag: 1,
  repeatOn: 2,
  toolbar: 3,
  groupDrag: 4,
  fixedDecline: 5,
  fixedAccept: 6,
  escape: 7,
  month: 8,
  longPress: 9,
  shiftChipDrag: 10,
  shiftChipClick: 11,
  longPressRelease: 12,
  longPressTap: 13,
  monthLongPress: 14,
  // Four weeks: one per layout and theme (`axe + layout * themes + theme`).
  axe: 15,
  trackingDefaults: 19,
} as const

/** The Sunday (00:00 UTC) of the test's own week. */
async function sundayOf(week: number): Promise<number> {
  const seeded = await seededEventStart(SEEDED_TODAY_EVENT_TITLE)
  const day = Date.UTC(seeded.getUTCFullYear(), seeded.getUTCMonth(), seeded.getUTCDate())
  return day - seeded.getUTCDay() * DAY_MS + (FIRST_FREE_WEEK + week) * DAYS_PER_WEEK * DAY_MS
}

function isoDay(ms: number | Date): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function dayOf(event: StoredUserEvent): string {
  if (event.startAt === null) throw new Error(`${event.title} has no start`)
  return isoDay(event.startAt)
}

function startOf(event: StoredUserEvent): number {
  if (event.startAt === null) throw new Error(`${event.title} has no start`)
  return event.startAt.getTime()
}

interface OpenOptions {
  readonly theme?: Theme
  /** The page clock; defaults to 12:20 UTC on `date`. */
  readonly now?: number
}

async function openCalendar(
  page: Page,
  view: ColumnView | 'month',
  date: number,
  options: OpenOptions = {},
): Promise<Locator> {
  const { theme } = options
  if (theme !== undefined) {
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  }
  await page.clock.setFixedTime(new Date(options.now ?? date + 12 * HOUR_MS + 20 * 60_000))
  await page.goto(`/calendar?view=${view}&date=${isoDay(date)}`)
  if (theme !== undefined) {
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  }
  const region = page.getByRole('region', { name: REGION_NAMES[view], exact: true })
  await expect(region).toBeVisible()
  // The route's loading → page reveal is a view transition; while it runs the
  // browser hit-tests every press to <html>, so a drag or click lands nowhere.
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
  )
  return region
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * A column view's chip for `title`: its name is the title, a space, then the
 * start time ("<title> 10:00 , 10:00–10:30 AM", plus ", locked"/", selected").
 */
function chip(region: Locator, title: string): Locator {
  return region.getByRole('button', { name: new RegExp(`^${escapeRegExp(title)} \\d`) })
}

function toolbar(page: Page): Locator {
  return page.getByRole('toolbar', { name: 'Selected events' })
}

interface Point {
  readonly x: number
  readonly y: number
}

async function centreOf(target: Locator, label: string): Promise<Point> {
  const box = await target.boundingBox()
  if (box === null) throw new Error(`${label} has no box`)
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/**
 * Where a person grabs a chip: near its left edge, half-way down. On desktop
 * the chip's top 24px carry its quick-action cluster (Mark complete, lock, and
 * on hover Quick edit/delete), which spans a whole 1280px Week column, so a
 * press there hits the cluster; the hour-long seeded chips leave room below it.
 */
async function gripOf(target: Locator, label: string): Promise<Point> {
  const box = await target.boundingBox()
  if (box === null) throw new Error(`${label} has no box`)
  return { x: box.x + CHIP_GRIP_INSET_PX, y: box.y + box.height / 2 }
}

/** Ctrl/Cmd+clicks `title`'s chip where a person would. */
async function ctrlClickChip(region: Locator, title: string): Promise<void> {
  const target = chip(region, title)
  const box = await target.boundingBox()
  if (box === null) throw new Error(`${title} has no box`)
  await target.click({
    modifiers: ['ControlOrMeta'],
    position: { x: CHIP_GRIP_INSET_PX, y: box.height / 2 },
  })
}

/** The middle of hour row `hour` (0 = the grid's first) in day column `day`. */
async function cellCentre(region: Locator, day: number, hour: number): Promise<Point> {
  const column = region.locator('div:has(> [data-drag-cell])').nth(day)
  return centreOf(column.locator(':scope > [data-drag-cell]').nth(hour), `cell ${day}/${hour}`)
}

/** A mouse drag through the grid, with Shift held from press to release when asked. */
async function mouseDrag(page: Page, from: Point, to: Point, shift = false): Promise<void> {
  await page.mouse.move(from.x, from.y)
  if (shift) await page.keyboard.down('Shift')
  await page.mouse.down()
  for (let step = 1; step <= DRAG_STEPS; step++) {
    await page.mouse.move(
      from.x + ((to.x - from.x) * step) / DRAG_STEPS,
      from.y + ((to.y - from.y) * step) / DRAG_STEPS,
    )
  }
  await page.mouse.up()
  if (shift) await page.keyboard.up('Shift')
}

async function expectStored(prefix: string, count: number): Promise<StoredUserEvent[]> {
  await expect
    .poll(async () => (await eventsTitled(prefix)).length, { timeout: SETTLE_TIMEOUT_MS })
    .toBe(count)
  return eventsTitled(prefix)
}

async function expectNoSidewaysOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() =>
    [document.documentElement, document.querySelector('main')].map((el) =>
      el === null ? -1 : el.scrollWidth - el.clientWidth,
    ),
  )
  expect(overflow).toEqual([0, 0])
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

/**
 * Two hour-long events of the test's week, Monday morning and Tuesday
 * afternoon (UTC): tall enough to grab below the chip's cluster.
 */
async function seedPair(
  prefix: string,
  sunday: number,
  fixed: { readonly first?: boolean; readonly second?: boolean } = {},
): Promise<readonly [string, string]> {
  const first = `${prefix} one`
  const second = `${prefix} two`
  const monday = sunday + DAY_MS + MORNING_HOUR_UTC * HOUR_MS
  const tuesday = sunday + 2 * DAY_MS + AFTERNOON_HOUR_UTC * HOUR_MS
  await seedUserEvents([
    {
      title: first,
      startAt: new Date(monday),
      endAt: new Date(monday + HOUR_MS),
      fixed: fixed.first ?? false,
    },
    {
      title: second,
      startAt: new Date(tuesday),
      endAt: new Date(tuesday + HOUR_MS),
      fixed: fixed.second ?? false,
    },
  ])
  return [first, second]
}

/** Ctrl+clicks each chip and waits for the toolbar's count. */
async function selectChips(page: Page, region: Locator, titles: readonly string[]): Promise<void> {
  // A press can land while a post-mutation refresh re-renders the grid and drops the selection, so
  // a short count is retried from scratch rather than clicked on top of.
  await page.waitForLoadState('networkidle')
  await expect(async () => {
    const clear = toolbar(page).getByRole('button', { name: 'Clear' })
    if (await clear.isVisible()) await clear.click()
    for (const title of titles) {
      await ctrlClickChip(region, title)
    }
    await expect(toolbar(page)).toContainText(`${titles.length} selected`, { timeout: 1500 })
  }).toPass({ timeout: SETTLE_TIMEOUT_MS })
}

/** 1st, 2nd, 3rd, 4th, …, 11th-13th, 21st, … */
function ordinal(n: number): string {
  const teens = n % 100 >= 11 && n % 100 <= 13
  const suffix = teens ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${suffix}`
}

/** Picks `day` in the toolbar's Move to… date picker (named "Thursday, February 11th, 2027"). */
async function moveSelectionTo(page: Page, day: number): Promise<void> {
  await toolbar(page).getByRole('button', { name: 'Move to…' }).click()
  const date = new Date(day)
  const part = (options: Intl.DateTimeFormatOptions): string =>
    date.toLocaleDateString('en-US', { ...options, timeZone: 'UTC' })
  const label = `${part({ weekday: 'long' })}, ${part({ month: 'long' })} ${ordinal(date.getUTCDate())}, ${date.getUTCFullYear()}`
  await page.getByRole('dialog').getByRole('button', { name: label, exact: true }).click()
}

/** A chip's popover: a Radix dialog with its Edit action (it carries no accessible name). */
function popover(page: Page): Locator {
  return page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Edit' }) })
}

function fixedQuestion(page: Page): Locator {
  return page.getByRole('alertdialog', { name: /^(This is a fixed event|These are fixed events)$/ })
}

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('a plain drag across three days opens one create form and saves one event on its first day', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'plain drag')
    const sunday = await sundayOf(WEEKS.plainDrag)
    const region = await openCalendar(page, 'week', sunday)
    const calls = recordServerActions(page)

    await mouseDrag(page, await cellCentre(region, 1, 1), await cellCentre(region, 3, 2))
    const form = page.getByRole('dialog', { name: 'New event' })
    await expect(form).toHaveCount(1)
    await form.getByLabel('Event title').fill(prefix)
    await form.getByRole('button', { name: 'Create' }).click()

    const stored = await expectStored(prefix, 1)
    expect(stored.map(dayOf)).toEqual([isoDay(sunday + DAY_MS)])
    await expect(chip(region, prefix)).toHaveCount(1)
    expect(calls).toHaveLength(1)
  })

  // cybond-specs#26: the same start and length on each dragged day is one weekly series.
  test('a Shift drag across three days saves one series of three events in one call', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'shift drag')
    const sunday = await sundayOf(WEEKS.shiftDrag)
    const region = await openCalendar(page, 'week', sunday)
    const calls = recordServerActions(page)

    await mouseDrag(page, await cellCentre(region, 1, 1), await cellCentre(region, 3, 2), true)
    const form = page.getByRole('dialog', { name: 'New event' })
    await expect(form).toHaveCount(1)
    await form.getByLabel('Event title').fill(prefix)
    await form.getByRole('button', { name: 'Create' }).click()

    const stored = await expectStored(prefix, 3)
    expect(stored.map(dayOf)).toEqual([1, 2, 3].map((d) => isoDay(sunday + d * DAY_MS)))
    // Same time of day on each: three rows of ONE series.
    const times = stored.map((e) => startOf(e) % DAY_MS)
    expect(new Set(times).size).toBe(1)
    expect(new Set(stored.map((e) => e.id)).size).toBe(3)
    expect(new Set(stored.map((e) => e.seriesId)).size).toBe(1)
    expect(stored[0]?.seriesId).toEqual(expect.any(String))
    await expect(chip(region, prefix)).toHaveCount(3)
    // One createDaySeries call: weekly on Monday to Wednesday.
    expect(calls).toHaveLength(1)
    const [payload] = calls[0] as [{ readonly weekdays?: readonly number[] }]
    expect(payload.weekdays).toEqual([1, 2, 3])
  })

  // #798: a one-off is tracked only on request; a repeating event is a habit by default.
  test('a new one-off starts untracked and a new repeating event starts tracked', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openCalendar(page, 'week', await sundayOf(WEEKS.trackingDefaults))

    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Event' }).click()
    const dialog = page.getByRole('dialog', { name: 'New event' })
    await expect(dialog.getByRole('combobox', { name: 'Repeat' })).toHaveText('Does not repeat')
    await expect(dialog.getByRole('switch', { name: 'Track this event' })).not.toBeChecked()
    await expect(dialog.getByLabel('Weekly target')).toHaveCount(0)

    await dialog.getByRole('combobox', { name: 'Repeat' }).click()
    await page.getByRole('option', { name: 'Weekly' }).click()
    await expect(dialog.getByRole('switch', { name: 'Track as a habit' })).toBeChecked()
    await expect(dialog.getByLabel('Weekly target')).toBeVisible()
  })

  // cybond-specs#26: the library turns a Shift press on a chip into a silent
  // "recurrence select" that drew copies tied to the first event; the app makes
  // that press a plain one, so a Shift drag on an event is an ordinary move.
  test('a Shift drag on an existing event moves it, with no copies', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'shift chip drag')
    const sunday = await sundayOf(WEEKS.shiftChipDrag)
    const [first] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, 'week', sunday)
    const before = await expectStored(prefix, 2)
    await page.waitForLoadState('networkidle')
    const calls = recordServerActions(page)

    // Two columns right: Monday → Wednesday, at the same time.
    const from = await gripOf(chip(region, first), first)
    const monday = await cellCentre(region, 1, 1)
    const wednesday = await cellCentre(region, 3, 1)
    await mouseDrag(page, from, { x: from.x + (wednesday.x - monday.x), y: from.y }, true)

    // Still two rows: the dragged one two days later, the other untouched.
    const startsByTitle = async (): Promise<Record<string, number>> =>
      Object.fromEntries((await eventsTitled(prefix)).map((e) => [e.title, startOf(e)]))
    await expect
      .poll(startsByTitle)
      .toEqual(
        Object.fromEntries(
          before.map((e) => [e.title, startOf(e) + (e.title === first ? 2 * DAY_MS : 0)]),
        ),
      )
    expect(await eventsTitled(prefix)).toHaveLength(2)
    await expect(page.getByRole('dialog', { name: 'Edit event' })).toHaveCount(0)
    await page.waitForLoadState('networkidle')
    await expect(chip(region, first)).toHaveCount(1)
    expect(calls).toHaveLength(1)
    const [payload] = calls[0] as [{ readonly moves?: readonly unknown[] }]
    expect(payload.moves).toHaveLength(1)
  })

  test('a Shift click on an event opens its popover and changes nothing', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'shift chip click')
    const sunday = await sundayOf(WEEKS.shiftChipClick)
    const [first] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, 'week', sunday)
    await expectStored(prefix, 2)
    await page.waitForLoadState('networkidle')
    const calls = recordServerActions(page)

    const box = await chip(region, first).boundingBox()
    if (box === null) throw new Error(`${first} has no box`)
    await chip(region, first).click({
      modifiers: ['Shift'],
      position: { x: CHIP_GRIP_INSET_PX, y: box.height / 2 },
    })

    // The chip's popover (Radix: role dialog, with its Edit action); never the edit form.
    await expect(page.getByRole('dialog').getByRole('button', { name: 'Edit' })).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Edit event' })).toHaveCount(0)
    await expect(chip(region, first)).toHaveCount(1)
    expect(calls).toHaveLength(0)
  })

  test('Ctrl+click selects two events; Move to…, Edit and Delete each make one call', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'toolbar')
    const sunday = await sundayOf(WEEKS.toolbar)
    const [first, second] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, 'week', sunday)
    const before = await expectStored(prefix, 2)
    const calls = recordServerActions(page)

    // Move to…: the earliest (Monday) lands on Thursday; both shift three days.
    await selectChips(page, region, [first, second])
    await moveSelectionTo(page, sunday + 4 * DAY_MS)
    await expect(toolbar(page)).toBeHidden()
    await expect
      .poll(async () => (await eventsTitled(prefix)).map(startOf))
      .toEqual(before.map((e) => startOf(e) + 3 * DAY_MS))
    expect(calls).toHaveLength(1)

    // Edit…: Color only; every other field stays on Keep.
    await expect(chip(region, first)).toBeVisible()
    await selectChips(page, region, [first, second])
    await toolbar(page).getByRole('button', { name: 'Edit…' }).click()
    const edit = page.getByRole('dialog', { name: 'Edit 2 events' })
    await edit.getByRole('combobox', { name: 'Color' }).click()
    await page.getByRole('option', { name: 'Green', exact: true }).click()
    await edit.getByRole('button', { name: 'Save' }).click()
    await expect(edit).toBeHidden()
    await expect(toolbar(page)).toBeHidden()
    await expect
      .poll(async () => (await eventsTitled(prefix)).map((e) => e.color))
      .toEqual(['green', 'green'])
    expect(calls).toHaveLength(2)

    // Delete: asked once for the pair.
    await selectChips(page, region, [first, second])
    await toolbar(page).getByRole('button', { name: 'Delete' }).click()
    const confirm = page.getByRole('alertdialog', { name: 'Delete 2 events?' })
    await confirm.getByRole('button', { name: 'Delete' }).click()
    await expectStored(prefix, 0)
    await expect(chip(region, first)).toHaveCount(0)
    await expect(chip(region, second)).toHaveCount(0)
    expect(calls).toHaveLength(3)
  })

  test('dragging one of two selected events moves both in one call', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'group drag')
    const sunday = await sundayOf(WEEKS.groupDrag)
    const [first, second] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, 'week', sunday)
    const before = await expectStored(prefix, 2)
    await selectChips(page, region, [first, second])
    const calls = recordServerActions(page)

    // One column right: Monday → Tuesday, at the same time.
    const from = await gripOf(chip(region, first), first)
    const monday = await cellCentre(region, 1, 1)
    const tuesday = await cellCentre(region, 2, 1)
    await mouseDrag(page, from, { x: from.x + (tuesday.x - monday.x), y: from.y })

    await expect
      .poll(async () => (await eventsTitled(prefix)).map(startOf))
      .toEqual(before.map((e) => startOf(e) + DAY_MS))
    expect(calls).toHaveLength(1)
    const [payload] = calls[0] as [{ readonly moves?: readonly unknown[] }]
    expect(payload.moves).toHaveLength(2)
  })

  test('declining the fixed question leaves a fixed event as it was', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'fixed decline')
    const sunday = await sundayOf(WEEKS.fixedDecline)
    const [fixed, other] = await seedPair(prefix, sunday, { first: true })
    const region = await openCalendar(page, 'week', sunday)
    const before = await expectStored(prefix, 2)
    const calls = recordServerActions(page)

    // A drag of the fixed chip asks first; Cancel puts it back.
    const from = await gripOf(chip(region, fixed), fixed)
    const monday = await cellCentre(region, 1, 1)
    const wednesday = await cellCentre(region, 3, 1)
    await mouseDrag(page, from, { x: from.x + (wednesday.x - monday.x), y: from.y })
    await expect(fixedQuestion(page)).toContainText(`Move "${fixed}" anyway?`)
    await fixedQuestion(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(fixedQuestion(page)).toBeHidden()

    // The toolbar asks before Move to…, Edit and Delete; Cancel each time.
    await selectChips(page, region, [fixed, other])
    await moveSelectionTo(page, sunday + 5 * DAY_MS)
    // The bulk action covers the whole selection, so the question says so.
    await expect(fixedQuestion(page)).toContainText(`Move 2 events, including fixed "${fixed}"?`)
    await fixedQuestion(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(toolbar(page)).toContainText('2 selected')

    await toolbar(page).getByRole('button', { name: 'Edit…' }).click()
    const edit = page.getByRole('dialog', { name: 'Edit 2 events' })
    await edit.getByRole('combobox', { name: 'Color' }).click()
    await page.getByRole('option', { name: 'Red', exact: true }).click()
    await edit.getByRole('button', { name: 'Save' }).click()
    await expect(fixedQuestion(page)).toContainText(`Edit 2 events, including fixed "${fixed}"?`)
    await fixedQuestion(page).getByRole('button', { name: 'Cancel' }).click()

    await toolbar(page).getByRole('button', { name: 'Delete' }).click()
    await expect(fixedQuestion(page)).toContainText(`Delete 2 events, including fixed "${fixed}"?`)
    await fixedQuestion(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(toolbar(page)).toContainText('2 selected')

    expect(calls).toHaveLength(0)
    expect(await eventsTitled(prefix)).toEqual(before)
    await expect(chip(region, fixed)).toBeVisible()
  })

  test('accepting the fixed question moves, edits and deletes a fixed event', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'fixed accept')
    const sunday = await sundayOf(WEEKS.fixedAccept)
    const [fixed, other] = await seedPair(prefix, sunday, { first: true })
    const region = await openCalendar(page, 'week', sunday)
    const before = await expectStored(prefix, 2)

    await selectChips(page, region, [fixed, other])
    await moveSelectionTo(page, sunday + 3 * DAY_MS)
    await fixedQuestion(page).getByRole('button', { name: 'Move anyway' }).click()
    await expect
      .poll(async () => (await eventsTitled(prefix)).map(startOf))
      .toEqual(before.map((e) => startOf(e) + 2 * DAY_MS))
    await expect(fixedQuestion(page)).toBeHidden()
    await expect(toolbar(page)).toBeHidden()

    await expect(chip(region, fixed)).toBeVisible()
    await selectChips(page, region, [fixed, other])
    await toolbar(page).getByRole('button', { name: 'Edit…' }).click()
    const edit = page.getByRole('dialog', { name: 'Edit 2 events' })
    await edit.getByRole('combobox', { name: 'Color' }).click()
    await page.getByRole('option', { name: 'Teal', exact: true }).click()
    await edit.getByRole('button', { name: 'Save' }).click()
    await fixedQuestion(page).getByRole('button', { name: 'Edit anyway' }).click()
    await expect(toolbar(page)).toBeHidden()
    await expect
      .poll(async () => (await eventsTitled(prefix)).map((e) => [e.color, e.fixed]))
      .toEqual([
        ['teal', true],
        ['teal', false],
      ])

    await selectChips(page, region, [fixed, other])
    await toolbar(page).getByRole('button', { name: 'Delete' }).click()
    await fixedQuestion(page).getByRole('button', { name: 'Delete anyway' }).click()
    await expectStored(prefix, 0)
  })

  test('Escape and a press on an empty cell clear the selection', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'escape')
    const sunday = await sundayOf(WEEKS.escape)
    const [first, second] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, 'week', sunday)

    await selectChips(page, region, [first, second])
    await expect(chip(region, first)).toHaveAccessibleName(/, selected$/)
    await page.keyboard.press('Escape')
    await expect(toolbar(page)).toBeHidden()
    await expect(chip(region, first)).not.toHaveAccessibleName(/, selected$/)

    await selectChips(page, region, [first])
    const empty = await cellCentre(region, 5, 3)
    await page.mouse.click(empty.x, empty.y)
    await expect(toolbar(page)).toBeHidden()
    await expect(chip(region, first)).not.toHaveAccessibleName(/, selected$/)
  })

  test('Month is read-only: Ctrl+click on an event selects nothing', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'month')
    const sunday = await sundayOf(WEEKS.month)
    const [first] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, 'month', sunday)
    const pill = region.getByRole('button', { name: new RegExp(escapeRegExp(first)) })

    await pill.click({ modifiers: ['ControlOrMeta'] })

    await expect(toolbar(page)).toHaveCount(0)
    await expect(pill).not.toHaveAccessibleName(/, selected$/)
    await expect(region).toBeVisible()
    await expect(page).toHaveURL(/[?&]view=month(&|$)/)
  })
})

test.describe('at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('Repeat on… has 44px day toggles, fits, and saves one event per picked day', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'repeat on')
    const sunday = await sundayOf(WEEKS.repeatOn)
    const monday = sunday + DAY_MS
    // Monday 10:20, so the new event defaults to Monday 11:00-12:00.
    await openCalendar(page, '3day', monday, {
      now: monday + MORNING_HOUR_UTC * HOUR_MS + 20 * 60_000,
    })
    const calls = recordServerActions(page)

    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Event' }).click()
    const dialog = page.getByRole('dialog', { name: 'New event' })
    await dialog.getByLabel('Title').fill(prefix)
    const days = dialog.getByRole('group', { name: 'Repeat on' })
    const toggles = days.getByRole('button')
    await expect(toggles).toHaveCount(DAYS_PER_WEEK)
    await expect(days.getByRole('button', { name: 'Monday' })).toBeDisabled()
    for (const toggle of await toggles.all()) {
      await toggle.scrollIntoViewIfNeeded()
      const box = await toggle.boundingBox()
      if (box === null) throw new Error('a day toggle has no box')
      expect(box.width).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
      expect(box.height).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(PHONE_VIEWPORT.width)
    }
    await expectNoSidewaysOverflow(page)

    await days.getByRole('button', { name: 'Wednesday' }).click()
    await days.getByRole('button', { name: 'Friday' }).click()
    await expect(days.getByRole('button', { name: 'Friday' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await dialog.getByRole('button', { name: 'Save' }).click()

    const stored = await expectStored(prefix, 3)
    expect(stored.map(dayOf)).toEqual([1, 3, 5].map((d) => isoDay(sunday + d * DAY_MS)))
    expect(stored.map((e) => startOf(e) % DAY_MS)).toEqual(
      Array(3).fill((MORNING_HOUR_UTC + 1) * HOUR_MS),
    )
    expect(calls).toHaveLength(1)
    const [payload] = calls[0] as [{ readonly events?: readonly unknown[] }]
    expect(payload.events).toHaveLength(3)
  })
})

test.describe('at 375px with touch', () => {
  test.use({ viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true })

  test('a long-press selects an event and shows the toolbar', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'long press')
    const sunday = await sundayOf(WEEKS.longPress)
    const [first] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, '3day', sunday + DAY_MS)
    const point = await gripOf(chip(region, first), first)

    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await page.waitForTimeout(LONG_PRESS_MS)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

    await expect(toolbar(page)).toContainText('1 selected')
    await expect(chip(region, first)).toHaveAccessibleName(/, selected$/)
    // The press selected; it did not also open the event's popover.
    await expect(popover(page)).toHaveCount(0)
  })

  test('a long-press released over another chip opens no popover', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'release over')
    const sunday = await sundayOf(WEEKS.longPressRelease)
    const [first, second] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, 'week', sunday)
    const press = { pointerType: 'touch', pointerId: 7, isPrimary: true, button: 0 }

    // Emulated touch never clicks after a drag, and Chromium captures the pointer to the pressed
    // chip, so the click a browser without capture sends to the chip under the finger is
    // dispatched by hand: down on one chip, up and click on the other.
    await chip(region, first).dispatchEvent('pointerdown', press)
    await page.waitForTimeout(LONG_PRESS_MS)
    await expect(toolbar(page)).toContainText('1 selected')
    await chip(region, second).dispatchEvent('pointerup', press)
    await chip(region, second).dispatchEvent('click')

    await expect(popover(page)).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(toolbar(page)).toContainText('1 selected')
  })

  test('a tap right after a long-press still opens its popover', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'tap after')
    const sunday = await sundayOf(WEEKS.longPressTap)
    const [first, second] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, 'week', sunday)
    const from = await gripOf(chip(region, first), first)

    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] })
    await page.waitForTimeout(LONG_PRESS_MS)
    await expect(toolbar(page)).toContainText('1 selected')
    // The toolbar pushed the grid down, so the second chip is measured only now.
    const other = await gripOf(chip(region, second), second)
    // The browser takes the touch over (a scroll, say): pointercancel and no click, so the armed
    // guard has nothing to swallow and only its 500 ms expiry or the next pointerdown ends it.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [other] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

    await expect(popover(page)).toBeVisible()
  })

  test('Month: a long-press on a pill selects nothing and opens nothing', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'pill press')
    const sunday = await sundayOf(WEEKS.monthLongPress)
    const [first] = await seedPair(prefix, sunday)
    const region = await openCalendar(page, 'month', sunday)
    const pill = region.getByRole('button', { name: new RegExp(escapeRegExp(first)) })
    const point = await centreOf(pill, first)

    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await page.waitForTimeout(LONG_PRESS_MS)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

    // A click on a pill opens its day; the press, swallowed, must not.
    await expect(page).toHaveURL(/[?&]view=month(&|$)/)
    await expect(region).toBeVisible()
    await expect(toolbar(page)).toHaveCount(0)
    await expect(pill).not.toHaveAccessibleName(/, selected$/)
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })
})

const AXE_LAYOUTS = [
  [375, PHONE_VIEWPORT, '3day'],
  [1280, DESKTOP_VIEWPORT, 'week'],
] as const
for (const [layout, [width, viewport, view]] of AXE_LAYOUTS.entries()) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport })

    for (const [themeIndex, theme] of THEMES.entries()) {
      test(`the toolbar and the fixed question have no axe violations in the ${theme} theme`, async ({
        page,
      }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        const prefix = await freshPrefix(TITLE_SCOPE, `axe ${width} ${theme}`)
        const sunday = await sundayOf(WEEKS.axe + layout * THEMES.length + themeIndex)
        const [fixed, other] = await seedPair(prefix, sunday, { first: true })
        const region = await openCalendar(page, view, sunday + DAY_MS, { theme })

        await selectChips(page, region, [fixed, other])
        for (const button of ['Move to…', 'Edit…', 'Delete', 'Clear']) {
          const box = await toolbar(page).getByRole('button', { name: button }).boundingBox()
          expect(box?.height ?? 0, button).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
        }
        await expectNoSidewaysOverflow(page)
        await expectNoAxeViolations(page)

        await toolbar(page).getByRole('button', { name: 'Delete' }).click()
        await expect(fixedQuestion(page)).toBeVisible()
        await expectNoAxeViolations(page)
        await fixedQuestion(page).getByRole('button', { name: 'Cancel' }).click()
        await expectStored(prefix, 2)
      })
    }
  })
}
