import type { Locator, Page, Request } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { openAfterFirstLoad } from '../support/first-load'
import { axeViolations } from '../support/axe'
import {
  eventsTitled,
  seedSeries,
  seedUserEvents,
  seriesDayVariants,
  seriesRow,
  freshPrefix,
} from '../support/database'
import { E2E_TIMEZONE } from '../support/e2e-config'
import { recordServerActions } from '../support/server-actions'
import { chip, endOf, isoDay, startOf, sundayOf, thisSunday, WEEK_MS } from '../support/calendar'
import { isActionNaming, watchPage, type PageWatch } from '../support/page-watch'

// "This event / All in series" (cybond-specs#26 part 2). Happy-dom has no
// pointer layout and the unit suites mock the database, so the real drag, the
// question, and updateSeriesOccurrences' one-statement shift (AT TIME ZONE and
// make_interval on Postgres) are proven here. Every test seeds its own series
// under its own title prefix in its own week, far past every other calendar
// spec's range; its past occurrence sits weeks behind today, out of their way.
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTES_PER_HOUR = 60
// Every title this spec seeds starts with it.
const TITLE_SCOPE = 'E2E scope'
const DRAG_STEPS = 10
// Past the window in which the reminders card skips a focus read.
const REFOCUS_LATER_MS = 5_000
// A press this far in from a chip's left edge lands on its title, below the
// quick-action cluster across the chip's top.
const CHIP_GRIP_INSET_PX = 12
const FIRST_FREE_WEEK = 30
// The past occurrence: this many weeks before the current one.
const PAST_WEEKS_BACK = 3
// Mid-morning UTC, inside the default 9-17 window.
const MORNING_HOUR_UTC = 10
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const THEMES = ['light', 'dark'] as const
const QUESTION_NAME = 'This event repeats'
// How long a drop has to send its move before the drag counts as unsent.
const MOVE_SENT_TIMEOUT_MS = 10_000
const PAGE_LOG_NAME = 'page-log'
const REDRAG_ANNOTATION = 'redrag'
// A window property set before a drag: gone after it means the page reloaded.
const DOCUMENT_MARK = '__e2eDragDocument'

type Theme = (typeof THEMES)[number]

/** Each test's week, as an offset from FIRST_FREE_WEEK, so no two tests share one. */
const WEEKS = {
  all: 0,
  cancel: 1,
  one: 2,
  edit: 3,
  oneOff: 4,
  axe: 5,
  popoverAxe: 7,
  everyDay: 9,
  // Far out: the offsets just past everyDay are other specs' weeks.
  heldRead: 60,
} as const

interface SeededSeries {
  readonly seriesId: string
  /** The Tuesday-morning occurrence of the test's week: the one a test changes. */
  readonly editedId: string
  /** A pending occurrence weeks in the past. */
  readonly pastId: string
  /** A completed occurrence the week after the edited one. */
  readonly completedId: string
  /** Pending occurrences two and three weeks after the edited one. */
  readonly upcomingIds: readonly string[]
}

/**
 * A weekly Tuesday 10:00-11:00 UTC series: one occurrence weeks in the past,
 * the edited one in the test's week, a completed one a week later, then two
 * upcoming pending ones. Its generation mark sits past them all (and past the
 * 8-week sliding window), so a calendar load generates nothing more.
 */
async function seedTuesdaySeries(title: string, sunday: number): Promise<SeededSeries> {
  const tuesday = (weekStart: number): { startAt: Date; endAt: Date } => {
    const start = weekStart + TUESDAY * DAY_MS + MORNING_HOUR_UTC * HOUR_MS
    return { startAt: new Date(start), endAt: new Date(start + HOUR_MS) }
  }
  const past = (await thisSunday()) - PAST_WEEKS_BACK * WEEK_MS
  const { seriesId, eventIds } = await seedSeries({
    title,
    weekdays: [TUESDAY],
    startMinutes: MORNING_HOUR_UTC * MINUTES_PER_HOUR,
    durationMin: MINUTES_PER_HOUR,
    generatedThrough: new Date(sunday + 4 * WEEK_MS),
    occurrences: [
      tuesday(past),
      tuesday(sunday),
      { ...tuesday(sunday + WEEK_MS), status: 'completed' },
      tuesday(sunday + 2 * WEEK_MS),
      tuesday(sunday + 3 * WEEK_MS),
    ],
  })
  const [pastId, editedId, completedId, ...upcomingIds] = eventIds
  if (pastId === undefined || editedId === undefined || completedId === undefined) {
    throw new Error(`${title} was not seeded`)
  }
  return { seriesId, editedId, pastId, completedId, upcomingIds }
}

/** Each stored row's [start, end] by id. */
async function timesById(prefix: string): Promise<Record<string, readonly [number, number]>> {
  return Object.fromEntries(
    (await eventsTitled(prefix)).map((e) => [e.id, [startOf(e), endOf(e)] as const]),
  )
}

/** `before` with the rows in `moved` shifted by `deltaMs`. */
function shifted(
  before: Record<string, readonly [number, number]>,
  moved: readonly string[],
  deltaMs: number,
): Record<string, readonly [number, number]> {
  return Object.fromEntries(
    Object.entries(before).map(([id, [start, end]]) =>
      moved.includes(id) ? [id, [start + deltaMs, end + deltaMs]] : [id, [start, end]],
    ),
  )
}

/** Each test's page log, begun before its first load (#822). */
const watches = new WeakMap<Page, PageWatch>()

function watchOf(page: Page): PageWatch {
  const watch = watches.get(page)
  if (watch === undefined) throw new Error('this page is not watched')
  return watch
}

/** A Week URL's date is its rolling window's first day (#754): Sunday to Saturday. */
function weekUrl(sunday: number): string {
  return `/calendar?view=week&date=${isoDay(sunday)}`
}

function weekRegion(page: Page): Locator {
  return page.getByRole('region', { name: 'Week calendar', exact: true })
}

/**
 * Resolves once the page is at rest on `url`: no navigation under way, no view
 * transition running, and no server action or router fetch in flight. Next's
 * router runs those one at a time, so one still in flight would hold back the
 * move a drop sends (#822).
 */
async function settleWeek(page: Page, url: string): Promise<void> {
  await expect(page).toHaveURL(url)
  await page.waitForLoadState('load')
  await expect(weekRegion(page)).toBeVisible()
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
    undefined,
    { timeout: SETTLE_TIMEOUT_MS },
  )
  const watch = watchOf(page)
  await expect
    .poll(() => watch.inFlight(), {
      timeout: SETTLE_TIMEOUT_MS,
      message: 'server actions or router fetches still in flight before the drag',
    })
    .toEqual([])
}

async function openWeek(page: Page, sunday: number, theme?: Theme): Promise<Locator> {
  if (theme !== undefined) {
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  }
  // The drag must start after that refresh has landed and its reveal is over:
  // a press during a view transition hits <html>, and the event never moves (#822).
  await openAfterFirstLoad(page, weekUrl(sunday))
  if (theme !== undefined) {
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  }
  await page.waitForLoadState('networkidle')
  await settleWeek(page, weekUrl(sunday))
  return weekRegion(page)
}

function question(page: Page): Locator {
  return page.getByRole('alertdialog', { name: QUESTION_NAME })
}

interface Point {
  readonly x: number
  readonly y: number
}

async function gripOf(target: Locator, label: string): Promise<Point> {
  const first = await target.boundingBox()
  if (first === null) throw new Error(`${label} has no box`)
  // Attached, visible, stable and the topmost element at the grip, so a press
  // there lands on the chip (a trial runs the checks and presses nothing).
  await target.click({
    trial: true,
    position: { x: CHIP_GRIP_INSET_PX, y: first.height / 2 },
    timeout: SETTLE_TIMEOUT_MS,
  })
  const box = await target.boundingBox()
  if (box === null) throw new Error(`${label} has no box`)
  return { x: box.x + CHIP_GRIP_INSET_PX, y: box.y + box.height / 2 }
}

async function cellCentre(region: Locator, day: number, hour: number): Promise<Point> {
  const column = region.locator('div:has(> [data-drag-cell])').nth(day)
  const box = await column.locator(':scope > [data-drag-cell]').nth(hour).boundingBox()
  if (box === null) throw new Error(`cell ${day}/${hour} has no box`)
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/**
 * Drags `title`'s Tuesday chip one column right and one hour row down:
 * Wednesday, an hour later (a 25-hour shift).
 */
async function dragOneDayOneHourLater(page: Page, region: Locator, title: string): Promise<void> {
  const from = await gripOf(chip(region, title), title)
  const tuesdayCell = await cellCentre(region, TUESDAY, 1)
  const wednesdayCellBelow = await cellCentre(region, WEDNESDAY, 2)
  const to = {
    x: from.x + (wednesdayCellBelow.x - tuesdayCell.x),
    y: from.y + (wednesdayCellBelow.y - tuesdayCell.y),
  }
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  for (let step = 1; step <= DRAG_STEPS; step++) {
    await page.mouse.move(
      from.x + ((to.x - from.x) * step) / DRAG_STEPS,
      from.y + ((to.y - from.y) * step) / DRAG_STEPS,
    )
  }
  await page.mouse.up()
}

type MarkedWindow = Record<string, unknown>

/** Whether this request is the app shell's due reminders read, sent either way. */
function isDueReminderRead(request: Request): boolean {
  if (new URL(request.url()).pathname === '/api/reminders/due') return true
  // As a server action it was the only call on this page with no arguments. It
  // is still matched so that a return to an action holds it, and fails.
  return request.headers()['next-action'] !== undefined && request.postData() === '[]'
}

interface HeldReads {
  /** How many reads are waiting. */
  readonly count: () => number
  readonly release: () => void
}

/** Holds every due reminders read the page sends from now on, until released. */
async function holdDueReminderReads(page: Page): Promise<HeldReads> {
  let held = 0
  let release = (): void => undefined
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/*', async (route) => {
    if (!isDueReminderRead(route.request())) return route.fallback()
    held += 1
    await released
    await route.continue()
  })
  return { count: () => held, release: () => release() }
}

/**
 * Makes the app shell read the due reminders, as coming back to the window
 * does. The card skips a focus read just after another, so the clock is read
 * as later than that for the length of the event.
 */
async function refocusLater(page: Page): Promise<void> {
  await page.evaluate((laterMs) => {
    const now = Date.now
    Date.now = () => now() + laterMs
    try {
      window.dispatchEvent(new Event('focus'))
    } finally {
      Date.now = now
    }
  }, REFOCUS_LATER_MS)
}

/** Marks the page's document, so a reload is told apart from a same-document navigation. */
async function markDocument(page: Page): Promise<void> {
  await page.evaluate((key) => {
    ;(window as unknown as MarkedWindow)[key] = true
  }, DOCUMENT_MARK)
}

/** Whether the document `markDocument` marked is still the page's. */
async function isSameDocument(page: Page): Promise<boolean> {
  // An evaluate cut short by a navigation throws: that document is gone too.
  return page
    .evaluate((key) => (window as unknown as MarkedWindow)[key] === true, DOCUMENT_MARK)
    .catch(() => false)
}

/**
 * Runs `drag` and waits for the drop to send a server action naming
 * `eventId`. A drop that sent nothing while a new document loaded under the
 * gesture (a refresh that falls back to a browser navigation reloads the page,
 * #822) is dragged once more on the settled page; the reload kept nothing of
 * the first drag, so the event moves once. Any other unsent drop is left to the
 * caller's assertions, and the page log names what held it.
 */
async function dragUntilSent(
  page: Page,
  url: string,
  eventId: string,
  drag: () => Promise<void>,
): Promise<void> {
  const dragAndWait = async (): Promise<boolean> => {
    const sent = page
      .waitForRequest((request) => isActionNaming(request, eventId), {
        timeout: MOVE_SENT_TIMEOUT_MS,
      })
      .then(
        () => true,
        () => false,
      )
    await drag()
    return sent
  }
  await markDocument(page)
  if (await dragAndWait()) return
  if (await isSameDocument(page)) return
  watchOf(page).note('the drop sent nothing and the page reloaded under it: dragging again')
  test.info().annotations.push({
    type: REDRAG_ANNOTATION,
    description: 'a reload raced the drag and ate the drop (#822); dragged again',
  })
  await settleWeek(page, url)
  await dragAndWait()
}

const SHIFT_MS = DAY_MS + HOUR_MS

/** Drags `title`'s chip on `day` one hour row down: the same day, an hour later. */
async function dragOneHourLater(
  page: Page,
  region: Locator,
  title: string,
  day: number,
): Promise<void> {
  const from = await gripOf(chip(region, title), title)
  const cell = await cellCentre(region, day, 1)
  const cellBelow = await cellCentre(region, day, 2)
  const to = { x: from.x + (cellBelow.x - cell.x), y: from.y + (cellBelow.y - cell.y) }
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  for (let step = 1; step <= DRAG_STEPS; step++) {
    await page.mouse.move(
      from.x + ((to.x - from.x) * step) / DRAG_STEPS,
      from.y + ((to.y - from.y) * step) / DRAG_STEPS,
    )
  }
  await page.mouse.up()
}

/** Each stored row's UTC weekday and start hour, with whether it is still ahead. */
async function slotsOf(
  prefix: string,
): Promise<readonly { readonly day: number; readonly hour: number; readonly ahead: boolean }[]> {
  const now = Date.now()
  return (await eventsTitled(prefix)).map((e) => {
    const start = new Date(startOf(e))
    return { day: start.getUTCDay(), hour: start.getUTCHours(), ahead: start.getTime() > now }
  })
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test.beforeEach(({ page }) => {
    watches.set(page, watchPage(page))
  })

  // A failed or re-dragged test attaches its page log and prints it, since CI
  // job logs are readable where the report artifact is not (#822).
  test.afterEach(async ({ page }, testInfo) => {
    const watch = watches.get(page)
    const failed = testInfo.status !== testInfo.expectedStatus
    const redragged = testInfo.annotations.some((a) => a.type === REDRAG_ANNOTATION)
    if (watch === undefined || (!failed && !redragged)) return
    const body = watch.report()
    await testInfo.attach(PAGE_LOG_NAME, { body, contentType: 'text/plain' })
    process.stdout.write(`[${PAGE_LOG_NAME}] ${testInfo.titlePath.join(' › ')}\n${body}\n`)
  })

  test('"All in series" on a drag shifts the upcoming pending occurrences, never past or completed ones', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'all')
    const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.all)
    const seeded = await seedTuesdaySeries(prefix, sunday)
    const before = await timesById(prefix)
    const region = await openWeek(page, sunday)

    await dragOneDayOneHourLater(page, region, prefix)
    await expect(question(page)).toContainText('every upcoming one in its series')
    await question(page).getByRole('button', { name: 'All in series' }).click()

    await expect
      .poll(() => timesById(prefix), { timeout: SETTLE_TIMEOUT_MS })
      .toEqual(shifted(before, [seeded.editedId, ...seeded.upcomingIds], SHIFT_MS))
    // The series' rule moves with them, so occurrences generated later land
    // on Wednesday an hour later too.
    expect(await seriesRow(seeded.seriesId)).toEqual({
      title: prefix,
      weekdays: [WEDNESDAY],
      startMinutes: (MORNING_HOUR_UTC + 1) * MINUTES_PER_HOUR,
      durationMin: MINUTES_PER_HOUR,
    })
    await expect(question(page)).toHaveCount(0)
    await expect(chip(region, prefix)).toHaveCount(1)
  })

  test('Cancel leaves every occurrence, and the dragged chip, where they were', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'cancel')
    const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.cancel)
    await seedTuesdaySeries(prefix, sunday)
    const before = await timesById(prefix)
    const region = await openWeek(page, sunday)
    const startBox = await chip(region, prefix).boundingBox()
    const calls = recordServerActions(page)

    await dragOneDayOneHourLater(page, region, prefix)
    await expect(question(page)).toBeVisible()
    await question(page).getByRole('button', { name: 'Cancel' }).click()

    await expect(question(page)).toHaveCount(0)
    await expect.poll(async () => chip(region, prefix).boundingBox()).toEqual(startBox)
    await page.waitForLoadState('networkidle')
    expect(await timesById(prefix)).toEqual(before)
    expect(calls).toEqual([])
  })

  test('"This event" moves only the dragged occurrence', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'one')
    const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.one)
    const seeded = await seedTuesdaySeries(prefix, sunday)
    const before = await timesById(prefix)
    const region = await openWeek(page, sunday)

    await dragOneDayOneHourLater(page, region, prefix)
    await question(page).getByRole('button', { name: 'This event' }).click()

    await expect
      .poll(() => timesById(prefix), { timeout: SETTLE_TIMEOUT_MS })
      .toEqual(shifted(before, [seeded.editedId], SHIFT_MS))
    await expect(question(page)).toHaveCount(0)
  })

  test('an edit-dialog Save on an occurrence asks, and "All in series" renames the upcoming ones and the series', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'edit')
    const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.edit)
    const seeded = await seedTuesdaySeries(prefix, sunday)
    const before = await timesById(prefix)
    const region = await openWeek(page, sunday)
    const renamed = `${prefix} renamed`

    const grip = await gripOf(chip(region, prefix), prefix)
    await page.mouse.click(grip.x, grip.y)
    // The popover's Edit turns it into the library's short form; its Save opens
    // the app's full edit dialog, seeded from it.
    const popover = page.getByRole('dialog', { name: prefix, exact: true })
    // cybond-specs#46: the popover and the edit dialog say how it repeats, linked to the series.
    await expect(popover.getByTestId('series-pattern')).toHaveText(/Repeats · Every Tuesday/)
    await expect(popover.getByRole('link', { name: 'View series' })).toHaveAttribute(
      'href',
      `/events?edit=${seeded.seriesId}`,
    )
    await popover.getByRole('button', { name: 'Edit', exact: true }).click()
    await popover.getByRole('button', { name: 'Save', exact: true }).click()
    const edit = page.getByRole('dialog', { name: 'Edit event' })
    await expect(edit.getByTestId('series-pattern')).toHaveText(/Repeats · Every Tuesday/)
    await edit.getByLabel('Title').fill(renamed)
    await edit.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(question(page)).toContainText(`Save the changes to only this "${prefix}"`)
    // Cancel stores nothing and gives the edit back as typed, ready to save again.
    await question(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(question(page)).toBeHidden()
    await expect(edit.getByLabel('Title')).toHaveValue(renamed)
    await expect
      .poll(() => edit.evaluate((dialog) => dialog.contains(document.activeElement)))
      .toBe(true)
    expect((await eventsTitled(prefix)).map((e) => e.title)).not.toContain(renamed)
    await edit.getByRole('button', { name: 'Save', exact: true }).click()
    await question(page).getByRole('button', { name: 'All in series' }).click()

    const titlesById = async (): Promise<Record<string, string>> =>
      Object.fromEntries((await eventsTitled(prefix)).map((e) => [e.id, e.title]))
    await expect.poll(titlesById, { timeout: SETTLE_TIMEOUT_MS }).toEqual({
      [seeded.pastId]: prefix,
      [seeded.editedId]: renamed,
      [seeded.completedId]: prefix,
      ...Object.fromEntries(seeded.upcomingIds.map((id) => [id, renamed])),
    })
    // Fill fields reach the series row too; nothing moved.
    expect((await seriesRow(seeded.seriesId))?.title).toBe(renamed)
    expect(await timesById(prefix)).toEqual(before)
  })

  // #822: Next sends server actions one at a time, so a background read sent as
  // one holds the drop's move in the browser, and a reload then loses it.
  test('a drop is stored while the due reminders read is still unanswered', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'held read')
    const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.heldRead)
    const start = sunday + TUESDAY * DAY_MS + MORNING_HOUR_UTC * HOUR_MS
    await seedUserEvents([
      { title: prefix, startAt: new Date(start), endAt: new Date(start + HOUR_MS) },
    ])
    const before = await timesById(prefix)
    const [eventId] = Object.keys(before)
    if (eventId === undefined) throw new Error(`${prefix} was not seeded`)
    const region = await openWeek(page, sunday)
    const reads = await holdDueReminderReads(page)

    try {
      await refocusLater(page)
      await expect.poll(reads.count, { timeout: SETTLE_TIMEOUT_MS }).toBeGreaterThan(0)

      await dragUntilSent(page, weekUrl(sunday), eventId, () =>
        dragOneDayOneHourLater(page, region, prefix),
      )

      await expect
        .poll(() => timesById(prefix), {
          timeout: SETTLE_TIMEOUT_MS,
          message: 'the move is not stored while the reminders read is held',
        })
        .toEqual(shifted(before, [eventId], SHIFT_MS))
    } finally {
      reads.release()
    }
  })

  test('dragging a one-off event asks nothing', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix(TITLE_SCOPE, 'one-off')
    const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.oneOff)
    const start = sunday + TUESDAY * DAY_MS + MORNING_HOUR_UTC * HOUR_MS
    await seedUserEvents([
      { title: prefix, startAt: new Date(start), endAt: new Date(start + HOUR_MS) },
    ])
    const before = await timesById(prefix)
    const [eventId] = Object.keys(before)
    if (eventId === undefined) throw new Error(`${prefix} was not seeded`)
    const region = await openWeek(page, sunday)

    await dragUntilSent(page, weekUrl(sunday), eventId, () =>
      dragOneDayOneHourLater(page, region, prefix),
    )

    await expect
      .poll(() => timesById(prefix), { timeout: SETTLE_TIMEOUT_MS })
      .toEqual(shifted(before, Object.keys(before), SHIFT_MS))
    await expect(question(page)).toHaveCount(0)
  })

  // cybond-specs#46: a series with a day of its own offers that day as a third
  // choice, which moves only the upcoming occurrences on that weekday.
  test.describe('a series with per-day fields', () => {
    test.use({ timezoneId: E2E_TIMEZONE })

    test('"Every Monday" on a drag moves the upcoming Mondays only', async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const prefix = await freshPrefix(TITLE_SCOPE, 'every day')
      const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.everyDay)
      const on = (weekStart: number, day: number): { startAt: Date; endAt: Date } => {
        const start = weekStart + day * DAY_MS + MORNING_HOUR_UTC * HOUR_MS
        return { startAt: new Date(start), endAt: new Date(start + HOUR_MS) }
      }
      const past = (await thisSunday()) - PAST_WEEKS_BACK * WEEK_MS
      const { seriesId } = await seedSeries({
        title: prefix,
        weekdays: [MONDAY, WEDNESDAY],
        startMinutes: MORNING_HOUR_UTC * MINUTES_PER_HOUR,
        durationMin: MINUTES_PER_HOUR,
        generatedThrough: new Date(sunday + 4 * WEEK_MS),
        dayVariants: [{ weekday: MONDAY, title: `${prefix} legs` }],
        occurrences: [
          // The test's week shows only its Monday: one chip to drag.
          on(past, MONDAY),
          on(sunday, MONDAY),
          on(sunday + WEEK_MS, MONDAY),
          on(sunday + WEEK_MS, WEDNESDAY),
        ],
      })
      const region = await openWeek(page, sunday)

      await dragOneHourLater(page, region, prefix, MONDAY)
      await expect(question(page)).toContainText('every upcoming one on a Monday')
      await question(page).getByRole('button', { name: 'Every Monday, 10:00 AM' }).click()

      await expect
        .poll(() => seriesDayVariants(seriesId), { timeout: SETTLE_TIMEOUT_MS })
        .toEqual([
          expect.objectContaining({
            weekday: MONDAY,
            startMinutes: (MORNING_HOUR_UTC + 1) * MINUTES_PER_HOUR,
          }),
        ])
      const slots = await slotsOf(prefix)
      // Every upcoming Monday an hour later; the past one and every Wednesday as they were.
      for (const slot of slots) {
        const moved = slot.day === MONDAY && slot.ahead
        expect(slot.hour).toBe(moved ? MORNING_HOUR_UTC + 1 : MORNING_HOUR_UTC)
      }
      expect(slots.filter((slot) => slot.day === WEDNESDAY)).not.toHaveLength(0)
      // The series' own rule is unchanged.
      expect((await seriesRow(seriesId))?.startMinutes).toBe(MORNING_HOUR_UTC * MINUTES_PER_HOUR)
      await expect(question(page)).toHaveCount(0)
    })
  })

  // cybond-specs#46: the popover's "Repeats" line and its link, in both themes.
  for (const [themeIndex, theme] of THEMES.entries()) {
    test(`the popover's series line has no axe violations in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const prefix = await freshPrefix(TITLE_SCOPE, `popover axe ${theme}`)
      const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.popoverAxe + themeIndex)
      await seedTuesdaySeries(prefix, sunday)
      const region = await openWeek(page, sunday, theme)

      const grip = await gripOf(chip(region, prefix), prefix)
      await page.mouse.click(grip.x, grip.y)
      const popover = page.getByRole('dialog', { name: prefix, exact: true })
      await expect(popover.getByTestId('series-pattern')).toBeVisible()
      await expectNoAxeViolations(page)
    })
  }

  for (const [themeIndex, theme] of THEMES.entries()) {
    test(`the question has no axe violations in the ${theme} theme`, async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const prefix = await freshPrefix(TITLE_SCOPE, `axe ${theme}`)
      const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.axe + themeIndex)
      await seedTuesdaySeries(prefix, sunday)
      const before = await timesById(prefix)
      const region = await openWeek(page, sunday, theme)

      await dragOneDayOneHourLater(page, region, prefix)
      await expect(question(page)).toBeVisible()
      await expectNoAxeViolations(page)
      await question(page).getByRole('button', { name: 'Cancel' }).click()
      await expect(question(page)).toHaveCount(0)
      expect(await timesById(prefix)).toEqual(before)
    })
  }
})
