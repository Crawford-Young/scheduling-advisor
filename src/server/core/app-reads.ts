import {
  MAX_API_SCHEDULE_EVENTS,
  idSchema,
  planSchema,
  type ApiCheckIn,
  type ApiEvent,
  type ApiHabit,
  type ApiHabits,
  type ApiPlan,
  type ApiProfile,
  type ApiSchedule,
  type ApiScheduleEvent,
  type HabitsQuery,
  type ScheduleQuery,
} from '@/lib/api-v1/contract'
import { localDateKey } from '@/lib/check-in-prompt'
import { shiftDate } from '@/lib/day-rating'
import { importedEventColor, type ImportedColors } from '@/lib/google-import'
import type { Habit } from '@/lib/habits'
import { formatSeriesLabel } from '@/lib/pattern-label'
import { NOT_FOUND } from '@/lib/refusals'
import { resolveExerciseBlock } from '@/lib/session-plan-format'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'
import { zonedWeekKey } from '@/lib/weekly-fit'
import { appAccountId } from '@/server/core/app-account-id'
import { toApiCheckIn } from '@/server/core/app-check-in-shape'
import {
  READ_FAILED,
  checkInRow,
  checkInRows,
  eventRow,
  guarded,
  personRow,
  profilePrefs,
  readsOn24hClock,
  scheduleRows,
  storedTimeZone,
  trackedSeries,
  type EventRow,
  type ReadResult,
  type SeriesRow,
} from '@/server/core/read-rows'
import { importedColors } from '@/server/google-import/links'

// The read core of `/api/v1`, the phone app's API (cybond-specs#67,
// docs/agents/api-v1.md). A PLAIN module, never 'use server' and never
// client-reachable: `userId` is the one the bearer token names, and every
// query binds it, so an id that is not the caller's answers `Not found` like a
// missing one. It shares its queries with the MCP read core (read-rows.ts) and
// nothing after them: the app gets the person's text as they typed it and the
// plan as data, where a model gets safe, flattened lines (reads.ts). Answers
// are built field by field, in the contract's shapes, so sharing fields never
// leave. The queries come in parsed by the contract's own
// schemas (src/server/api-v1/endpoint.ts).

/** One row past the answer is asked for, so a cut is known without a count query. */
const CUT_PROBE_ROWS = 1
const DAYS_AFTER_SUNDAY = 6

/** A stored plan without the marks only the server reads; its order is the page's. */
function toApiPlan(details: unknown): ApiPlan | null {
  const block = resolveExerciseBlock(details)
  return block === null ? null : planSchema.parse(block.plan)
}

type EventFields = Omit<ApiScheduleEvent, 'startAt' | 'localDate' | 'hasPlan'>

const NO_IMPORTED_COLORS: ImportedColors = { events: new Map(), series: new Map() }

/**
 * The calendar page's colour read, for `userId`'s own rows. An event with a
 * colour of its own never takes a calendar's, so rows that all have one need
 * no read.
 */
async function colorsFor(userId: string, rows: readonly EventRow[]): Promise<ImportedColors> {
  return rows.some((row) => row.color === null) ? importedColors(userId) : NO_IMPORTED_COLORS
}

function toEventFields(
  row: EventRow,
  checkIn: ApiCheckIn | null,
  colors: ImportedColors,
): EventFields {
  return {
    id: row.id,
    title: row.title,
    endAt: row.endAt?.toISOString() ?? null,
    allDay: row.allDay,
    status: row.status,
    fixed: row.fixed,
    tracked: row.tracked,
    seriesId: row.seriesId,
    location: row.location,
    color: row.color,
    colorHex: importedEventColor(row, colors),
    remindMinutesBefore: row.remindMinutesBefore,
    checkIn,
  }
}

/** What Today and the session page need to know about the person, and no more. */
export async function getAppProfileFor(userId: string): Promise<ReadResult<ApiProfile>> {
  return guarded<ApiProfile>('getAppProfileFor', userId, async () => {
    const [user, prefs] = await Promise.all([personRow(userId), profilePrefs(userId)])
    // Only a person deleted since their token was checked: it is refused from the next call on.
    if (user === undefined) return { error: READ_FAILED }
    return {
      data: {
        id: appAccountId(userId),
        name: user.name,
        timeZone: resolveViewerTimeZone(user.timezone),
        massUnit: user.massUnit,
        distanceUnit: user.distanceUnit,
        use24h: prefs.use24h,
        remindersEnabled: prefs.remindersEnabled,
      },
    }
  })
}

/**
 * `userId`'s events that start on the local dates `from` to `to`, each with
 * its check-in, in start order. The dates are read in `timeZone` when given,
 * else in the user's stored zone; the answer names the zone it used.
 */
export async function getAppScheduleFor(
  userId: string,
  { from, to, timeZone: asked }: ScheduleQuery,
): Promise<ReadResult<ApiSchedule>> {
  return guarded('getAppScheduleFor', userId, async () => {
    const timeZone = asked ?? (await storedTimeZone(userId))
    const found = await scheduleRows(
      userId,
      { from, to, timeZone },
      MAX_API_SCHEDULE_EVENTS + CUT_PROBE_ROWS,
    )
    const rows = found.slice(0, MAX_API_SCHEDULE_EVENTS)
    const [checkIns, colors] = await Promise.all([
      checkInRows(
        userId,
        rows.map((row) => row.id),
      ),
      colorsFor(userId, rows),
    ])
    const byEvent = new Map(checkIns.map((row) => [row.eventId, row]))
    const toScheduleEvent = (row: EventRow): ApiScheduleEvent => {
      // Every event in a schedule has a start: the range is on `startAt`.
      const startAt = row.startAt as Date
      const checkIn = byEvent.get(row.id)
      return {
        ...toEventFields(row, checkIn === undefined ? null : toApiCheckIn(checkIn), colors),
        startAt: startAt.toISOString(),
        localDate: localDateKey(startAt, timeZone),
        hasPlan: resolveExerciseBlock(row.details) !== null,
      }
    }
    return {
      data: {
        timeZone,
        from,
        to,
        events: rows.map(toScheduleEvent),
        truncated: found.length > MAX_API_SCHEDULE_EVENTS,
      },
    }
  })
}

/**
 * One of `userId`'s events with its plan and check-in. An id that is not
 * theirs, does not exist or is no id at all answers `Not found`, and its
 * check-in is never looked up.
 */
export async function getAppEventFor(
  userId: string,
  eventId: unknown,
): Promise<ReadResult<ApiEvent>> {
  const id = idSchema.safeParse(eventId)
  if (!id.success) return { error: NOT_FOUND }

  return guarded<ApiEvent>('getAppEventFor', userId, async () => {
    const row = await eventRow(userId, id.data)
    if (row === undefined) return { error: NOT_FOUND }
    const [checkIn, colors] = await Promise.all([
      checkInRow(userId, row.id),
      colorsFor(userId, [row]),
    ])
    const plan = toApiPlan(row.details)
    return {
      data: {
        ...toEventFields(row, checkIn === undefined ? null : toApiCheckIn(checkIn), colors),
        startAt: row.startAt?.toISOString() ?? null,
        description: row.description,
        hasPlan: plan !== null,
        plan,
      },
    }
  })
}

/** The pattern words leave out the series' last day: the server cannot name it in the app's zone. */
function toApiHabit(habit: Habit<SeriesRow>, use24h: boolean): ApiHabit {
  return {
    id: habit.id,
    title: habit.title,
    pattern: formatSeriesLabel({ ...habit.series, until: null }, use24h),
    weeklyTarget: habit.fit.target,
    completedThisWeek: habit.fit.completed,
    nextStartAt: habit.nextStartAt?.toISOString() ?? null,
  }
}

/**
 * `userId`'s habits with this week's count and the next session: the numbers
 * the Events page shows. "This week" is the Sunday to Saturday that holds now,
 * in `timeZone` when given, else in the user's stored zone.
 */
export async function getAppHabitsFor(
  userId: string,
  { timeZone: asked }: HabitsQuery,
): Promise<ReadResult<ApiHabits>> {
  return guarded('getAppHabitsFor', userId, async () => {
    const timeZone = asked ?? (await storedTimeZone(userId))
    const now = new Date()
    const [habits, use24h] = await Promise.all([
      trackedSeries(userId, now, timeZone),
      readsOn24hClock(userId),
    ])
    const weekStart = zonedWeekKey(now, timeZone)
    return {
      data: {
        timeZone,
        weekStart,
        weekEnd: shiftDate(weekStart, DAYS_AFTER_SUNDAY),
        habits: habits.map((habit) => toApiHabit(habit, use24h)),
      },
    }
  })
}
