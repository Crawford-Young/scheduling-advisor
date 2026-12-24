import type { CalendarViewKind, WeekCalendarDayCount } from '@crawfordyoung/ui'
import { z } from 'zod'
import { localDayDiff } from '@/lib/calendar-shift'

/**
 * The calendar's view kinds and the date arithmetic behind its header
 * (cybond-specs#18). Pure and local-wall-clock throughout: every day is a
 * local `Date` built from year/month/day parts, never an ISO substring or a
 * multiple of 24h, so a DST change never shifts a day.
 */

export type CalendarView = 'day' | '3day' | 'week' | 'month'

/**
 * The sleeping-hours switch (the desktop toggle, the phone view menu's item):
 * it reads as what it shows, on = the shaded sleeping hours are visible.
 */
export const SLEEP_TOGGLE_LABEL = 'Show sleeping hours'

/**
 * The localStorage key holding the view last picked at this width (owner
 * ruling, cybond-specs#18): phone and desktop widths remember apart, so a
 * phone-width pick never changes what a desktop-width window opens on.
 */
export function calendarViewStorageKey(phone: boolean): string {
  return `cybond:calendar-view:${phone ? 'phone' : 'desktop'}`
}

/**
 * The key every width shared before that split. Never read; the calendar
 * removes it on load so no device keeps the stale value.
 */
export const RETIRED_CALENDAR_VIEW_STORAGE_KEY = 'cybond:calendar-view'

/** The retired 4-day view (old links, bookmarks, a stored view), read as 3 days. */
const LEGACY_FOUR_DAY = '4day'

const viewSchema = z.union([
  z.enum(['day', '3day', 'week', 'month'] as const satisfies readonly CalendarView[]),
  z.literal(LEGACY_FOUR_DAY).transform((): CalendarView => '3day'),
])
const DAYS_PER_WEEK = 7
const THREE_DAYS = 3

/** A view the library draws as day columns (`WeekCalendarView`), i.e. all but Month. */
export type ColumnView = Exclude<CalendarView, 'month'>

/** Days each column view steps and shows: the library's `dayCount`. */
export const VIEW_DAYS: Readonly<Record<ColumnView, WeekCalendarDayCount>> = {
  day: 1,
  '3day': THREE_DAYS,
  week: DAYS_PER_WEEK,
}

/** A `?view=` value, or `undefined` when it names no view. */
export function parseViewParam(value: string | null | undefined): CalendarView | undefined {
  return viewSchema.safeParse(value).data
}

/**
 * The view a fresh calendar opens in: the URL's, else the one this device
 * remembered at this width (`stored`), else Week on desktop and 3 days on a phone.
 */
export function initialView(
  urlView: CalendarView | undefined,
  stored: string | null,
  phone: boolean,
): CalendarView {
  return urlView ?? parseViewParam(stored) ?? (phone ? '3day' : 'week')
}

function localDay(date: Date, offsetDays = 0): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offsetDays)
}

/**
 * 3 days are centred on their anchor (owner ruling, "yesterday, today, and
 * day after"): they show it with one day either side. Week is a rolling window
 * (#754) whose anchor is its second day: one day before it, five after.
 */
const THREE_DAY_LEAD = -1
const WEEK_LEAD = -1

/** Days a column view's window starts before its anchor. */
const VIEW_LEAD: Readonly<Record<ColumnView, number>> = {
  day: 0,
  '3day': THREE_DAY_LEAD,
  week: WEEK_LEAD,
}

/**
 * The anchor that shows `now` (Today, and a calendar opened with no date):
 * today in every view, so 3 days are yesterday, today and tomorrow, and Week
 * is yesterday to today + 5.
 */
export function todayAnchor(now: Date): Date {
  return localDay(now)
}

/**
 * The `date` the library's grid takes for a column view, the window's first
 * day: it draws `dayCount` days from that day, so 3 days and Week hand it the
 * day before their anchor.
 */
export function gridStart(view: ColumnView, anchor: Date): Date {
  return localDay(anchor, VIEW_LEAD[view])
}

/** The anchor a grid `date` the library reports (a swipe) stands for: `gridStart` reversed. */
export function anchorFromGridStart(view: ColumnView, start: Date): Date {
  return localDay(start, -VIEW_LEAD[view])
}

/**
 * The `?date=` a view's URL stores (#754, owner spec): Week stores its
 * window's first day; Day, 3 days and Month store the anchor itself.
 */
export function urlDate(view: CalendarView, anchor: Date): Date {
  return view === 'week' ? gridStart(view, anchor) : localDay(anchor)
}

/**
 * The anchor a URL's `?date=` names: `urlDate` reversed. A date with no
 * `?view=` (a date-only link from search or a session breadcrumb) names the
 * day to show, so it is the anchor in every view (Week puts it second).
 */
export function anchorFromUrlDate(view: CalendarView | undefined, date: Date): Date {
  return view === 'week' ? anchorFromGridStart(view, date) : localDay(date)
}

/**
 * The library's `CalendarViewSwitcher` knows a 4-day kind but no 3-day one,
 * so 3 days rides in that slot under its own label.
 */
export const SWITCHER_LABELS: Readonly<Partial<Record<CalendarViewKind, string>>> = {
  [LEGACY_FOUR_DAY]: '3 days',
}

/** The switcher value showing `view`. */
export function toSwitcherValue(view: CalendarView): CalendarViewKind {
  return view === '3day' ? LEGACY_FOUR_DAY : view
}

/** The view a switcher pick names. */
export function fromSwitcherValue(value: CalendarViewKind): CalendarView {
  return value === LEGACY_FOUR_DAY ? '3day' : value
}

export interface ViewRange {
  /** First shown local day (midnight). */
  readonly start: Date
  /** Last shown local day (midnight, inclusive). */
  readonly end: Date
}

/**
 * The local days a view shows around its anchor (3 days: the anchor is the
 * middle one; Week: the second of seven).
 */
export function viewRange(view: CalendarView, anchor: Date): ViewRange {
  if (view === 'month') {
    return {
      start: new Date(anchor.getFullYear(), anchor.getMonth(), 1),
      end: new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0),
    }
  }
  const start = gridStart(view, anchor)
  return { start, end: localDay(start, VIEW_DAYS[view] - 1) }
}

/** Where a day sits in a view's grid: its week row (Month only, else 0) and day column. */
export interface PickedCell {
  readonly row: number
  readonly column: number
}

/**
 * The cell `day` takes in the grid the library draws for `view` at `anchor`
 * (cybond-specs#27), or null when that grid does not show it. Column views
 * count columns from the range's first day (Week: the day before its anchor,
 * whatever the weekday); Month places it in the library's Sunday-first grid,
 * whose leading and trailing days of other months never count.
 */
export function pickedCell(view: CalendarView, anchor: Date, day: Date): PickedCell | null {
  const { start, end } = viewRange(view, anchor)
  const offset = localDayDiff(start, day)
  if (offset < 0 || localDayDiff(day, end) < 0) return null
  if (view !== 'month') return { row: 0, column: offset }
  const index = start.getDay() + offset
  return { row: Math.floor(index / DAYS_PER_WEEK), column: index % DAYS_PER_WEEK }
}

/** The anchor one range earlier (`-1`) or later (`1`); a month step keeps the day, clamped. */
export function stepAnchor(view: CalendarView, anchor: Date, direction: 1 | -1): Date {
  if (view !== 'month') return localDay(anchor, VIEW_DAYS[view] * direction)
  const month = anchor.getMonth() + direction
  const lastDay = new Date(anchor.getFullYear(), month + 1, 0).getDate()
  return new Date(anchor.getFullYear(), month, Math.min(anchor.getDate(), lastDay))
}

const LOCALE = 'en-US'
const dayTitle = new Intl.DateTimeFormat(LOCALE, {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})
const monthTitle = new Intl.DateTimeFormat(LOCALE, { month: 'long', year: 'numeric' })
const monthDay = new Intl.DateTimeFormat(LOCALE, { month: 'short', day: 'numeric' })
const monthDayYear = new Intl.DateTimeFormat(LOCALE, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})

/** `Dec 27, ’26`: a year in two digits, for a narrow header. */
const monthDayShortYear = new Intl.DateTimeFormat(LOCALE, {
  month: 'short',
  day: 'numeric',
  year: '2-digit',
})

function withShortYear(date: Date): string {
  return monthDayShortYear.format(date).replace(', ', ', ’')
}

/**
 * The header title: the day, the range (each month and year named once) or the
 * month. `narrow` shortens the years of a range across New Year, the one title
 * too long for a phone.
 */
export function rangeTitle(view: CalendarView, anchor: Date, narrow = false): string {
  if (view === 'day') return dayTitle.format(anchor)
  if (view === 'month') return monthTitle.format(anchor)
  const { start, end } = viewRange(view, anchor)
  if (start.getFullYear() !== end.getFullYear()) {
    const format = narrow ? withShortYear : (date: Date) => monthDayYear.format(date)
    return `${format(start)} – ${format(end)}`
  }
  const tail = start.getMonth() === end.getMonth() ? String(end.getDate()) : monthDay.format(end)
  return `${monthDay.format(start)} – ${tail}, ${end.getFullYear()}`
}

export type ShortcutAction =
  ViewShortcut | TodayShortcut | StepShortcut | CreateShortcut | SearchShortcut | HelpShortcut

interface ViewShortcut {
  readonly type: 'view'
  readonly view: CalendarView
}

interface TodayShortcut {
  readonly type: 'today'
}

interface StepShortcut {
  readonly type: 'step'
  readonly direction: 1 | -1
}

interface CreateShortcut {
  readonly type: 'create'
}

interface SearchShortcut {
  readonly type: 'search'
}

interface HelpShortcut {
  readonly type: 'help'
}

const NEXT: ShortcutAction = { type: 'step', direction: 1 }
const PREVIOUS: ShortcutAction = { type: 'step', direction: -1 }

/** Google-Calendar-style keys (Q7a). Lowercase only: Shift+letter is not a shortcut. */
const SHORTCUTS: Readonly<Record<string, ShortcutAction>> = {
  d: { type: 'view', view: 'day' },
  x: { type: 'view', view: '3day' },
  w: { type: 'view', view: 'week' },
  m: { type: 'view', view: 'month' },
  t: { type: 'today' },
  j: NEXT,
  n: NEXT,
  ArrowRight: NEXT,
  k: PREVIOUS,
  p: PREVIOUS,
  ArrowLeft: PREVIOUS,
  c: { type: 'create' },
  '/': { type: 'search' },
  '?': { type: 'help' },
}

/** The action a `KeyboardEvent.key` triggers, if any. */
export function shortcutFor(key: string): ShortcutAction | undefined {
  return Object.hasOwn(SHORTCUTS, key) ? SHORTCUTS[key] : undefined
}

/** True when a key press is typing into a field, so no shortcut may claim it. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
}
