// Pure core of the daily reflection (cybond-specs#29): the viewer's day, the
// "did / didn't" check-in on each of its events, and the prompt that hands the
// day to Cy. No server dependencies, so the query, the action and the UI share it.
//
// Storage (no migration): a day check-in is one `check_ins` row per event with
// `route_id` NULL and exactly one result for the whole event,
// `{ itemId: WHOLE_EVENT_ITEM_ID, status: 'done' | 'skipped', note? }`. A row
// with a route is a detailed session check-in, shown read-only here.
import { z } from 'zod'
import { addCalendarDays, wallClockToUtc, zonedWallClock } from '@/lib/series-generation'
import { MAX_NOTE_LENGTH, type CheckInResults } from '@/lib/schemas/session-plan'
import type { DayRating } from '@/lib/day-rating'

/** Most events one day check-in lists and saves. */
export const MAX_DAY_EVENTS = 50

/** The single result id of a whole-event (day) check-in. */
export const WHOLE_EVENT_ITEM_ID = '__event__'

/** The read-only wording for a day check-in's two answers. */
export const DAY_DID_LABEL = 'Did it'
export const DAY_DIDNT_LABEL = "Didn't"

/** `startReflectionChat`'s refusal without a token; the chat route's own code for it. */
export const NO_TOKENS_ERROR = 'insufficient_tokens'

/** `saveDayCheckInChanges`' refusal for an event a detailed session check-in answers. */
export const SESSION_CHECK_IN_ERROR = 'Check this session in on its session page'

/** A goal value was sent for an event with no stored answer. */
export const CHECK_IN_FIRST_ERROR = 'Save the check-in first'

export type DayAnswer = 'did' | 'didnt'

export interface DayBounds {
  readonly start: Date
  readonly end: Date
}

export interface DayReflectionEvent {
  readonly id: string
  readonly title: string
  readonly timeLabel: string
  readonly answer: DayAnswer | null
  readonly note: string
  /** A saved check-in (day or session) answers this event. */
  readonly checkedIn: boolean
  /** Answered by a detailed session check-in: read-only here, never overwritten. */
  readonly sessionCheckIn: boolean
}

export interface DayReflection {
  readonly dayLabel: string
  /** The viewer's local date, `YYYY-MM-DD`: the day a rating saves against. */
  readonly date: string
  /** The day's private 1-5 rating (cybond-specs#34). Never part of the Cy prompt. */
  readonly rating: DayRating | null
  readonly events: readonly DayReflectionEvent[]
}

/** One of the viewer's events on the day, as the query reads it. */
export interface DayEventRow {
  readonly id: string
  readonly title: string
  readonly startAt: Date
  readonly allDay: boolean
}

/** A stored check-in; `results` is null when the stored value no longer parses. */
export interface StoredCheckIn {
  readonly routeId: string | null
  readonly results: CheckInResults | null
}

/** The viewer's local midnight to the next local midnight (23 or 25 h across DST). */
export function zonedDayBounds(now: Date, timeZone: string): DayBounds {
  const today = zonedWallClock(timeZone, now)
  const next = addCalendarDays(today.year, today.month, today.day, 1)
  return {
    start: wallClockToUtc(timeZone, today.year, today.month, today.day, 0, 0, 0, 0),
    end: wallClockToUtc(timeZone, next.year, next.month, next.day, 0, 0, 0, 0),
  }
}

// ICU puts a narrow no-break space before AM/PM; prompts and tests want plain ones.
function plainSpaces(text: string): string {
  return text.replace(/\s/g, ' ')
}

/** "Monday, December 7" in the viewer's zone. */
export function formatDayLabel(now: Date, timeZone: string): string {
  return now.toLocaleDateString('en-US', {
    timeZone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  })
}

/** "9:30 AM" (or "09:30" on the 24-hour clock) in the viewer's zone, or "All day". */
export function formatEventTime(
  startAt: Date,
  allDay: boolean,
  timeZone: string,
  use24h: boolean,
): string {
  if (allDay) return 'All day'
  return plainSpaces(
    startAt.toLocaleTimeString('en-US', {
      timeZone,
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: use24h ? 'h23' : 'h12',
    }),
  )
}

/** The chat title, matching other daily check-ins but dated in the viewer's zone. */
export function dailyCheckInTitle(now: Date, timeZone: string): string {
  const date = now.toLocaleDateString('en-US', {
    timeZone,
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  })
  return `${date} daily check-in`
}

const dayEntrySchema = z.strictObject({
  eventId: z.guid(),
  answer: z.enum(['did', 'didnt']),
  note: z.string().trim().max(MAX_NOTE_LENGTH).optional(),
})

const onePerEvent = (entries: readonly { readonly eventId: string }[]): boolean =>
  new Set(entries.map((e) => e.eventId)).size === entries.length
const ONE_PER_EVENT_ERROR = 'Each event may appear at most once'

/** Whole answers: an entry replaces the event's answer and its note (none sent clears it). */
export const saveDayCheckInSchema = z.strictObject({
  entries: z
    .array(dayEntrySchema)
    .min(1)
    .max(MAX_DAY_EVENTS)
    .refine(onePerEvent, ONE_PER_EVENT_ERROR),
})
export type SaveDayCheckInInput = z.infer<typeof saveDayCheckInSchema>

const dayChangeSchema = dayEntrySchema
  .partial({ answer: true })
  .refine((e) => e.answer !== undefined || e.note !== undefined, 'Nothing to save')

/** Changes: an entry names its answer, its note or both; a part it leaves out is kept as stored. */
export const saveDayCheckInChangesSchema = z.strictObject({
  entries: z
    .array(dayChangeSchema)
    .min(1)
    .max(MAX_DAY_EVENTS)
    .refine(onePerEvent, ONE_PER_EVENT_ERROR),
})
export type DayCheckInChange = z.infer<typeof dayChangeSchema>

/** The stored results of a whole-event check-in; an empty note is dropped. */
export function wholeEventResults(answer: DayAnswer, note: string | undefined): CheckInResults {
  const status = answer === 'did' ? 'done' : 'skipped'
  return [
    note === undefined || note === ''
      ? { itemId: WHOLE_EVENT_ITEM_ID, status }
      : { itemId: WHOLE_EVENT_ITEM_ID, status, note },
  ]
}

interface WholeEventCheckIn {
  readonly answer: DayAnswer
  readonly note: string
}

/** A whole-event check-in read back, or null for any other shape. */
export function readWholeEventCheckIn(
  routeId: string | null,
  results: CheckInResults,
): WholeEventCheckIn | null {
  const [only] = results
  if (routeId !== null || results.length !== 1 || only!.itemId !== WHOLE_EVENT_ITEM_ID) return null
  return { answer: only!.status === 'skipped' ? 'didnt' : 'did', note: only!.note ?? '' }
}

/** A session check-in counts as did when any item was done or partly done. */
export function sessionAnswer(results: CheckInResults): DayAnswer {
  return results.some((r) => r.status !== 'skipped') ? 'did' : 'didnt'
}

/**
 * What a stored check-in answers, day or session (the Events page's series
 * events, cybond-specs#57): null with none, or when it no longer reads.
 */
export function storedCheckInAnswer(checkIn: StoredCheckIn | null): DayAnswer | null {
  if (checkIn === null || checkIn.results === null) return null
  if (checkIn.routeId !== null) return sessionAnswer(checkIn.results)
  return readWholeEventCheckIn(null, checkIn.results)?.answer ?? null
}

const UNANSWERED = { answer: null, note: '', checkedIn: false } as const

/** One event of the day with what its stored check-in (if any) says. */
export function toReflectionEvent(
  row: DayEventRow,
  checkIn: StoredCheckIn | null,
  timeZone: string,
  use24h: boolean,
): DayReflectionEvent {
  const base = {
    id: row.id,
    title: row.title,
    timeLabel: formatEventTime(row.startAt, row.allDay, timeZone, use24h),
  }
  if (checkIn === null) return { ...base, ...UNANSWERED, sessionCheckIn: false }
  if (checkIn.routeId !== null) {
    return checkIn.results === null
      ? { ...base, ...UNANSWERED, sessionCheckIn: true }
      : {
          ...base,
          answer: sessionAnswer(checkIn.results),
          note: '',
          checkedIn: true,
          sessionCheckIn: true,
        }
  }
  const whole = checkIn.results === null ? null : readWholeEventCheckIn(null, checkIn.results)
  if (whole === null) return { ...base, ...UNANSWERED, sessionCheckIn: false }
  return { ...base, ...whole, checkedIn: true, sessionCheckIn: false }
}

/** The events the day check-in answers: every one a session check-in does not. */
export function answerableEvents(reflection: DayReflection): readonly DayReflectionEvent[] {
  return reflection.events.filter((e) => !e.sessionCheckIn)
}

/** Today's check-in is saved once any answerable event has a stored answer. */
export function isDayCheckedIn(answerable: readonly DayReflectionEvent[]): boolean {
  return answerable.some((e) => e.checkedIn)
}

// Titles and notes are the person's own text; one line each keeps the list a list.
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function describeEvent(event: DayReflectionEvent): string {
  const head = `- ${event.timeLabel} ${oneLine(event.title)}: `
  if (!event.checkedIn || event.answer === null) return `${head}not checked in.`
  const done = event.answer === 'did' ? 'did it.' : "didn't do it."
  const note = oneLine(event.note)
  return note === '' ? `${head}${done}` : `${head}${done} Note: ${note}`
}

const REFLECTION_ASK =
  'Help me improve my schedule going forward, and help me work through anything that frustrated me today.'

/** The first message of the reflection chat: the day, event by event, then the ask. */
export function buildReflectionPrompt(reflection: DayReflection): string {
  const lines =
    reflection.events.length === 0
      ? ['- Nothing was on my calendar.']
      : reflection.events.map(describeEvent)
  return [`Here is how my day went (${reflection.dayLabel}):`, ...lines, '', REFLECTION_ASK].join(
    '\n',
  )
}
