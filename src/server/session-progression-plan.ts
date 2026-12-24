// What a check-in on a series session changes, worked out from the rows as
// read: no database here (src/server/session-progression.ts reads and writes).
// One template per track, the series' own plan and each weekday plan beside it,
// takes the step; the upcoming sessions then take their track's items whole.
// The rules are in docs/agents/sessions-and-check-ins.md.
import { dropMarks, findItem, mapItems, sameItem, withoutMark } from '@/lib/edited-marks'
import {
  detailBlocksSchema,
  findExerciseBlock,
  parseStoredDetails,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import type { DayVariant } from '@/lib/schemas/series-variants'
import {
  checkInResultsSchema,
  type CheckInResult,
  type CheckInResults,
  type SessionItem,
  type SessionRoute,
} from '@/lib/schemas/session-plan'
import {
  DEFAULT_TIME_ZONE,
  localWeekday,
  MINUTES_PER_HOUR,
  zonedWallClock,
} from '@/lib/series-generation'
import {
  hasAmounts,
  isRecorded,
  isWithinOneStep,
  plannedSeconds,
  progressRoute,
} from '@/lib/session-progression'
import type { ProgressionInput } from './session-progression'

const DAYS_PER_WEEK = 7
const MS_PER_DAY = 86_400_000
const SECONDS_PER_MINUTE = 60
const EVERY_WEEKDAY: readonly number[] = Array.from({ length: DAYS_PER_WEEK }, (_, day) => day)

export interface ProgressionSeries {
  readonly timeZone: string | null
  /** The weekdays the series runs; null for every day. */
  readonly weekdays: readonly number[] | null
  readonly startMinutes: number
  readonly durationMin: number
  /** As stored: it may no longer read. */
  readonly details: unknown
  readonly dayVariants: readonly DayVariant[]
}

/** Another session of the series, as stored. */
export interface ProgressionSession {
  readonly id: string
  readonly startAt: Date
  readonly status: string
  readonly details: unknown
  readonly checkIn: { readonly routeId: string | null; readonly results: unknown } | null
}

/** The new details of one session, beside the ones they were worked out from. */
export interface PlannedSession {
  readonly id: string
  readonly stored: unknown
  readonly details: readonly DetailBlock[]
}

export interface PlannedProgression {
  readonly seriesChanged: boolean
  readonly details: unknown
  readonly dayVariants: readonly DayVariant[]
  readonly sessions: readonly PlannedSession[]
}

/** The plan a session follows: its weekday's own, or the series' for the others. */
interface Track {
  /** Null for the series' own plan. */
  readonly weekday: number | null
  readonly details: readonly DetailBlock[]
  /** The length its work must fit: the shortest event among its days. */
  readonly minutes: number
}

interface PlacedSession extends ProgressionSession {
  readonly plan: readonly DetailBlock[]
  /** Null when it was dragged off its slot, and no longer says which one it had. */
  readonly own: Track | null
}

/** One route of the checked-in session: its results before this save and after it. */
interface RouteChange {
  readonly route: SessionRoute
  readonly before: CheckInResults
  readonly after: CheckInResults
}

/** What a route leads to on one track, item by item, by its results before this save and after it. */
interface RouteSteps extends RouteChange {
  readonly reached: readonly SessionItem[]
  readonly next: readonly SessionItem[]
}

function resultOf(results: CheckInResults, itemId: string): CheckInResult | undefined {
  return results.find((result) => result.itemId === itemId)
}

function hasRecorded(results: CheckInResults, itemId: string): boolean {
  return isRecorded(resultOf(results, itemId))
}

/** The route of this save, and the one an earlier save was on, whose step is taken back. */
function routeChanges({ details, routeId, results, previous }: ProgressionInput): RouteChange[] {
  const before = previous?.routeId === routeId ? previous.results : []
  const saved = [{ id: routeId, before, after: results }]
  if (previous?.routeId && previous.routeId !== routeId) {
    saved.push({ id: previous.routeId, before: previous.results, after: [] })
  }
  const routes = findExerciseBlock(details)?.plan.routes ?? []
  return saved.flatMap(({ id, ...change }) => {
    const route = routes.find((one) => one.id === id)
    const isAnyRecorded = [...change.before, ...change.after].some(isRecorded)
    return route !== undefined && isAnyRecorded ? [{ route, ...change }] : []
  })
}

/** The shortest event among the days that follow the series' own plan. */
function sharedMinutes({ weekdays, durationMin, dayVariants }: ProgressionSeries): number {
  const days = weekdays?.length ? weekdays : EVERY_WEEKDAY
  const lengths = days.flatMap((day) => {
    const variant = dayVariants.find(({ weekday }) => weekday === day)
    return variant?.details === undefined ? [variant?.durationMin ?? durationMin] : []
  })
  return Math.min(...lengths)
}

/**
 * Finds the track of a session by its start. In a series with several, one that
 * is not on a slot has none: the row does not say which it was dragged from, and
 * a guess from its items could move another weekday's plan.
 */
function trackFinder(series: ProgressionSeries): (startAt: Date) => Track | null {
  const base: Track = {
    weekday: null,
    details: parseStoredDetails(series.details, 'series'),
    minutes: sharedMinutes(series),
  }
  const ofWeekdays = series.dayVariants.flatMap(({ weekday, details, durationMin }): Track[] =>
    details === undefined
      ? []
      : [
          {
            weekday,
            details: parseStoredDetails(details, 'series'),
            minutes: durationMin ?? series.durationMin,
          },
        ],
  )
  return (startAt) => {
    if (ofWeekdays.length === 0) return base
    const { year, month, day, hour, minute } = zonedWallClock(
      series.timeZone ?? DEFAULT_TIME_ZONE,
      startAt,
    )
    const weekday = localWeekday(year, month, day)
    const runs = !series.weekdays?.length || series.weekdays.includes(weekday)
    const variant = series.dayVariants.find((one) => one.weekday === weekday)
    const slot = variant?.startMinutes ?? series.startMinutes
    if (!runs || hour * MINUTES_PER_HOUR + minute !== slot) return null
    return ofWeekdays.find((track) => track.weekday === weekday) ?? base
  }
}

/**
 * The item of another session that counts for one on `track`. A dragged session
 * can be of any track, so its item counts wherever it is a step away.
 */
function countingItem(
  { plan, own }: PlacedSession,
  track: Track,
  routeId: string,
  item: SessionItem,
): SessionItem | undefined {
  const theirs = findItem(plan, routeId, item.id)
  if (theirs === undefined || theirs.edited) return undefined
  return (own ? own === track : isWithinOneStep(theirs, item)) ? theirs : undefined
}

/** The local calendar day, as a number that goes up by one a day. */
function dayNumber(timeZone: string | null, instant: Date): number {
  const { year, month, day } = zonedWallClock(timeZone ?? DEFAULT_TIME_ZONE, instant)
  return Date.UTC(year, month, day) / MS_PER_DAY
}

/** What each route of this check-in leads to on a track. */
function stepsOn(
  track: Track,
  changes: readonly RouteChange[],
  { startAt }: ProgressionInput,
  sessions: readonly PlacedSession[],
  timeZone: string | null,
): RouteSteps[] {
  const lastDay = dayNumber(timeZone, startAt)
  const week = sessions.filter(
    (one) => one.startAt <= startAt && dayNumber(timeZone, one.startAt) > lastDay - DAYS_PER_WEEK,
  )
  return changes.map((change) => {
    const { route, before, after } = change
    const isByHand = (itemId: string): boolean =>
      route.items.some(({ id, edited }) => id === itemId && edited === true)
    // What a person set for this day alone says nothing about the plan that grows.
    const planned = route.items.map((item) =>
      item.edited ? (findItem(track.details, route.id, item.id) ?? item) : item,
    )
    const weekOf = (itemId: string): SessionItem[] =>
      planned
        .filter(({ id }) => id === itemId)
        .flatMap((item) => [
          item,
          ...week.flatMap((one) => countingItem(one, track, route.id, item) ?? []),
        ])
    const stepped = (results: CheckInResults): readonly SessionItem[] =>
      progressRoute(
        { ...route, items: planned },
        results.filter(({ itemId }) => !isByHand(itemId)),
        weekOf,
        track.minutes,
      ).items
    return { ...change, reached: stepped(before), next: stepped(after) }
  })
}

/** One item of the template, before this check-in ever moved it and after it. */
interface Move {
  readonly current: SessionItem
  /** `current` with the step of an earlier save taken back. */
  readonly from: SessionItem
  readonly to: SessionItem
}

/**
 * What each move leaves on a plan that has to fit the length of the event: `to`,
 * or `from` when there is no room for it. Those that need no room go first.
 */
function fitted(
  template: readonly SessionItem[],
  moves: readonly Move[],
  minutes: number,
): [SessionItem, SessionItem][] {
  const startOf = (item: SessionItem): SessionItem =>
    moves.find(({ current }) => current === item)?.from ?? item
  let seconds = template.reduce((sum, item) => sum + plannedSeconds(startOf(item).dose), 0)
  const added = ({ from, to }: Move): number => plannedSeconds(to.dose) - plannedSeconds(from.dose)
  // A step that already stands had its room when it was made.
  const needsRoom = (move: Move): boolean => added(move) > 0 && !sameItem(move.to, move.current)
  const inOrder = [...moves.filter((move) => !needsRoom(move)), ...moves.filter(needsRoom)]
  return inOrder.flatMap((move): [SessionItem, SessionItem][] => {
    const fits = !needsRoom(move) || seconds + added(move) <= minutes * SECONDS_PER_MINUTE
    if (fits) seconds += added(move)
    const left = fits ? move.to : move.from
    return sameItem(left, move.current) ? [] : [[move.current, left]]
  })
}

/** The items of the template this check-in moves, each with what takes its place. */
function movedItems(
  { startAt }: ProgressionInput,
  track: Track,
  steps: readonly RouteSteps[],
  sessions: readonly PlacedSession[],
): Map<SessionItem, SessionItem> {
  const later = sessions.flatMap((session) => {
    const results = checkInResultsSchema.safeParse(session.checkIn?.results)
    return session.startAt > startAt && results.success
      ? [{ session, routeId: session.checkIn?.routeId, results: results.data }]
      : []
  })

  return new Map(
    steps.flatMap(({ route, before, after, reached, next }) => {
      const moves = route.items.flatMap((item, at): Move[] => {
        const current = findItem(track.details, route.id, item.id)
        if (item.edited || current === undefined) return []
        const wasRecorded = hasRecorded(before, item.id)
        if (!wasRecorded && !hasRecorded(after, item.id)) return []
        // A later session already moved this item on: an older one never rewrites it.
        const isMovedOn = later.some(
          ({ session, routeId, results }) =>
            routeId === route.id &&
            hasRecorded(results, item.id) &&
            countingItem(session, track, route.id, item) !== undefined,
        )
        if (isMovedOn) return []
        const isTheirs = sameItem(item, current)
        const wasMoved = wasRecorded && !sameItem(reached[at]!, item)
        const isWhereItLed = wasMoved && sameItem(reached[at]!, current)
        // With no amounts there is nothing to go by: only this check-in's own step goes back.
        if (!isWhereItLed && !hasAmounts(item, resultOf(after, item.id))) return []
        const mayMove = current.edited
          ? // Set by hand since this check-in moved it: it stands.
            isTheirs && !wasMoved
          : isTheirs || isWhereItLed || isWithinOneStep(item, current)
        if (!mayMove) return []
        const from = isWhereItLed ? item : current
        return [{ current, from, to: withoutMark(next[at]!) }]
      })
      const routes = findExerciseBlock(track.details)?.plan.routes ?? []
      const template = routes.find(({ id }) => id === route.id)?.items ?? []
      return fitted(template, moves, track.minutes)
    }),
  )
}

/** `details` with `change` on its items; null when nothing changes or the schema refuses it. */
function changedList(
  details: readonly DetailBlock[],
  change: (item: SessionItem, routeId: string) => SessionItem,
): DetailBlock[] | null {
  let isChanged = false
  const next = mapItems(details, (item, routeId) => {
    const to = change(item, routeId)
    isChanged ||= to !== item
    return to
  })
  const checked = detailBlocksSchema.safeParse(next)
  return isChanged && checked.success ? checked.data : null
}

/** What this check-in writes on the series and its upcoming sessions. */
export function planProgression(
  input: ProgressionInput,
  series: ProgressionSeries,
  sessions: readonly ProgressionSession[],
): PlannedProgression {
  const kept = { details: series.details, dayVariants: series.dayVariants }
  const changes = routeChanges(input)
  if (changes.length === 0) return { seriesChanged: false, ...kept, sessions: [] }

  const trackAt = trackFinder(series)
  const placed = sessions.map((session): PlacedSession => {
    const plan = parseStoredDetails(session.details, 'event')
    return { ...session, plan, own: trackAt(session.startAt) }
  })
  const track = trackAt(input.startAt)
  const steps = track && stepsOn(track, changes, input, placed, series.timeZone)
  const moved = track && steps && movedItems(input, track, steps, placed)
  const template = track && changedList(track.details, (item) => moved?.get(item) ?? item)

  const upcoming = placed.filter(
    ({ startAt, status, checkIn }) =>
      startAt > input.startAt && startAt > input.now && status === 'pending' && checkIn === null,
  )
  const planned = upcoming.flatMap(({ id, details: stored, plan, own }): PlannedSession[] => {
    if (own === null) return []
    const source = dropMarks(template !== null && own === track ? template : own.details)
    const details = changedList(plan, (item, routeId) => {
      const current = findItem(source, routeId, item.id)
      return item.edited || current === undefined || sameItem(item, current) ? item : current
    })
    return details === null ? [] : [{ id, stored, details }]
  })

  if (track === null || template === null)
    return { seriesChanged: false, ...kept, sessions: planned }
  const isBase = track.weekday === null
  return {
    seriesChanged: true,
    details: isBase ? template : series.details,
    dayVariants: isBase
      ? series.dayVariants
      : series.dayVariants.map((own) =>
          own.weekday === track.weekday ? { ...own, details: template } : own,
        ),
    sessions: planned,
  }
}
