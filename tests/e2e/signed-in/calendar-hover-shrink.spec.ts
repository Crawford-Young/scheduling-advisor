import type { Locator } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { eventsTitled, seedUserEvents, freshPrefix } from '../support/database'
import { recordServerActions } from '../support/server-actions'
import { chip, endOf, openCalendar, startOf, sundayOf } from '../support/calendar'

// Hover-shrink create (cybond-specs#32, `hoverShrinkCreate` in @crawfordyoung/ui ≥0.46.0, strip
// geometry verified against 0.48.0): a mouse on an event's right edge shrinks the chip, so the
// freed strip beside it takes a normal drag-create. Happy-dom has no hover or layout, so the
// gesture is driven here. Every test works in its own week, past every other calendar spec's,
// under its own title prefix.
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const PHONE_VIEWPORT = { width: 375, height: 812 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// How long a tapped chip must hold its full width: a shrink that lands late still fails.
const NO_SHRINK_HOLD_MS = 1_000
const NO_SHRINK_SAMPLE_MS = 100
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
// Every title this spec seeds starts with it.
const TITLE_SCOPE = 'E2E hover shrink'
const DRAG_STEPS = 10
// Weeks after the seeded one: past calendar-select (6-24) and calendar-series-scope (30-39).
const FIRST_FREE_WEEK = 40
// The anchor event: Monday 10:00-12:00 UTC, inside the default 9-17 window.
const ANCHOR_HOUR_UTC = 10
const ANCHOR_HOURS = 2
// The library's edge strip is 8px wide on the chip's right; hover inside it.
const EDGE_INSET_PX = 3
// The library shrinks a hovered chip to 70% of its slot; the freed 30% starts past this share.
const SHRUNK_SHARE = 0.7
// A hovered chip may sit this much of its slot wider than SHRUNK_SHARE (sub-pixel layout and
// the library's transition) and still count as shrunk.
const SHRUNK_SHARE_TOLERANCE = 0.05
// A press this far across the chip's unshrunk box lands in the freed strip.
const FREE_SHARE = 0.85
// The drag runs from 10:37 (its 10:30 slot) to 11:22 (its 11:15 slot): a 10:30-11:30 event.
const DRAG_FROM_HOURS = 37 / 60
const DRAG_TO_HOURS = 1 + 22 / 60
const CREATED_START_MINUTES = 30
const CREATED_LENGTH_MINUTES = 60

/** Each test's week, as an offset from FIRST_FREE_WEEK, so no two tests share one. */
const WEEKS = { day: 0, '3day': 1, week: 2, touch: 3 } as const

interface Point {
  readonly x: number
  readonly y: number
}

/** Seeds the anchor event on the test week's Monday and returns its start. */
async function seedAnchor(title: string, sunday: number): Promise<number> {
  const start = sunday + DAY_MS + ANCHOR_HOUR_UTC * HOUR_MS
  await seedUserEvents([
    { title, startAt: new Date(start), endAt: new Date(start + ANCHOR_HOURS * HOUR_MS) },
  ])
  return start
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

test.describe('at 1280px with a mouse', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  for (const view of ['day', '3day', 'week'] as const) {
    test(`${view}: hovering an event's right edge lets a drag create a new event beside it`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      const prefix = await freshPrefix(TITLE_SCOPE, view)
      const anchor = `${prefix} anchor`
      const created = `${prefix} beside`
      const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS[view])
      const anchorStart = await seedAnchor(anchor, sunday)
      // Day and 3 days open on the Monday; Week on its Sunday.
      const region = await openCalendar(page, view, view === 'week' ? sunday : sunday + DAY_MS, {
        settleNetwork: true,
      })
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
        .toBeLessThan(full.width * (SHRUNK_SHARE + SHRUNK_SHARE_TOLERANCE))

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
    const prefix = await freshPrefix(TITLE_SCOPE, 'touch')
    const anchor = `${prefix} anchor`
    const sunday = await sundayOf(FIRST_FREE_WEEK + WEEKS.touch)
    const anchorStart = await seedAnchor(anchor, sunday)
    const region = await openCalendar(page, '3day', sunday + DAY_MS, { settleNetwork: true })
    const target = chip(region, anchor)
    const full = await boxOf(target, anchor)

    await page.touchscreen.tap(full.x + full.width - EDGE_INSET_PX, full.y + full.height / 2)

    await expect(page.getByRole('dialog', { name: anchor })).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'New event' })).toHaveCount(0)
    // Hold, not poll: a poll passes on its first matching sample, so sample over a settle window.
    for (let elapsed = 0; elapsed < NO_SHRINK_HOLD_MS; elapsed += NO_SHRINK_SAMPLE_MS) {
      expect((await boxOf(target, anchor)).width).toBeCloseTo(full.width, 0)
      await page.waitForTimeout(NO_SHRINK_SAMPLE_MS)
    }
    const stored = await eventsTitled(anchor)
    expect(stored.map((e) => [startOf(e), endOf(e)])).toEqual([
      [anchorStart, anchorStart + ANCHOR_HOURS * HOUR_MS],
    ])
  })
})
