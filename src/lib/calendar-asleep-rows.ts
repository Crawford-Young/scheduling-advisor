import {
  anchorFromUrlDate,
  gridStart,
  initialView,
  todayAnchor,
  VIEW_DAYS,
  type CalendarView,
} from '@/lib/calendar-view'
import { windowHours, type DayWindow } from '@/lib/calendar-windows'
import { zonedWallClock } from '@/lib/series-generation'

/**
 * Which of the library's "N while asleep" rows the calendar opens with (#819),
 * worked out on the server so the skeleton it renders can hold their place: a
 * row over the grid when a shown day holds events that end by wake, one under
 * it when a shown day holds events that start at bedtime or later.
 */

const MS_PER_DAY = 86_400_000
const MINUTES_PER_HOUR = 60
const MINUTES_PER_DAY = 1440
/** No zone's calendar day is further than this from the UTC one. */
const ZONE_SLACK_DAYS = 1

export interface AsleepRows {
  readonly before: boolean
  readonly after: boolean
}

/** The rows per width: a phone opens on 3 days and a desktop on a week. */
export interface AsleepRowsByWidth {
  readonly phone: AsleepRows
  readonly desktop: AsleepRows
}

export interface AsleepRowsQuery {
  readonly events: readonly {
    readonly start: string
    readonly end: string
    readonly allDay: boolean | null
  }[]
  /** The validated `?view=` and `?date=`; absent means the width's own view, and today. */
  readonly view: CalendarView | undefined
  readonly date: string | undefined
  /** Awake windows in fractional hours (`calendarDayWindows`). */
  readonly dayWindows: readonly DayWindow[]
  readonly timeZone: string
  readonly now: Date
}

const NO_ROWS: AsleepRows = { before: false, after: false }

/** A calendar day as a count of days, so days compare and step as whole numbers. */
function dayNumber(year: number, month: number, day: number): number {
  return Date.UTC(year, month, day) / MS_PER_DAY
}

interface ZonedMinute {
  readonly day: number
  readonly minute: number
}

/** An instant's day and whole minute of the day, seconds dropped as the grid drops them, in `timeZone`. */
function zonedMinute(timeZone: string, instantMs: number): ZonedMinute {
  const wall = zonedWallClock(timeZone, new Date(instantMs))
  return {
    day: dayNumber(wall.year, wall.month, wall.day),
    minute: wall.hour * MINUTES_PER_HOUR + wall.minute,
  }
}

/** The day the calendar opens on, as a local `Date` built from its parts (`calendar-view`'s form). */
function openingAnchor({ view, date, timeZone, now }: AsleepRowsQuery): Date {
  if (date !== undefined) return anchorFromUrlDate(view, new Date(`${date}T00:00:00`))
  const today = zonedWallClock(timeZone, now)
  return todayAnchor(new Date(today.year, today.month, today.day))
}

function rowsFor(query: AsleepRowsQuery, phone: boolean): AsleepRows {
  // The view this device remembers is in its localStorage, out of the server's reach.
  const view = initialView(query.view, null, phone)
  if (view === 'month') return NO_ROWS
  const start = gridStart(view, openingAnchor(query))
  const firstDay = dayNumber(start.getFullYear(), start.getMonth(), start.getDate())
  const lastDay = firstDay + VIEW_DAYS[view] - 1
  const hours = windowHours(query.dayWindows)
  const wake = hours.from * MINUTES_PER_HOUR
  const bedtime = hours.to * MINUTES_PER_HOUR

  let before = false
  let after = false
  for (const event of query.events) {
    if (event.allDay) continue
    // Every event is fetched, so the far ones are dropped before the costlier zone lookup.
    const startMs = Date.parse(event.start)
    const endMs = Date.parse(event.end)
    if (endMs / MS_PER_DAY < firstDay - ZONE_SLACK_DAYS) continue
    if (startMs / MS_PER_DAY > lastDay + 1 + ZONE_SLACK_DAYS) continue
    const from = zonedMinute(query.timeZone, startMs)
    const to = zonedMinute(query.timeZone, endMs)
    // An event that ends as a day begins has no piece on it. The day's first instant is
    // not always 00:00 (some zones' clocks skip midnight), so the instant before decides.
    const lastPiece = Math.max(from.day, zonedMinute(query.timeZone, endMs - 1).day)
    // The library cuts an event at each midnight and hides or draws each piece on its own.
    for (let day = Math.max(from.day, firstDay); day <= Math.min(lastPiece, lastDay); day++) {
      const pieceStart = day === from.day ? from.minute : 0
      const pieceEnd = day === to.day ? to.minute : MINUTES_PER_DAY
      if (pieceStart >= bedtime) after = true
      else if (pieceStart < wake && pieceEnd <= wake) before = true
    }
  }
  return { before, after }
}

export function asleepRowsByWidth(query: AsleepRowsQuery): AsleepRowsByWidth {
  return { phone: rowsFor(query, true), desktop: rowsFor(query, false) }
}
