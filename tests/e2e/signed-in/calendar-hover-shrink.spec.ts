import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import {
  deleteEventsTitled,
  eventsTitled,
  seededEventStart,
  seedUserEvents,
  type StoredUserEvent,
} from '../support/database'
import { SEEDED_TODAY_EVENT_TITLE } from '../support/e2e-config'

// Hover-shrink create (cybond-specs#32, `hoverShrinkCreate` in @crawfordyoung/ui 0.46): a mouse
// on an event's right edge shrinks the chip, so the freed strip beside it takes a normal
// drag-create. Happy-dom has no hover or layout, so the gesture is driven here. Every test works
// in its own week, past every other calendar spec's, under its own title prefix.
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const PHONE_VIEWPORT = { width: 375, height: 812 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const DAYS_PER_WEEK = 7
const DRAG_STEPS = 10
// Weeks after the seeded one: past calendar-select (6-18) and calendar-series-scope (30-35).
const FIRST_FREE_WEEK = 40
// The anchor event: Monday 10:00-12:00 UTC, inside the default 9-17 window.
const ANCHOR_HOUR_UTC = 10
const ANCHOR_HOURS = 2
// The library's edge strip is 8px wide on the chip's right; hover inside it.
const EDGE_INSET_PX = 3
// The library shrinks a hovered chip to 70% of its slot; the freed 30% starts past this share.
const SHRUNK_SHARE = 0.7
// A press this far across the chip's unshrunk box lands in the freed strip.
const FREE_SHARE = 0.85
// The drag runs from 10:37 (its 10:30 slot) to 11:22 (its 11:15 slot): a 10:30-11:30 event.
const DRAG_FROM_HOURS = 37 / 60
const DRAG_TO_HOURS = 1 + 22 / 60
const CREATED_START_MINUTES = 30
const CREATED_LENGTH_MINUTES = 60

type ColumnView = 'day' | '3day' | 'week'

const REGION_NAMES: Readonly<Record<ColumnView, string>> = {
  day: 'Day calendar',
  '3day': '3-day calendar',
  week: 'Week calendar',
}

/** Each test's week, as an offset from FIRST_FREE_WEEK, so no two tests share one. */
const WEEKS = { day: 0, '3day': 1, week: 2, touch: 3 } as const

interface Point {
  readonly x: number
  readonly y: number
}

/** The Sunday (00:00 UTC) of the test's own week. */
async function sundayOf(week: number): Promise<number> {
  const seeded = await seededEventStart(SEEDED_TODAY_EVENT_TITLE)
  const day = Date.UTC(seeded.getUTCFullYear(), seeded.getUTCMonth(), seeded.getUTCDate())
  return day - seeded.getUTCDay() * DAY_MS + (FIRST_FREE_WEEK + week) * DAYS_PER_WEEK * DAY_MS
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** A prefix unique to this test, cleared first so a retry starts over. */
async function freshPrefix(slug: string): Promise<string> {
  const prefix = `E2E hover shrink ${slug}`
  await deleteEventsTitled(prefix)
  return prefix
}

/** Seeds the anchor event on the test week's Monday and returns its start. */
async function seedAnchor(title: string, sunday: number): Promise<number> {
  const start = sunday + DAY_MS + ANCHOR_HOUR_UTC * HOUR_MS
  await seedUserEvents([
    { title, startAt: new Date(start), endAt: new Date(start + ANCHOR_HOURS * HOUR_MS) },
  ])
  return start
}

/** Opens `view` on `date` (the range's first day; Week starts on its Sunday). */
async function openCalendar(page: Page, view: ColumnView, date: number): Promise<Locator> {
  await page.clock.setFixedTime(new Date(date + 12 * HOUR_MS + 20 * MINUTE_MS))
  await page.goto(`/calendar?view=${view}&date=${isoDay(date)}`)
  const region = page.getByRole('region', { name: REGION_NAMES[view], exact: true })
  await expect(region).toBeVisible()
  // The route's loading → page reveal is a view transition; while it runs the
  // browser hit-tests every press to <html>, so a hover or drag lands nowhere.
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
  )
  await page.waitForLoadState('networkidle')
  return region
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A column view's chip for `title` (its name is the title, a space, then the start time). */
function chip(region: Locator, title: string): Locator {
  return region.getByRole('button', { name: new RegExp(`^${escapeRegExp(title)} \\d`) })
}

async function boxOf(
  target: Locator,
  label: string,
): Promise<NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>> {
  const box = await target.boundingBox()
  if (box === null) throw new Error(`${label} has no box`)
  return box
}

/** One hour row's height in the region's first day column. */
async function hourHeight(region: Locator): Promise<number> {
  const cell = region
    .locator('div:has(> [data-drag-cell])')
    .first()
    .locator(':scope > [data-drag-cell]')
  return (await boxOf(cell.first(), 'hour row')).height
}

/** Every server action the page calls from now on (a POST with a `Next-Action` header). */
function recordServerActions(page: Page): unknown[][] {
  const calls: unknown[][] = []
  page.on('request', (request) => {
    if (request.method() !== 'POST' || request.headers()['next-action'] === undefined) return
    calls.push(JSON.parse(request.postData() ?? '[]') as unknown[])
  })
  return calls
}

function startOf(event: StoredUserEvent): number {
  if (event.startAt === null) throw new Error(`${event.title} has no start`)
  return event.startAt.getTime()
}

function endOf(event: StoredUserEvent): number {
  if (event.endAt === null) throw new Error(`${event.title} has no end`)
  return event.endAt.getTime()
}

test.describe('at 1280px with a mouse', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  for (const view of ['day', '3day', 'week'] as const) {
    test(`${view}: hovering an event's right edge lets a drag create a new event beside it`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const prefix = await freshPrefix(view)
      const anchor = `${prefix} anchor`
      const created = `${prefix} beside`
      const sunday = await sundayOf(WEEKS[view])
      const anchorStart = await seedAnchor(anchor, sunday)
      // Day and 3 days open on the Monday; Week on its Sunday.
      const region = await openCalendar(page, view, view === 'week' ? sunday : sunday + DAY_MS)
      const target = chip(region, anchor)
      const full = await boxOf(target, anchor)
      const hour = await hourHeight(region)
      const calls = recordServerActions(page)

      // Hover the right edge, below the chip's top cluster: the chip shrinks.
      await page.mouse.move(full.x + full.width - EDGE_INSET_PX, full.y + full.height / 2, {
        steps: DRAG_STEPS,
      })
      await expect
        .poll(async () => (await boxOf(target, anchor)).width, { timeout: SETTLE_TIMEOUT_MS })
        .toBeLessThan(full.width * (SHRUNK_SHARE + 0.05))

      // Drag down through the freed strip beside it: 10:37 → 11:22.
      const from: Point = {
        x: full.x + full.width * FREE_SHARE,
        y: full.y + hour * DRAG_FROM_HOURS,
      }
      const to: Point = { x: from.x, y: full.y + hour * DRAG_TO_HOURS }
      await page.mouse.move(from.x, from.y, { steps: DRAG_STEPS })
      await page.mouse.down()
      for (let step = 1; step <= DRAG_STEPS; step++) {
        await page.mouse.move(from.x, from.y + ((to.y - from.y) * step) / DRAG_STEPS)
      }
      await page.mouse.up()

      const form = page.getByRole('dialog', { name: 'New event' })
      await expect(form).toBeVisible()
      await form.getByLabel('Event title').fill(created)
      await form.getByRole('button', { name: 'Create' }).click()

      // One create, at the dragged time on the anchor's day; the anchor is untouched.
      const createdStart = anchorStart + CREATED_START_MINUTES * MINUTE_MS
      await expect
        .poll(async () => (await eventsTitled(created)).map((e) => [startOf(e), endOf(e)]), {
          timeout: SETTLE_TIMEOUT_MS,
        })
        .toEqual([[createdStart, createdStart + CREATED_LENGTH_MINUTES * MINUTE_MS]])
      const stored = await eventsTitled(anchor)
      expect(stored.map((e) => [startOf(e), endOf(e)])).toEqual([
        [anchorStart, anchorStart + ANCHOR_HOURS * HOUR_MS],
      ])
      await expect(chip(region, created)).toHaveCount(1)
      await expect(chip(region, anchor)).toHaveCount(1)
      expect(calls).toHaveLength(1)
    })
  }
})

test.describe('at 375px with touch', () => {
  test.use({ viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true })

  test("a tap on an event's right edge opens it and never shrinks the chip", async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const prefix = await freshPrefix('touch')
    const anchor = `${prefix} anchor`
    const sunday = await sundayOf(WEEKS.touch)
    const anchorStart = await seedAnchor(anchor, sunday)
    const region = await openCalendar(page, '3day', sunday + DAY_MS)
    const target = chip(region, anchor)
    const full = await boxOf(target, anchor)

    await page.touchscreen.tap(full.x + full.width - EDGE_INSET_PX, full.y + full.height / 2)

    await expect(page.getByRole('dialog', { name: anchor })).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'New event' })).toHaveCount(0)
    expect((await boxOf(target, anchor)).width).toBeCloseTo(full.width, 0)
    const stored = await eventsTitled(anchor)
    expect(stored.map((e) => [startOf(e), endOf(e)])).toEqual([
      [anchorStart, anchorStart + ANCHOR_HOURS * HOUR_MS],
    ])
  })
})
