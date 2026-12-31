// The `/api/v1` contract (cybond-specs#67): every request and response of the
// phone app's API, as Zod schemas. Pure module, no server imports: the routes
// answer in these shapes and `docs/api/api-v1.schema.json` is generated from
// them (`just api-schema`), so both sides are held to one description.
// Rules, limits and examples: docs/agents/api-v1.md.
//
// Requests are strict: an unknown key is refused. Answers are open: a new
// field may be added to one without a new version, so a client must ignore
// fields it does not know. A field is never removed, renamed or given another
// meaning under `/api/v1`, and a closed list never gains a value there. The
// plan is the stored shape itself, so a new kind of dose or diagram shape fails
// the drift test: decide there what v1 answers for it.
import { z } from 'zod'
import { daysBefore } from '@/lib/day-rating'
import { STORED_EVENT_COLORS } from '@/lib/event-colors'
import { changesTime, instantMs } from '@/lib/event-time-change'
import { MAX_DESCRIPTION_LENGTH, MAX_LOCATION_LENGTH, MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import type { EventTime } from '@/lib/time-changed'
import { localDateSchema, namedZoneSchema } from '@/lib/schemas/local-date'
import {
  MAX_ITEMS_PER_ROUTE,
  MAX_NOTE_LENGTH,
  MAX_ROUTES,
  checkInResultsSchema,
  sessionItemSchema,
  sessionPlanSchema,
  sessionRouteSchema,
} from '@/lib/schemas/session-plan'
import { storable, TEXT_RULE } from '@/lib/storable-text'

export const API_V1_PATH = '/api/v1'

/** The longest span one schedule read covers, both end dates included. */
export const MAX_API_SCHEDULE_DAYS = 7
/** The most events one schedule read answers. */
export const MAX_API_SCHEDULE_EVENTS = 500

/** How many minutes a tap's moment may be ahead of the server's clock. */
export const MAX_MINUTES_AHEAD = 5

/** An instant carries milliseconds, as `Date.toISOString()` writes it. */
const INSTANT_PRECISION = 3

/**
 * The first year, in UTC, an instant of a request may be in. A year below 100
 * is not read back from the database as itself, and no calendar entry needs one
 * this early. Answers have no such floor: a read returns any stored event.
 */
export const MIN_REQUEST_YEAR = 1900
const YEAR_DIGITS = 4
const REQUEST_YEAR_RULE = `The year must be ${MIN_REQUEST_YEAR} or later`

function hasRequestYear(instant: string): boolean {
  return Number(instant.slice(0, YEAR_DIGITS)) >= MIN_REQUEST_YEAR
}

// ── Errors ────────────────────────────────────────────────────────────────────

export const API_ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'not_found',
  'method_not_allowed',
  'no_start_time',
  'plan_mismatch',
  'session_check_in_exists',
  'clock_ahead',
  'already_exists',
  'not_saved',
  'event_changed',
  'event_fixed',
  'not_in_series',
  'series_has_fixed',
  'series_merged',
  'series_repeats_by_date',
  'series_days_differ',
  'series_past_midnight',
  'payload_too_large',
  'unsupported_media_type',
  'too_many_requests',
  'server_error',
] as const

export const apiErrorCodeSchema = z
  .enum(API_ERROR_CODES)
  .describe(
    'On a check-in, every code of status 400, 404 or 409 is final: sending the same request again does not help. Show the person, load the event again, and drop the request. `clock_ahead` is final until the clock of the phone is right; the person then checks in again, with a new `checkedInAt`. On a calendar write they are final too: load the event again (`event_changed` and `already_exists` carry it), or ask the person (`event_fixed`), and make a new request from that.',
  )
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>

/** The one HTTP status each code answers with. */
export const API_ERROR_STATUS = {
  invalid_request: 400,
  unauthorized: 401,
  not_found: 404,
  method_not_allowed: 405,
  no_start_time: 409,
  plan_mismatch: 409,
  session_check_in_exists: 409,
  clock_ahead: 400,
  already_exists: 409,
  not_saved: 409,
  event_changed: 409,
  event_fixed: 409,
  not_in_series: 409,
  series_has_fixed: 409,
  series_merged: 409,
  series_repeats_by_date: 409,
  series_days_differ: 409,
  series_past_midnight: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  too_many_requests: 429,
  server_error: 500,
} as const satisfies Readonly<Record<ApiErrorCode, number>>

// ── Shared pieces ─────────────────────────────────────────────────────────────

export const idSchema = z.guid().describe('A stable id: it survives a move, an edit and a rename')
export const instantSchema = z.iso
  .datetime({ precision: INSTANT_PRECISION })
  .describe('A UTC instant with milliseconds: 2027-01-04T15:30:00.000Z')
export const answeredDateSchema = z.iso
  .date()
  .describe('A local date, YYYY-MM-DD, in the `timeZone` of the answer')
const answeredZoneSchema = z.string().describe('An IANA time zone name: America/Chicago')
const askedZoneSchema = namedZoneSchema
  .optional()
  .describe('The IANA zone the dates are read in. Left out: the zone stored for the person.')

// ── Profile ───────────────────────────────────────────────────────────────────

export const profileSchema = z.object({
  id: z
    .string()
    .min(1)
    .describe(
      'An opaque string, stable for one person: it tells two accounts on one phone apart. Not usable in any other request.',
    ),
  name: z.string().nullable(),
  timeZone: answeredZoneSchema,
  massUnit: z.enum(['kg', 'lb']),
  distanceUnit: z.enum(['km', 'mi']),
  use24h: z.boolean().describe('Whether times are shown on a 24-hour clock'),
  remindersEnabled: z
    .boolean()
    .describe(
      'Whether the person has reminders turned on; false until they turn them on. Only answered: no request changes it.',
    ),
})
export type ApiProfile = z.infer<typeof profileSchema>

// ── Session plan ──────────────────────────────────────────────────────────────

// The stored shapes, without the marks only the server reads.
export const planItemSchema = sessionItemSchema.omit({ edited: true })
export type ApiPlanItem = z.infer<typeof planItemSchema>

export const planRouteSchema = sessionRouteSchema.extend({
  items: z.array(planItemSchema).nonempty().max(MAX_ITEMS_PER_ROUTE),
})
export type ApiPlanRoute = z.infer<typeof planRouteSchema>

export const planSchema = sessionPlanSchema.extend({
  routes: z
    .array(planRouteSchema)
    .nonempty()
    .max(MAX_ROUTES)
    .describe('In display order. One route: no choice. Several: the person picks one.'),
})
export type ApiPlan = z.infer<typeof planSchema>

// ── Check-ins ─────────────────────────────────────────────────────────────────

const answerSchema = z.enum(['did', 'didnt'])
const storedAtSchema = instantSchema.describe('When it was checked in, or last changed')

export const dayCheckInSchema = z.object({
  kind: z.literal('day'),
  answer: answerSchema,
  note: z.string().nullable(),
  checkedInAt: storedAtSchema,
})

export const sessionCheckInSchema = z.object({
  kind: z.literal('session'),
  answer: answerSchema.describe('`did` when any item was done or partly done'),
  routeId: sessionRouteSchema.shape.id.describe('The route it was done on, as it was then'),
  results: checkInResultsSchema,
  checkedInAt: storedAtSchema,
})

export const checkInSchema = z
  .discriminatedUnion('kind', [dayCheckInSchema, sessionCheckInSchema])
  .describe('An event holds at most one check-in: a yes or no, or a plan checked in by item.')
export type ApiCheckIn = z.infer<typeof checkInSchema>

/** Whether every text anywhere in `value` can be stored. */
function holdsStorableText(value: unknown): boolean {
  if (typeof value === 'string') return storable(value)
  if (typeof value !== 'object' || value === null) return true
  return Object.values(value).every(holdsStorableText)
}

const checkedInAtSchema = z.iso
  .datetime({ precision: INSTANT_PRECISION, abort: true })
  .refine(hasRequestYear, REQUEST_YEAR_RULE)
  .describe(
    `The moment the person tapped, a UTC instant with milliseconds, in the year ${MIN_REQUEST_YEAR} or later. Send the same one on every retry. One up to ${MAX_MINUTES_AHEAD} minutes ahead of the server counts as now; one further ahead is refused with \`clock_ahead\`, and nothing is written.`,
  )

export const saveDayCheckInRequestSchema = z.strictObject({
  kind: z.literal('day'),
  answer: answerSchema,
  note: z.string().trim().max(MAX_NOTE_LENGTH).refine(storable, TEXT_RULE).nullable().optional(),
  checkedInAt: checkedInAtSchema,
})
export type SaveDayCheckInRequest = z.infer<typeof saveDayCheckInRequestSchema>

export const saveSessionCheckInRequestSchema = z.strictObject({
  kind: z.literal('session'),
  routeId: sessionRouteSchema.shape.id.refine(storable, TEXT_RULE),
  results: checkInResultsSchema
    .min(1)
    .refine(holdsStorableText, TEXT_RULE)
    .describe('One entry per item, each `itemId` at most once'),
  checkedInAt: checkedInAtSchema,
})
export type SaveSessionCheckInRequest = z.infer<typeof saveSessionCheckInRequestSchema>

export const saveCheckInRequestSchema = z.discriminatedUnion('kind', [
  saveDayCheckInRequestSchema,
  saveSessionCheckInRequestSchema,
])
export type SaveCheckInRequest = z.infer<typeof saveCheckInRequestSchema>

export const saveCheckInResponseSchema = z.object({
  outcome: z
    .enum(['saved', 'unchanged', 'kept_newer'])
    .describe(
      '`saved`: this check-in was written. `unchanged`: the same one was already stored, at or after `checkedInAt`. `kept_newer`: the stored one was checked in or changed at or after `checkedInAt`, and was kept. All three mean the request is done and must not be sent again.',
    ),
  checkIn: checkInSchema.describe('The check-in the event holds now'),
})
export type SaveCheckInResponse = z.infer<typeof saveCheckInResponseSchema>

// ── Events ────────────────────────────────────────────────────────────────────

const eventFields = {
  id: idSchema,
  title: z.string().describe("The person's own text, as they typed it"),
  endAt: instantSchema.nullable(),
  allDay: z.boolean(),
  status: z.enum(['pending', 'completed']),
  fixed: z.boolean().describe('Locked by the person: shown with a lock, never moved for them'),
  tracked: z.boolean().describe('A session of a habit'),
  seriesId: idSchema.nullable().describe('The series it belongs to; null for a one-off event'),
  location: z.string().nullable(),
  color: z
    .string()
    .nullable()
    .describe(
      `Its own colour by name (${STORED_EVENT_COLORS.join(', ')}). Draw it when \`colorHex\` is null; when both are null, or the name is one the client does not know, draw the default colour`,
    ),
  colorHex: z
    .string()
    .regex(/^#[0-9a-f]{6}$/)
    .nullable()
    .describe(
      'The colour of the Google calendar an imported event came from, as `#rrggbb`. When set, draw the event in it, as the web calendar does. Null on an event with a colour of its own (`color`), so the two are never both set, and on an event with no calendar colour',
    ),
  remindMinutesBefore: z
    .number()
    .int()
    .min(0)
    .nullable()
    .describe(
      'How many minutes before its start the event reminds, as stored: 0 is at the start, null is no reminder. An all-day event may hold a number too, but nobody is reminded of one: skip it. Only answered: no request takes it.',
    ),
  hasPlan: z.boolean().describe('Whether `GET /events/{eventId}` answers a plan'),
  checkIn: checkInSchema.nullable(),
}

export const scheduleEventSchema = z.object({
  ...eventFields,
  startAt: instantSchema,
  localDate: answeredDateSchema.describe(
    'The local date it starts on, in the `timeZone` of the answer',
  ),
})
export type ApiScheduleEvent = z.infer<typeof scheduleEventSchema>

export const eventSchema = z.object({
  ...eventFields,
  startAt: instantSchema.nullable().describe('Null: it has no time, and takes no check-in'),
  description: z.string().nullable(),
  plan: planSchema.nullable(),
})
export type ApiEvent = z.infer<typeof eventSchema>

export const scheduleQuerySchema = z
  .strictObject({
    from: localDateSchema.describe('The first local date, YYYY-MM-DD'),
    to: localDateSchema.describe(
      `The last local date, included; at most ${MAX_API_SCHEDULE_DAYS} days in all`,
    ),
    timeZone: askedZoneSchema,
  })
  .refine(({ from, to }) => daysBefore(from, to) >= 0, '`to` must not be before `from`')
  .refine(
    ({ from, to }) => daysBefore(from, to) < MAX_API_SCHEDULE_DAYS,
    `The range may cover at most ${MAX_API_SCHEDULE_DAYS} days`,
  )
export type ScheduleQuery = z.infer<typeof scheduleQuerySchema>

export const scheduleSchema = z.object({
  timeZone: answeredZoneSchema,
  from: answeredDateSchema,
  to: answeredDateSchema,
  events: z
    .array(scheduleEventSchema)
    .max(MAX_API_SCHEDULE_EVENTS)
    .describe('Every event that starts on those dates, in start order'),
  truncated: z
    .boolean()
    .describe(`More than ${MAX_API_SCHEDULE_EVENTS} matched: ask for fewer days to read the rest`),
})
export type ApiSchedule = z.infer<typeof scheduleSchema>

/** What went wrong, in the shape every refusal of `/api/v1` has. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: apiErrorCodeSchema,
    message: z.string().describe('Plain English, for logs. Decide by `code`, never by this text.'),
  }),
  event: eventSchema
    .optional()
    .describe(
      'The event as it is stored now. Only with `event_changed` and `already_exists`, and always there with them.',
    ),
})
export type ApiError = z.infer<typeof apiErrorSchema>

// ── Calendar writes ────────────────────────────────────────────────────

const askedInstantSchema = z.iso
  .datetime({ precision: INSTANT_PRECISION, abort: true })
  .refine(hasRequestYear, REQUEST_YEAR_RULE)
  .describe(
    `A UTC instant with milliseconds, in the year ${MIN_REQUEST_YEAR} or later: 2027-01-04T15:30:00.000Z`,
  )

/** A text field of the form: trimmed, and null when nothing is left. */
const optionalText = (maxLength: number) =>
  z
    .string()
    .trim()
    .max(maxLength)
    .refine(storable, TEXT_RULE)
    .transform((text) => (text === '' ? null : text))
    .nullable()

const askedTitleSchema = z
  .string()
  .max(MAX_TITLE_LENGTH)
  .refine((title) => title.trim() !== '', 'Title required')
  .refine(storable, TEXT_RULE)
  .describe('Stored as typed; not blank')
const askedAllDaySchema = z
  .boolean()
  .describe(
    'An all-day event still carries both instants: 00:00 of its day to 23:59 of the same day, on the clock of the phone',
  )
const askedFieldsShape = {
  location: optionalText(MAX_LOCATION_LENGTH).optional(),
  description: optionalText(MAX_DESCRIPTION_LENGTH).optional(),
  color: z.enum(STORED_EVENT_COLORS).nullable().optional().describe('Null: the default colour'),
  fixed: z.boolean().optional().describe('Locked: later changes to it ask first (`allowFixed`)'),
}

interface AskedTime {
  readonly startAt?: string
  readonly endAt?: string
  readonly allDay?: boolean
}

/** The time an edit asks for: what it sends, over the time it was made on. */
export function editedTime(asked: AskedTime, seen: EventTime): EventTime {
  return {
    startAt: asked.startAt ?? seen.startAt,
    endAt: asked.endAt ?? seen.endAt,
    allDay: asked.allDay ?? seen.allDay,
  }
}

function endsAfterStart({ startAt, endAt }: Pick<EventTime, 'startAt' | 'endAt'>): boolean {
  return startAt !== null && endAt !== null && instantMs(endAt)! > instantMs(startAt)!
}

export const createEventRequestSchema = z
  .strictObject({
    id: z.uuid().describe('Made by the app, once per new event. Send the same one on every retry.'),
    title: askedTitleSchema,
    startAt: askedInstantSchema,
    endAt: askedInstantSchema.describe('After `startAt`'),
    allDay: askedAllDaySchema.optional(),
    ...askedFieldsShape,
  })
  .refine(endsAfterStart, { message: 'endAt must be after startAt', path: ['endAt'] })
export type CreateEventRequest = z.infer<typeof createEventRequestSchema>

export const createEventResponseSchema = z.object({
  event: eventSchema.describe('The event as stored: the same for the first request and a repeat'),
})
export type CreateEventResponse = z.infer<typeof createEventResponseSchema>

const writeScopeSchema = z
  .enum(['event', 'series'])
  .describe(
    '`event`: this event alone. `series`: "All in series", this event and the upcoming ones of its series',
  )
const seriesSeenSchema = idSchema
  .optional()
  .describe(
    'The `seriesId` the person was shown. Sent with scope `series`, and only then; an event that is in another series by now answers `event_changed`',
  )
const SERIES_SEEN_RULE = 'Goes with scope series, and only with it'

/** Whether the request names the series exactly when its scope is one. */
function namesItsSeries({
  scope,
  seriesSeen,
}: {
  readonly scope: 'event' | 'series'
  readonly seriesSeen?: string
}): boolean {
  return (scope === 'series') === (seriesSeen !== undefined)
}

const seenInstantSchema = askedInstantSchema.nullable()

/** What an edit can change; the rest of its request says how. */
const EDITED_KEYS = [
  'title',
  'startAt',
  'endAt',
  'allDay',
  'location',
  'description',
  'color',
  'fixed',
] as const

export const editEventRequestSchema = z
  .strictObject({
    scope: writeScopeSchema,
    seriesSeen: seriesSeenSchema,
    timeSeen: z
      .strictObject({ startAt: seenInstantSchema, endAt: seenInstantSchema, allDay: z.boolean() })
      .describe(
        'The time of the event as the person saw it, before this change. Another one stored now answers `event_changed`.',
      ),
    title: askedTitleSchema.optional(),
    startAt: askedInstantSchema
      .optional()
      .describe('The new start of THIS event, for both scopes. A series moves by the same shift.'),
    endAt: askedInstantSchema.optional().describe('The new end of this event, after its start'),
    allDay: askedAllDaySchema.optional(),
    ...askedFieldsShape,
    allowFixed: z
      .boolean()
      .optional()
      .describe(
        'True once the person confirmed changing this fixed event. Without it a fixed one answers `event_fixed`, unless the scope is `event` and `fixed` is all that is sent.',
      ),
  })
  .refine(namesItsSeries, { message: SERIES_SEEN_RULE, path: ['seriesSeen'] })
  .refine((asked) => EDITED_KEYS.some((key) => asked[key] !== undefined), 'Nothing to change')
  .refine(
    ({ timeSeen, ...asked }) =>
      !changesTime(asked, timeSeen) || endsAfterStart(editedTime(asked, timeSeen)),
    {
      message:
        'endAt must be after startAt; an event without a time takes startAt and endAt together',
      path: ['endAt'],
    },
  )
export type EditEventRequest = z.infer<typeof editEventRequestSchema>

export const editEventResponseSchema = z.object({
  outcome: z
    .enum(['saved', 'unchanged'])
    .describe('`unchanged`: the event, or its series, already was as asked; nothing was written'),
  event: eventSchema.describe('The event as stored now'),
})
export type EditEventResponse = z.infer<typeof editEventResponseSchema>

export const deleteEventQuerySchema = z
  .strictObject({
    scope: writeScopeSchema,
    seriesSeen: seriesSeenSchema,
    allowFixed: z
      .enum(['true', 'false'])
      .optional()
      .describe(
        '`true` once the person confirmed deleting this fixed event, or its fixed series. Without it that answers `event_fixed`.',
      ),
  })
  .refine(namesItsSeries, { message: SERIES_SEEN_RULE, path: ['seriesSeen'] })
export type DeleteEventQuery = z.infer<typeof deleteEventQuerySchema>

export const deleteEventResponseSchema = z.object({
  outcome: z.literal('deleted'),
})
export type DeleteEventResponse = z.infer<typeof deleteEventResponseSchema>

export const seriesDeletePreviewSchema = z.object({
  seriesId: idSchema,
  title: z.string().describe('The title of the series, as typed'),
  fixed: z
    .boolean()
    .describe('The whole series is fixed: its upcoming sessions go too, once confirmed'),
  keptSessions: z
    .int()
    .nonnegative()
    .describe('Upcoming sessions that stay as one-off events: fixed on their own, or checked in'),
  keptAddedEvents: z
    .int()
    .nonnegative()
    .describe('Events the person added to the series, which stay as one-off events'),
})
export type SeriesDeletePreview = z.infer<typeof seriesDeletePreviewSchema>

// ── Habits ────────────────────────────────────────────────────────────────────

export const habitSchema = z.object({
  id: idSchema.describe('The id of its series'),
  title: z.string().describe("The person's own text, as they typed it"),
  pattern: z
    .string()
    .describe('When it repeats, in English words, with times on the clock of `use24h`'),
  weeklyTarget: z.int().positive().nullable().describe('Sessions a week; null when none is set'),
  completedThisWeek: z.int().nonnegative(),
  nextStartAt: instantSchema.nullable(),
})
export type ApiHabit = z.infer<typeof habitSchema>

export const habitsQuerySchema = z.strictObject({ timeZone: askedZoneSchema })
export type HabitsQuery = z.infer<typeof habitsQuerySchema>

export const habitsSchema = z.object({
  timeZone: answeredZoneSchema,
  weekStart: answeredDateSchema.describe('The Sunday this week starts on'),
  weekEnd: answeredDateSchema.describe('The Saturday this week ends on'),
  habits: z.array(habitSchema).describe('In title order'),
})
export type ApiHabits = z.infer<typeof habitsSchema>

// ── Friends ───────────────────────────────────────────────────────────────────

const friendshipIdSchema = idSchema.describe(
  'The id of the friendship, or of the request it began as: the same before and after it is accepted. It names a person in every route here; no answer carries a user id.',
)

export const friendSchema = z.object({
  friendshipId: friendshipIdSchema,
  username: z
    .string()
    .nullable()
    .describe(
      'Null for a person who has not chosen one. Such a friend has no profile page, so their week answers `not_found`',
    ),
  name: z.string().nullable().describe("The person's own text, as they typed it"),
  image: z.string().nullable().describe('The address of their picture'),
})
export type ApiFriend = z.infer<typeof friendSchema>

export const friendRequestSchema = friendSchema.extend({
  requestedAt: instantSchema.describe('When the request was sent'),
})
export type ApiFriendRequest = z.infer<typeof friendRequestSchema>

export const friendsSchema = z.object({
  friends: z
    .array(friendSchema)
    .describe(
      'By name, or by username for a person without one, letter case ignored; one with neither comes first, equal ones by `friendshipId`',
    ),
  incoming: z
    .array(friendRequestSchema)
    .describe('Requests sent to the person: newest first, equal ones by `friendshipId`'),
  outgoing: z
    .array(friendRequestSchema)
    .describe('Requests the person sent, not answered yet, in the same order'),
})
export type ApiFriends = z.infer<typeof friendsSchema>

export const acceptFriendResponseSchema = z.object({
  outcome: z
    .enum(['accepted', 'unchanged'])
    .describe(
      '`accepted`: the two are friends now. `unchanged`: this request to the person was accepted before; nothing was written. Both mean the request is done.',
    ),
})
export type AcceptFriendResponse = z.infer<typeof acceptFriendResponseSchema>

export const declineFriendResponseSchema = z.object({
  outcome: z
    .literal('declined')
    .describe('The request is gone. Sent again it answers `not_found`: take that as done too.'),
})
export type DeclineFriendResponse = z.infer<typeof declineFriendResponseSchema>

export const removeFriendResponseSchema = z.object({
  outcome: z
    .literal('removed')
    .describe('The friendship is gone. Sent again it answers `not_found`: take that as done too.'),
})
export type RemoveFriendResponse = z.infer<typeof removeFriendResponseSchema>

const sharedBlockIdSchema = z.string().describe('Stable inside one event')

/** The detail blocks a friend shares, without the marks and ids only the owner reads. */
export const sharedDetailSchema = z.discriminatedUnion('kind', [
  z.object({ id: sharedBlockIdSchema, kind: z.literal('note'), text: z.string() }),
  z.object({
    id: sharedBlockIdSchema,
    kind: z.literal('checklist'),
    label: z.string(),
    items: z.array(z.object({ text: z.string(), done: z.boolean() })),
  }),
  z.object({
    id: sharedBlockIdSchema,
    kind: z.literal('link'),
    label: z.string(),
    url: z.string().describe('An https address the friend typed: open it only on a tap'),
  }),
  z.object({ id: sharedBlockIdSchema, kind: z.literal('exercise'), plan: planSchema }),
])
export type ApiSharedDetail = z.infer<typeof sharedDetailSchema>

export const friendPublicEventSchema = z.object({
  kind: z.literal('public'),
  id: idSchema.describe('Tells the events of this answer apart. No other route takes it.'),
  title: z.string().describe("The friend's own text, as they typed it"),
  startAt: instantSchema,
  endAt: instantSchema,
  allDay: z
    .boolean()
    .describe(
      'When true, `startAt` is 00:00 of its first day and `endAt` 23:59 of its last, both in the `timeZone` of the answer',
    ),
  color: z
    .string()
    .nullable()
    .describe(
      `Its colour by name (${STORED_EVENT_COLORS.join(', ')}); when null, or a name the client does not know, draw the default colour`,
    ),
  location: z.string().nullable().describe('Null when there is none, or none is shared'),
  description: z.string().nullable().describe('Null when there is none, or none is shared'),
  completed: z.boolean(),
  details: z.array(sharedDetailSchema).describe('The shared detail blocks, in display order'),
})

export const friendBusyEventSchema = z
  .object({ kind: z.literal('busy'), startAt: instantSchema, endAt: instantSchema })
  .describe('Time that is taken, and nothing more. It has no id: key it by its place in the list.')

export const friendEventSchema = z.discriminatedUnion('kind', [
  friendPublicEventSchema,
  friendBusyEventSchema,
])
export type ApiFriendEvent = z.infer<typeof friendEventSchema>

export const friendWeekQuerySchema = z.strictObject({
  week: localDateSchema.describe(
    'Any local date of the week, YYYY-MM-DD: the answer covers the Sunday to Saturday that holds it',
  ),
  timeZone: askedZoneSchema,
})
export type FriendWeekQuery = z.infer<typeof friendWeekQuerySchema>

export const friendWeekSchema = z.object({
  friend: friendSchema,
  timeZone: answeredZoneSchema,
  weekStart: answeredDateSchema.describe('The Sunday this week starts on'),
  weekEnd: answeredDateSchema.describe('The Saturday this week ends on'),
  events: z
    .array(friendEventSchema)
    .describe(
      'What the friend shares of that week, in start order. Any event, a `busy` one too, may begin before the week or end after it. An empty list says nothing about what else is on it.',
    ),
})
export type ApiFriendWeek = z.infer<typeof friendWeekSchema>

// ── Routes ────────────────────────────────────────────────────────────────────

export interface ApiRoute {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Under `API_V1_PATH`. */
  readonly path: string
  readonly query?: z.ZodType
  readonly body?: z.ZodType
  readonly response: z.ZodType
  /** The codes this route may answer besides `COMMON_API_ERRORS`. */
  readonly errors: readonly ApiErrorCode[]
}

/** Any route may answer these. */
export const COMMON_API_ERRORS: readonly ApiErrorCode[] = [
  'unauthorized',
  'method_not_allowed',
  'too_many_requests',
  'server_error',
]

export const API_ROUTES = {
  getProfile: {
    method: 'GET',
    path: '/profile',
    response: profileSchema,
    errors: ['invalid_request'],
  },
  getSchedule: {
    method: 'GET',
    path: '/schedule',
    query: scheduleQuerySchema,
    response: scheduleSchema,
    errors: ['invalid_request'],
  },
  getEvent: {
    method: 'GET',
    path: '/events/{eventId}',
    response: eventSchema,
    errors: ['invalid_request', 'not_found'],
  },
  createEvent: {
    method: 'POST',
    path: '/events',
    body: createEventRequestSchema,
    response: createEventResponseSchema,
    errors: [
      'invalid_request',
      'already_exists',
      'not_saved',
      'payload_too_large',
      'unsupported_media_type',
    ],
  },
  editEvent: {
    method: 'PATCH',
    path: '/events/{eventId}',
    body: editEventRequestSchema,
    response: editEventResponseSchema,
    errors: [
      'invalid_request',
      'not_found',
      'event_changed',
      'event_fixed',
      'not_in_series',
      'no_start_time',
      'series_has_fixed',
      'series_merged',
      'series_repeats_by_date',
      'series_days_differ',
      'series_past_midnight',
      'payload_too_large',
      'unsupported_media_type',
    ],
  },
  deleteEvent: {
    method: 'DELETE',
    path: '/events/{eventId}',
    query: deleteEventQuerySchema,
    response: deleteEventResponseSchema,
    errors: [
      'invalid_request',
      'not_found',
      'event_changed',
      'event_fixed',
      'not_in_series',
      'series_merged',
    ],
  },
  getSeriesDeletePreview: {
    method: 'GET',
    path: '/events/{eventId}/series-delete-preview',
    response: seriesDeletePreviewSchema,
    errors: ['invalid_request', 'not_found', 'not_in_series', 'series_merged'],
  },
  saveCheckIn: {
    method: 'PUT',
    path: '/events/{eventId}/check-in',
    body: saveCheckInRequestSchema,
    response: saveCheckInResponseSchema,
    errors: [
      'invalid_request',
      'not_found',
      'no_start_time',
      'plan_mismatch',
      'session_check_in_exists',
      'clock_ahead',
      'payload_too_large',
      'unsupported_media_type',
    ],
  },
  getHabits: {
    method: 'GET',
    path: '/habits',
    query: habitsQuerySchema,
    response: habitsSchema,
    errors: ['invalid_request'],
  },
  // Friends.
  getFriends: {
    method: 'GET',
    path: '/friends',
    response: friendsSchema,
    errors: ['invalid_request'],
  },
  acceptFriendRequest: {
    method: 'POST',
    path: '/friends/{friendshipId}/accept',
    response: acceptFriendResponseSchema,
    errors: ['invalid_request', 'not_found'],
  },
  declineFriendRequest: {
    method: 'POST',
    path: '/friends/{friendshipId}/decline',
    response: declineFriendResponseSchema,
    errors: ['invalid_request', 'not_found'],
  },
  removeFriend: {
    method: 'DELETE',
    path: '/friends/{friendshipId}',
    response: removeFriendResponseSchema,
    errors: ['invalid_request', 'not_found'],
  },
  getFriendWeek: {
    method: 'GET',
    path: '/friends/{friendshipId}/week',
    query: friendWeekQuerySchema,
    response: friendWeekSchema,
    errors: ['invalid_request', 'not_found'],
  },
} as const satisfies Readonly<Record<string, ApiRoute>>
