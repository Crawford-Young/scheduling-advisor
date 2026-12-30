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
import { hasStorableYear, STORABLE_YEAR_MESSAGE } from '@/lib/schemas/instant'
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
  'payload_too_large',
  'unsupported_media_type',
  'too_many_requests',
  'server_error',
] as const

export const apiErrorCodeSchema = z
  .enum(API_ERROR_CODES)
  .describe(
    'On a check-in, every code of status 400, 404 or 409 is final: sending the same request again does not help. Show the person, load the event again, and drop the request. `clock_ahead` is final until the clock of the phone is right; the person then checks in again, with a new `checkedInAt`.',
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
  payload_too_large: 413,
  unsupported_media_type: 415,
  too_many_requests: 429,
  server_error: 500,
} as const satisfies Readonly<Record<ApiErrorCode, number>>

export const apiErrorSchema = z.object({
  error: z.object({
    code: apiErrorCodeSchema,
    message: z.string().describe('Plain English, for logs. Decide by `code`, never by this text.'),
  }),
})
export type ApiError = z.infer<typeof apiErrorSchema>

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
  name: z.string().nullable(),
  timeZone: answeredZoneSchema,
  massUnit: z.enum(['kg', 'lb']),
  distanceUnit: z.enum(['km', 'mi']),
  use24h: z.boolean().describe('Whether times are shown on a 24-hour clock'),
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
  .refine(hasStorableYear, { message: STORABLE_YEAR_MESSAGE })
  .describe(
    `The moment the person tapped, a UTC instant with milliseconds. Send the same one on every retry. One up to ${MAX_MINUTES_AHEAD} minutes ahead of the server counts as now; one further ahead is refused with \`clock_ahead\`, and nothing is written.`,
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

// ── Routes ────────────────────────────────────────────────────────────────────

export interface ApiRoute {
  readonly method: 'GET' | 'PUT'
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
} as const satisfies Readonly<Record<string, ApiRoute>>
