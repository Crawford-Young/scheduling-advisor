import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { SEEDED_USER } from '../support/e2e-config'
import { openAfterFirstLoad } from '../support/first-load'
import { readCalendarPrefs, seedFixedEvents, type FixedEventSeed } from '../support/database'

// #819: the calendar must not grow when it mounts. The library draws a row over
// and under the hour grid ("N while asleep") when a shown day holds events
// outside the awake hours; the server's skeleton holds their place, for the
// days each width opens on. Happy-dom has no layout, so both are measured here.
// Pinned to a zone that is not the server's UTC, on a week no other spec seeds;
// the fixtures are read-only under fixed ids, so parallel repeats share them.
const TIME_ZONE = 'America/New_York'
// With no view the date is the day to show: 3 days are 6–8 March on a phone, the
// week 6–12 March on a desktop (EST, UTC−5, until the 12th).
const URL_WITH_ROWS = '/calendar?date=2028-03-07'
// The week after next holds none of the fixtures.
const URL_WITHOUT_ROWS = '/calendar?date=2028-03-21'
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const PHONE_VIEWPORT = { width: 390, height: 844 }
const TOUCH_TARGET_PX = 44
const COLD_ROUTE_TIMEOUT_MS = 90_000
// A height may differ by the rounding of a border, never by a row (28 px).
const TOLERANCE_PX = 1
// The seeded user's prefs row keeps the columns' defaults, 09:00 and 17:00.
const WAKE_MINUTES = 540
const BEDTIME_MINUTES = 1020

const EARLY_RUN: FixedEventSeed = {
  id: '00000000-0000-4000-8000-000000819001',
  title: 'Early run',
  // Thu 9 06:00–07:00: in the desktop's week, outside the phone's 3 days.
  startAt: new Date('2028-03-09T11:00:00Z'),
  endAt: new Date('2028-03-09T12:00:00Z'),
}
const LATE_READING: FixedEventSeed = {
  id: '00000000-0000-4000-8000-000000819002',
  title: 'Late reading',
  // Tue 7 21:00–22:00: 02:00 on the 8th in UTC, where it would look early.
  startAt: new Date('2028-03-08T02:00:00Z'),
  endAt: new Date('2028-03-08T03:00:00Z'),
}
const FIXTURES = [EARLY_RUN, LATE_READING] as const

test.use({ timezoneId: TIME_ZONE })

/** The rows beside the hour grid, by side, and the whole calendar's height. */
interface Shape {
  readonly before: number
  readonly after: number
  readonly height: number
}

interface ShapeSelectors {
  readonly root: string
  readonly row: string
}

const SKELETON: ShapeSelectors = {
  root: '[data-testid="week-calendar-skeleton"]',
  row: 'data-asleep-row',
}
const CALENDAR: ShapeSelectors = {
  root: '[role="region"][aria-label="Week calendar"], [role="region"][aria-label="3-day calendar"]',
  row: 'data-sleep-zone-row',
}

/** The shape of the one visible match, or null while there is none (a streaming swap hides one). */
async function shapeOf(page: Page, selectors: ShapeSelectors): Promise<Shape | null> {
  return page.evaluate(({ root, row }) => {
    const heightOf = (el: Element | null): number => el?.getBoundingClientRect().height ?? 0
    const visible = [...document.querySelectorAll(root)].filter(
      (el) => heightOf(el) > 0 && getComputedStyle(el).visibility !== 'hidden',
    )
    const [only] = visible
    if (visible.length !== 1 || only === undefined) return null
    return {
      before: heightOf(only.querySelector(`[${row}="before"]`)),
      after: heightOf(only.querySelector(`[${row}="after"]`)),
      height: heightOf(only),
    }
  }, selectors)
}

/**
 * What the server drew for a viewer whose zone it knows: the `tz` cookie is
 * already set, and the page's script chunks never load, so React never
 * hydrates. The route's loading state is drawn first and holds no events, so
 * this waits for the page's own render to replace it (its `h1` comes with it).
 */
async function serverShape(page: Page, url: string): Promise<Shape> {
  const serverOnly = await page.context().newPage()
  try {
    await serverOnly.setViewportSize(page.viewportSize()!)
    await serverOnly.route('**/_next/static/**/*.js', (route) => route.abort())
    await serverOnly.goto(url)
    await expect(serverOnly.getByRole('heading', { name: 'Calendar', level: 1 })).toBeAttached()
    await expect.poll(() => shapeOf(serverOnly, SKELETON)).not.toBeNull()
    return (await shapeOf(serverOnly, SKELETON))!
  } finally {
    await serverOnly.close()
  }
}

async function calendarShape(page: Page): Promise<Shape> {
  await expect.poll(() => shapeOf(page, CALENDAR)).not.toBeNull()
  return (await shapeOf(page, CALENDAR))!
}

function expectSameShape(server: Shape, calendar: Shape): void {
  for (const part of ['before', 'after', 'height'] as const) {
    expect(
      Math.abs(server[part] - calendar[part]),
      `${part}: the server drew ${server[part]} px, the calendar ${calendar[part]} px`,
    ).toBeLessThanOrEqual(TOLERANCE_PX)
  }
}

test.beforeEach(async () => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await seedFixedEvents(FIXTURES)
  // Its own hours decide which events are hidden, so a changed seed fails here.
  const prefs = await readCalendarPrefs(SEEDED_USER.id)
  expect(prefs).toMatchObject({
    workingHoursStart: WAKE_MINUTES,
    workingHoursEnd: BEDTIME_MINUTES,
  })
})

test('a week with events in the sleeping hours opens at the height the server drew', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP_VIEWPORT)
  await openAfterFirstLoad(page, URL_WITH_ROWS)
  const calendar = await calendarShape(page)
  expect(calendar.before).toBeGreaterThan(0)
  expect(calendar.after).toBeGreaterThan(0)

  expectSameShape(await serverShape(page, URL_WITH_ROWS), calendar)
})

// A finger makes each marker, and so its row, 20 px taller.
test.describe('on a touch screen', () => {
  test.use({ viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true })

  test('a phone holds a place only for the rows of its 3 days', async ({ page }) => {
    await openAfterFirstLoad(page, URL_WITH_ROWS)
    const calendar = await calendarShape(page)
    expect(calendar.before).toBe(0)
    expect(calendar.after).toBeGreaterThanOrEqual(TOUCH_TARGET_PX)

    expectSameShape(await serverShape(page, URL_WITH_ROWS), calendar)
  })
})

test('a week with nothing hidden holds no place for a row', async ({ page }) => {
  await page.setViewportSize(DESKTOP_VIEWPORT)
  await openAfterFirstLoad(page, URL_WITHOUT_ROWS)
  const calendar = await calendarShape(page)
  expect(calendar.before).toBe(0)
  expect(calendar.after).toBe(0)

  expectSameShape(await serverShape(page, URL_WITHOUT_ROWS), calendar)
})
