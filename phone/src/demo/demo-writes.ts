/** Making, changing and deleting events in the demo, by the rules of the server. */
import { z } from 'zod'

import type { CybondSource } from '@/data/source'
import { MAX_DESCRIPTION, MAX_LOCATION, MAX_TITLE } from '@/pure/event-draft'
import { formatTime } from '@/pure/event-time'
import { instantOf, lengthOf, slotOf, type EventTime, type StoredTime } from '@/pure/event-times'
import type { EventDetail } from '@/pure/types'
import { daysBetween } from '@/pure/zone'

import { invalid, notFound, ok, refused } from './demo-answers'
import type { DemoEvent, DemoHabit } from './demo-data'

const CONFLICT = 409
const MINUTES_PER_DAY = 1440
const MS_DIGITS = 3
const COLORS = [
  ...['blue', 'violet', 'indigo', 'teal', 'cyan', 'sky', 'green'],
  ...['lime', 'amber', 'orange', 'red', 'rose', 'pink', 'fuchsia'],
]

const instant = z.iso.datetime({ precision: MS_DIGITS })
const words = (most: number) =>
  z
    .string()
    .trim()
    .max(most)
    .transform((text) => text || null)
    .nullable()

const fields = {
  title: z
    .string()
    .max(MAX_TITLE)
    .refine((title) => title.trim() !== ''),
  startAt: instant,
  endAt: instant,
  allDay: z.boolean(),
  location: words(MAX_LOCATION),
  description: words(MAX_DESCRIPTION),
  color: z.enum(COLORS).nullable(),
  fixed: z.boolean(),
}

const isSpan = ({ startAt, endAt }: StoredTime): boolean =>
  startAt !== null && endAt !== null && Date.parse(endAt) > Date.parse(startAt)

const createSchema = z
  .object({
    id: z.uuid(),
    title: fields.title,
    startAt: fields.startAt,
    endAt: fields.endAt,
    allDay: fields.allDay.default(false),
    location: fields.location.default(null),
    description: fields.description.default(null),
    color: fields.color.default(null),
    fixed: fields.fixed.default(false),
  })
  .refine(isSpan)

/** What a change can hold; the rest of the request is not part of the event. */
const changesSchema = z
  .object(fields)
  .partial()
  .refine((changes) => Object.keys(changes).length > 0)

type Changes = z.output<typeof changesSchema>

/** Whether the event has each of these already. */
function has(event: DemoEvent, wanted: object): boolean {
  const held = event as unknown as Readonly<Record<string, unknown>>
  return Object.entries(wanted).every(([key, value]) => held[key] === value)
}

const timeOf = ({ startAt, endAt, allDay }: StoredTime): StoredTime => ({ startAt, endAt, allDay })

/** As the server answers it: its own colour goes over that of its calendar. */
export function shown(event: DemoEvent): DemoEvent {
  return event.color === null ? event : { ...event, colorHex: null }
}

export interface DemoState {
  readonly events: Map<string, DemoEvent>
  /** The series by id, each a habit. */
  readonly series: Map<string, DemoHabit>
  readonly now: () => Date
  /** The zone of the phone: the wall clock a series keeps to. */
  readonly zone: string
}

type Writes = Pick<
  CybondSource,
  'createEvent' | 'editEvent' | 'deleteEvent' | 'getSeriesDeletePreview'
>

export function createDemoWrites({ events, series, now, zone }: DemoState): Writes {
  const put = (event: DemoEvent): void => void events.set(event.id, event)
  const changedElsewhere = (event: DemoEvent) =>
    refused<never>(CONFLICT, 'event_changed', shown(event))

  /** Of a series: what is still to come. */
  const upcoming = (seriesId: string): readonly DemoEvent[] =>
    [...events.values()].filter(
      (event) =>
        event.seriesId === seriesId &&
        event.status === 'pending' &&
        Date.parse(event.startAt) > now().getTime(),
    )

  /** The same shift on the wall clock for each; their length only when it is another one. */
  function shiftFrom(before: DemoEvent, after: EventTime): (event: DemoEvent) => EventTime {
    const [from, to] = [slotOf(before.startAt, zone), slotOf(after.startAt, zone)]
    const shift = daysBetween(from.day, to.day) * MINUTES_PER_DAY + to.minute - from.minute
    const length = ({ startAt, endAt }: StoredTime): number =>
      lengthOf(startAt!, endAt ?? startAt!, zone)
    const wanted = length(after)
    const isLonger = wanted !== length(before)
    return (event) => {
      const start = slotOf(event.startAt, zone)
      const minute = start.minute + shift
      const end = { day: start.day, minute: minute + (isLonger ? wanted : length(event)) }
      return {
        startAt: instantOf({ day: start.day, minute }, zone),
        endAt: instantOf(end, zone),
        allDay: after.allDay,
      }
    }
  }

  function changeSeries(event: DemoEvent, habit: DemoHabit, changes: Changes, time: EventTime) {
    const { startAt: _start, endAt: _end, allDay: _allDay, ...plain } = changes
    const isMoved = !has(event, time)
    const shifted = shiftFrom(event, time)
    const opens = changes.fixed === false
    for (const one of upcoming(habit.id)) {
      if (one.id === event.id) continue
      const stays = !isMoved || (one.fixed && habit.fixed !== true && !opens)
      put({ ...one, ...plain, ...(stays ? {} : shifted(one)) })
    }
    const every = habit.pattern.replace(/ at .*$/, '')
    const pattern = time.allDay ? every : `${every} at ${formatTime(time.startAt, zone, false)}`
    series.set(habit.id, {
      ...habit,
      title: changes.title ?? habit.title,
      fixed: changes.fixed ?? habit.fixed ?? false,
      pattern: isMoved ? pattern : habit.pattern,
    })
  }

  /** Upcoming sessions that stay when the series goes: fixed on their own, or checked in. */
  const stays = (event: DemoEvent, habit: DemoHabit): boolean =>
    event.checkIn !== null || (event.fixed && habit.fixed !== true)

  return {
    async createEvent(request) {
      const read = createSchema.safeParse(request)
      if (!read.success) return invalid()
      const wanted = read.data
      const held = events.get(wanted.id)
      if (held !== undefined) {
        return has(held, wanted)
          ? ok({ event: shown(held) })
          : refused(CONFLICT, 'already_exists', shown(held))
      }
      const event: DemoEvent = {
        ...wanted,
        status: 'pending',
        tracked: false,
        seriesId: null,
        plan: null,
        hasPlan: false,
        checkIn: null,
        colorHex: null,
      }
      put(event)
      return ok({ event })
    },

    async editEvent(eventId, request) {
      const read = changesSchema.safeParse(request)
      if (!read.success) return invalid()
      const changes = read.data
      const { timeSeen, allowFixed = false } = request
      const seen = timeOf(timeSeen)
      const target = timeOf({ ...seen, ...changes })
      const isTimed = ['startAt', 'endAt', 'allDay'].some((key) => key in changes)
      const isMoved = Object.keys(target).some(
        (key) => target[key as keyof StoredTime] !== seen[key as keyof StoredTime],
      )
      if (isMoved && !isSpan(target)) return invalid()

      const event = events.get(eventId)
      if (event === undefined) return notFound()
      const isSeries = request.scope === 'series'
      if (isSeries && event.seriesId === null) return refused(CONFLICT, 'not_in_series')
      if (isSeries && event.seriesId !== request.seriesSeen) return changedElsewhere(event)
      const habit = isSeries ? series.get(request.seriesSeen) : undefined

      const others = habit === undefined ? [] : upcoming(habit.id)
      const { startAt: _start, endAt: _end, allDay: _allDay, ...plain } = changes
      const isSo = [event, ...others].every((one) => has(one, plain))
      if (isSo && (!isTimed || has(event, target))) {
        return ok({ outcome: 'unchanged', event: shown(event) })
      }
      if (!has(event, seen)) return changedElsewhere(event)
      const isLockAlone = !isSeries && Object.keys(changes).join() === 'fixed'
      if (event.fixed && !allowFixed && !isLockAlone) return refused(CONFLICT, 'event_fixed')
      const meetsFixed = others.some((one) => one.fixed && one.id !== event.id)
      // A yes is about this event, so it covers other fixed ones only from a fixed one.
      const isConfirmed = allowFixed && event.fixed
      if (isMoved && meetsFixed && !isConfirmed && changes.fixed !== false) {
        return refused(CONFLICT, 'series_has_fixed')
      }

      if (habit !== undefined) changeSeries(event, habit, changes, target as EventTime)
      const saved = { ...event, ...changes }
      put(saved)
      return ok({ outcome: 'saved', event: shown(saved) })
    },

    async deleteEvent(eventId, query) {
      const event = events.get(eventId)
      if (event === undefined) return notFound()
      const isAllowed = query.allowFixed === 'true'
      if (query.scope === 'event') {
        if (event.fixed && !isAllowed) return refused(CONFLICT, 'event_fixed')
        events.delete(eventId)
        return ok({ outcome: 'deleted' })
      }

      if (event.seriesId === null) return refused(CONFLICT, 'not_in_series')
      if (event.seriesId !== query.seriesSeen) return changedElsewhere(event)
      const habit = series.get(event.seriesId)!
      if ((event.fixed || habit.fixed) && !isAllowed) return refused(CONFLICT, 'event_fixed')
      for (const one of upcoming(habit.id)) {
        if (!stays(one, habit)) events.delete(one.id)
      }
      for (const one of [...events.values()].filter(({ seriesId }) => seriesId === habit.id)) {
        put({ ...one, seriesId: null, tracked: false })
      }
      series.delete(habit.id)
      return ok({ outcome: 'deleted' })
    },

    async getSeriesDeletePreview(eventId) {
      const event: EventDetail | undefined = events.get(eventId)
      if (event === undefined) return notFound()
      const habit = event.seriesId === null ? undefined : series.get(event.seriesId)
      if (habit === undefined) return refused(CONFLICT, 'not_in_series')
      return ok({
        seriesId: habit.id,
        title: habit.title,
        fixed: habit.fixed ?? false,
        keptSessions: upcoming(habit.id).filter((one) => stays(one, habit)).length,
        keptAddedEvents: 0,
      })
    },
  }
}
