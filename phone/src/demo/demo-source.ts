/**
 * The demo: made-up events kept in memory, answering as the API would. Nothing leaves the phone,
 * and what is changed or checked in is forgotten with the source.
 */
import { z } from 'zod'

import type { SaveCheckInRequest } from '@/api/contract'
import type { ApiResult, CybondSource } from '@/data/source'
import type { CheckIn, Dose, EventDetail, ItemActual, ScheduleEvent } from '@/pure/types'
import { addDays, localDateOf, todayIn, weekStartOf } from '@/pure/days'
import { daysBetween } from '@/pure/zone'

import { invalid, notFound, ok, refused } from './demo-answers'
import { createDemoCy } from './demo-cy'
import { createDemoData, type DemoEvent } from './demo-data'
import { createDemoFriends } from './demo-friends'
import { createDemoWrites, shown } from './demo-writes'

// The server's limits (docs/api/api-v1.schema.json and the save itself).
const LONGEST_SPAN_DAYS = 6
const FIRST_YEAR = 2000
const LAST_YEAR = 2100
const YEAR_DIGITS = 4
const MAX_NOTE_LENGTH = 500
const MAX_RESULTS = 50
const MAX_MINUTES_AHEAD = 5
const MS_PER_MINUTE = 60_000
/** A dose done per side records left then right. */
const SIDES = 2

export interface DemoSourceOptions {
  readonly now?: () => Date
  readonly timeZone?: string
}

const planMismatch = <T>(): ApiResult<T> => refused(409, 'plan_mismatch')

function isDate(value: string): boolean {
  const year = Number(value.slice(0, YEAR_DIGITS))
  return z.iso.date().safeParse(value).success && year >= FIRST_YEAR && year <= LAST_YEAR
}

function isZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

const eachOnce = (ids: readonly string[]): boolean => new Set(ids).size === ids.length

/** Whether the server would read the body at all. */
function isReadable(request: SaveCheckInRequest): boolean {
  if (!z.iso.datetime().safeParse(request.checkedInAt).success) return false
  if (request.kind === 'day') return (request.note?.trim().length ?? 0) <= MAX_NOTE_LENGTH
  const { results } = request
  return (
    results.length > 0 &&
    results.length <= MAX_RESULTS &&
    eachOnce(results.map((result) => result.itemId)) &&
    results.every(
      ({ actual, note }) =>
        (note === undefined || (note.length > 0 && note.length <= MAX_NOTE_LENGTH)) &&
        (actual?.kind !== 'circuit' || eachOnce((actual.parts ?? []).map((part) => part.partId))),
    )
  )
}

function checkInFrom(request: SaveCheckInRequest, checkedInAt: string): CheckIn {
  if (request.kind === 'day') {
    const note = request.note?.trim() || null
    return { kind: 'day', answer: request.answer, note, checkedInAt }
  }
  const { routeId, results } = request
  const answer = results.some((result) => result.status !== 'skipped') ? 'did' : 'didnt'
  return { kind: 'session', answer, routeId, results, checkedInAt }
}

const sortedKeys = (_: string, value: unknown): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    : value

/** Whether two check-ins say the same, whenever they were tapped. */
const says = (checkIn: CheckIn): string =>
  JSON.stringify({ ...checkIn, checkedInAt: '' }, sortedKeys)

/** Sets and holds record one value for each, or one for each side of each. */
function countFits(dose: Dose, actual: ItemActual, perSide: boolean | undefined): boolean {
  const sides = perSide ? SIDES : 1
  if (dose.kind === 'sets' && actual.kind === 'sets') {
    return actual.reps.length === dose.sets * sides
  }
  if (dose.kind === 'hold' && actual.kind === 'hold') {
    return actual.holdSec.length === dose.holds * sides
  }
  return true
}

function actualFits(dose: Dose, actual: ItemActual): boolean {
  if (actual.kind !== dose.kind) return false
  if (actual.kind !== 'circuit' || dose.kind !== 'circuit') {
    return countFits(dose, actual, dose.perSide)
  }
  return (actual.parts ?? []).every(({ partId, actual: done }) => {
    const part = dose.parts.find((p) => p.id === partId)
    return (
      part !== undefined &&
      done.kind === part.dose.kind &&
      // A per-side circuit runs every part on each side.
      countFits(part.dose, done, part.dose.perSide || dose.perSide)
    )
  })
}

function fitsPlan(event: DemoEvent, request: SaveCheckInRequest): boolean {
  if (request.kind === 'day') return true
  const route = event.plan?.routes.find((r) => r.id === request.routeId)
  return (
    route !== undefined &&
    request.results.every(({ itemId, actual }) => {
      const item = route.items.find((i) => i.id === itemId)
      return item !== undefined && (actual === undefined || actualFits(item.dose, actual))
    })
  )
}

export function createDemoSource(options: DemoSourceOptions = {}): CybondSource {
  const now = options.now ?? ((): Date => new Date())
  const zone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const data = createDemoData(now(), zone)
  const events = new Map(data.events.map((event) => [event.id, event]))
  const series = new Map(data.habits.map((habit) => [habit.id, habit]))
  const inStartOrder = (): DemoEvent[] =>
    [...events.values()].sort((a, b) => a.startAt.localeCompare(b.startAt))
  const writes = createDemoWrites({ events, series, now, zone })

  return {
    // Friends.
    ...createDemoFriends(now, zone),

    getProfile: async () => ok(data.profile),

    async getSchedule({ from, to, timeZone = zone }) {
      const span = daysBetween(from, to)
      const dates = isDate(from) && isDate(to) && span >= 0 && span <= LONGEST_SPAN_DAYS
      if (!isZone(timeZone) || !dates) return invalid()
      const found = inStartOrder().flatMap((event): ScheduleEvent[] => {
        const localDate = localDateOf(event.startAt, timeZone)
        if (localDate < from || localDate > to) return []
        const { description: _description, plan: _plan, ...fields } = shown(event)
        return [{ ...fields, localDate }]
      })
      return ok({ timeZone, from, to, events: found, truncated: false })
    },

    async getEvent(eventId) {
      const event = events.get(eventId)
      return event ? ok<EventDetail>(shown(event)) : notFound()
    },

    async getHabits({ timeZone = zone } = {}) {
      if (!isZone(timeZone)) return invalid()
      const at = now()
      const today = todayIn(at.getTime(), timeZone)
      const weekStart = weekStartOf(today)
      const weekEnd = addDays(weekStart, LONGEST_SPAN_DAYS)
      const habits = [...series.values()]
        .map(({ fixed: _fixed, ...habit }) => {
          const sessions = inStartOrder().filter((event) => event.seriesId === habit.id)
          const completedThisWeek = sessions.filter((event) => {
            const date = localDateOf(event.startAt, timeZone)
            return event.status === 'completed' && date >= weekStart && date <= weekEnd
          }).length
          const next = sessions.find((event) => Date.parse(event.startAt) > at.getTime())
          return { ...habit, completedThisWeek, nextStartAt: next?.startAt ?? null }
        })
        .sort((a, b) => a.title.localeCompare(b.title))
      return ok({ timeZone, weekStart, weekEnd, habits })
    },

    async saveCheckIn(eventId, request) {
      if (!isReadable(request)) return invalid()
      const at = now().getTime()
      const tapped = Date.parse(request.checkedInAt)
      if (tapped - at > MAX_MINUTES_AHEAD * MS_PER_MINUTE) return refused(400, 'clock_ahead')
      const event = events.get(eventId)
      if (!event) return notFound()
      const stored = event.checkIn
      // A tap a little ahead of this clock counts as now.
      const checkIn = checkInFrom(request, new Date(Math.min(tapped, at)).toISOString())
      if (stored && Date.parse(stored.checkedInAt) >= Date.parse(checkIn.checkedInAt)) {
        const outcome = says(stored) === says(checkIn) ? 'unchanged' : 'kept_newer'
        return ok({ outcome, checkIn: stored })
      }
      if (stored?.kind === 'session' && request.kind === 'day') {
        return refused(409, 'session_check_in_exists')
      }
      if (!fitsPlan(event, request)) return planMismatch()
      const status = checkIn.answer === 'did' ? 'completed' : 'pending'
      events.set(eventId, { ...event, status, checkIn })
      return ok({ outcome: 'saved', checkIn })
    },

    ...writes,
    cy: createDemoCy({ events, writes, now, zone }),
  }
}
