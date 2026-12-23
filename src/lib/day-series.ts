// A Shift drag-create across days (cybond-specs#26) as ONE weekly series: the
// library fires one create per dragged day in the same task, and this pure
// module decides whether that batch is a series and derives its rule. All day
// math reads LOCAL Date getters (the local-wall-clock invariant in
// docs/agents/calendar.md): the library builds the dragged times that way.
import { localDayDiff } from '@/lib/calendar-shift'
import { localWallClockMinutes } from '@/lib/local-wall-clock'

const MINUTES_PER_HOUR = 60
const DAYS_PER_WEEK = 7
// A span covering this many local days (a whole week or more) is not a
// series: owner ruling, it stays separate events.
const MAX_SERIES_SPAN_DAYS = DAYS_PER_WEEK - 1
// `until` is the last dragged day's local END OF DAY, inclusive, like the
// create dialog's `until` (src/components/forms/event-form-submit.ts).
const END_HOUR = 23
const END_MINUTE = 59
const END_SECOND = 59
const END_MS = 999

/** One dragged day's create, as the library hands it over. */
export interface DayCreateRequest {
  readonly title: string
  readonly start: string
  readonly end: string
  readonly allDay?: boolean
  readonly color?: string
  readonly location?: string
  readonly description?: string
}

/** The weekly rule a multi-day drag stands for. */
export interface DaySeriesRule {
  /** Sunday-first (`Date#getDay()`), sorted. */
  readonly weekdays: readonly number[]
  /** Local minutes since midnight. */
  readonly startMinutes: number
  /** The slot's local wall-clock length, as shown on every dragged day. */
  readonly durationMin: number
  /** The earliest dragged start: the series' first occurrence. */
  readonly anchorStartAt: string
  /** The last dragged day's local end of day. */
  readonly until: Date
}

function sameFields(a: DayCreateRequest, b: DayCreateRequest): boolean {
  return (
    a.title === b.title &&
    a.color === b.color &&
    a.location === b.location &&
    a.description === b.description
  )
}

/**
 * The weekly rule behind a batch of drag-created days, or null when the batch
 * is not a series: fewer than two days, an all-day request, differing fields,
 * start times or wall-clock lengths, two requests on one day, a start off the whole
 * minute, an empty range, or a span of a week or more. Weekly on the dragged
 * weekdays from the first day to `until` reproduces exactly the dragged days,
 * because a span under a week holds each weekday at most once.
 */
export function deriveDaySeries(requests: readonly DayCreateRequest[]): DaySeriesRule | null {
  if (requests.length < 2) return null
  const sorted = [...requests].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
  const first = sorted[0]!
  const firstStart = new Date(first.start)
  const startMinutes = firstStart.getHours() * MINUTES_PER_HOUR + firstStart.getMinutes()
  // The slot's length as shown (#393): on a DST night the real length differs.
  const durationMin = localWallClockMinutes(first.start, first.end)
  if (durationMin <= 0 || !Number.isInteger(durationMin)) return null

  const weekdays = new Set<number>()
  let lastStart = firstStart
  for (const request of sorted) {
    const start = new Date(request.start)
    if (
      request.allDay === true ||
      !sameFields(request, first) ||
      start.getHours() * MINUTES_PER_HOUR + start.getMinutes() !== startMinutes ||
      start.getSeconds() !== 0 ||
      start.getMilliseconds() !== 0 ||
      localWallClockMinutes(request.start, request.end) !== durationMin
    ) {
      return null
    }
    const weekday = start.getDay()
    if (weekdays.has(weekday)) return null
    weekdays.add(weekday)
    lastStart = start
  }

  if (localDayDiff(firstStart, lastStart) >= MAX_SERIES_SPAN_DAYS) return null

  return {
    weekdays: [...weekdays].sort((a, b) => a - b),
    startMinutes,
    durationMin,
    anchorStartAt: firstStart.toISOString(),
    until: new Date(
      lastStart.getFullYear(),
      lastStart.getMonth(),
      lastStart.getDate(),
      END_HOUR,
      END_MINUTE,
      END_SECOND,
      END_MS,
    ),
  }
}
