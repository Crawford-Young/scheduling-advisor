import { expect, type Locator, type Page } from '@playwright/test'
import { seededEventStart, type StoredUserEvent } from './database'
import { SEEDED_TODAY_EVENT_TITLE } from './e2e-config'

// Helpers every signed-in calendar spec shares: the week arithmetic that keeps
// each test in its own week, the open-a-view step, and chip lookup.
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const DAYS_PER_WEEK = 7
export const WEEK_MS = DAYS_PER_WEEK * DAY_MS
// Default page clock: 12:20 UTC on the opened date.
const DEFAULT_CLOCK_HOUR_UTC = 12
const DEFAULT_CLOCK_MINUTE_UTC = 20

export type CalendarView = 'day' | '3day' | 'week' | 'month'

const REGION_NAMES: Readonly<Record<CalendarView, string>> = {
  day: 'Day calendar',
  '3day': '3-day calendar',
  week: 'Week calendar',
  month: 'Month calendar',
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function isoDay(ms: number | Date): string {
  return new Date(ms).toISOString().slice(0, 10)
}

export function startOf(event: StoredUserEvent): number {
  if (event.startAt === null) throw new Error(`${event.title} has no start`)
  return event.startAt.getTime()
}

export function endOf(event: StoredUserEvent): number {
  if (event.endAt === null) throw new Error(`${event.title} has no end`)
  return event.endAt.getTime()
}

/** The Sunday (00:00 UTC) of the seeded week, the one the seeded "today" event sits in. */
export async function thisSunday(): Promise<number> {
  const seeded = await seededEventStart(SEEDED_TODAY_EVENT_TITLE)
  const day = Date.UTC(seeded.getUTCFullYear(), seeded.getUTCMonth(), seeded.getUTCDate())
  return day - seeded.getUTCDay() * DAY_MS
}

/** The Sunday (00:00 UTC) of the week `weeksAfterSeeded` weeks after the seeded one. */
export async function sundayOf(weeksAfterSeeded: number): Promise<number> {
  return (await thisSunday()) + weeksAfterSeeded * WEEK_MS
}

interface OpenOptions {
  readonly theme?: 'light' | 'dark'
  /** The page clock; defaults to 12:20 UTC on `date`. */
  readonly now?: number
  /** Also wait for the network to go idle once the region shows. */
  readonly settleNetwork?: boolean
}

/**
 * Opens `view` on `date` (a UTC midnight) and returns its region, once the
 * route's loading to page view transition is over: while it runs the browser
 * hit-tests every press to <html>, so a drag, hover or click would land nowhere.
 */
export async function openCalendar(
  page: Page,
  view: CalendarView,
  date: number,
  options: OpenOptions = {},
): Promise<Locator> {
  const { theme } = options
  if (theme !== undefined) {
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  }
  const defaultNow = date + DEFAULT_CLOCK_HOUR_UTC * HOUR_MS + DEFAULT_CLOCK_MINUTE_UTC * MINUTE_MS
  await page.clock.setFixedTime(new Date(options.now ?? defaultNow))
  await page.goto(`/calendar?view=${view}&date=${isoDay(date)}`)
  if (theme !== undefined) {
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  }
  const region = page.getByRole('region', { name: REGION_NAMES[view], exact: true })
  await expect(region).toBeVisible()
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
  )
  if (options.settleNetwork === true) await page.waitForLoadState('networkidle')
  return region
}

/**
 * A chip for `title`: in a column view its name is the title, then a comma and
 * the time range ("<title> , 10:00–10:30 AM", plus ", locked"/", selected"; from
 * `@crawfordyoung/ui` 0.52.0 the visible start is no longer read twice); in a
 * marker's list it is the title, a space, then the range ("<title> 3:00–4:00 AM").
 */
export function chip(region: Locator, title: string): Locator {
  return region.getByRole('button', { name: new RegExp(`^${escapeRegExp(title)}(\\s*,)? \\d`) })
}
