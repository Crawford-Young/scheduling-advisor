/**
 * Readers for the answers of the API (`schema.json`, a copy of docs/api/api-v1.schema.json).
 * Objects are open: a field nobody here knows is ignored. They check shapes, types and enums,
 * not the server's length and range limits, and give the types of `src/pure/types.ts`.
 */
import { z } from 'zod'

import type { CheckIn, EventDetail, ItemResult } from '@/pure/types'

const instant = z.iso.datetime()
const localDate = z.iso.date()
const flag = z.boolean().optional()
const text = z.string().optional()

const setsDose = z.object({
  kind: z.literal('sets'),
  sets: z.number(),
  repsMin: z.number(),
  repsMax: z.number(),
  restSec: z.number(),
  weight: text,
  perSide: flag,
})
const holdDose = z.object({
  kind: z.literal('hold'),
  holds: z.number(),
  holdSec: z.number(),
  restSec: z.number().optional(),
  perSide: flag,
})
const durationDose = z.object({
  kind: z.literal('duration'),
  minutes: z.number(),
  effort: text,
  perSide: flag,
})
const intervalsDose = z.object({
  kind: z.literal('intervals'),
  rounds: z.number(),
  workSec: z.number(),
  restSec: z.number(),
  workEffort: text,
  restEffort: text,
  perSide: flag,
})
const simpleDoses = [setsDose, holdDose, durationDose, intervalsDose] as const

const emphasis = { emphasis: flag }
const segment = { x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), ...emphasis }
const point = z.tuple([z.number(), z.number()])

const shape = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('line'), ...segment }),
  z.object({ kind: z.literal('arrow'), ...segment }),
  z.object({
    kind: z.literal('circle'),
    cx: z.number(),
    cy: z.number(),
    r: z.number(),
    ...emphasis,
  }),
  z.object({
    kind: z.literal('ellipse'),
    cx: z.number(),
    cy: z.number(),
    rx: z.number(),
    ry: z.number(),
    ...emphasis,
  }),
  z.object({
    kind: z.literal('rect'),
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
    ...emphasis,
  }),
  z.object({ kind: z.literal('polyline'), points: z.array(point), ...emphasis }),
  z.object({
    kind: z.literal('label'),
    x: z.number(),
    y: z.number(),
    text: z.string(),
    ...emphasis,
  }),
])

const diagram = z.object({ alt: text, shapes: z.array(shape) })

const circuitPart = z.object({
  id: z.string(),
  name: z.string(),
  dose: z.discriminatedUnion('kind', simpleDoses),
  cues: z.array(z.string()).optional(),
  diagram: diagram.optional(),
})
const circuitDose = z.object({
  kind: z.literal('circuit'),
  rounds: z.number(),
  parts: z.array(circuitPart),
  restSec: z.number().optional(),
  perSide: flag,
})

const planItem = z.object({
  id: z.string(),
  name: z.string(),
  dose: z.discriminatedUnion('kind', [...simpleDoses, circuitDose]),
  cues: z.array(z.string()),
  variant: text,
  diagram: diagram.optional(),
})

const plan = z.object({
  routes: z.array(z.object({ id: z.string(), name: z.string(), items: z.array(planItem) })),
})

const weight = text
const simpleActuals = [
  z.object({ kind: z.literal('sets'), reps: z.array(z.number()), weight }),
  z.object({ kind: z.literal('hold'), holdSec: z.array(z.number()), weight }),
  z.object({ kind: z.literal('duration'), minutes: z.number() }),
  z.object({ kind: z.literal('intervals'), rounds: z.number() }),
] as const

const itemActual = z.discriminatedUnion('kind', [
  ...simpleActuals,
  z.object({
    kind: z.literal('circuit'),
    rounds: z.number(),
    parts: z
      .array(z.object({ partId: z.string(), actual: z.discriminatedUnion('kind', simpleActuals) }))
      .optional(),
  }),
])

const itemResult = z.object({
  itemId: z.string(),
  status: z.enum(['done', 'partial', 'skipped']),
  actual: itemActual.optional(),
  note: text,
})

const answer = z.enum(['did', 'didnt'])

export const checkInSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('day'),
    answer,
    note: z.string().nullable(),
    checkedInAt: instant,
  }),
  z.object({
    kind: z.literal('session'),
    answer,
    routeId: z.string(),
    results: z.array(itemResult),
    checkedInAt: instant,
  }),
])

const eventFields = {
  id: z.string(),
  title: z.string(),
  endAt: instant.nullable(),
  allDay: z.boolean(),
  status: z.enum(['pending', 'completed']),
  fixed: z.boolean(),
  tracked: z.boolean(),
  seriesId: z.string().nullable(),
  location: z.string().nullable(),
  hasPlan: z.boolean(),
  checkIn: checkInSchema.nullable(),
  color: z.string().nullable(),
  colorHex: z.string().nullable(),
  remindMinutesBefore: z.number().nullable().optional(),
}

export const profileSchema = z.object({
  id: z.string().optional(),
  name: z.string().nullable(),
  timeZone: z.string(),
  massUnit: z.enum(['kg', 'lb']),
  distanceUnit: z.enum(['km', 'mi']),
  use24h: z.boolean(),
  remindersEnabled: flag,
})

export const scheduleSchema = z.object({
  timeZone: z.string(),
  from: localDate,
  to: localDate,
  events: z.array(z.object({ ...eventFields, startAt: instant, localDate })),
  truncated: z.boolean(),
})

export const eventDetailSchema = z.object({
  ...eventFields,
  startAt: instant.nullable(),
  description: z.string().nullable(),
  plan: plan.nullable(),
})

export const habitsSchema = z.object({
  timeZone: z.string(),
  weekStart: localDate,
  weekEnd: localDate,
  habits: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      pattern: z.string(),
      weeklyTarget: z.number().nullable(),
      completedThisWeek: z.number(),
      nextStartAt: instant.nullable(),
    }),
  ),
})

export const saveCheckInResponseSchema = z.object({
  outcome: z.enum(['saved', 'unchanged', 'kept_newer']),
  checkIn: checkInSchema,
})

export const createEventResponseSchema = z.object({ event: eventDetailSchema })

export const editEventResponseSchema = z.object({
  outcome: z.enum(['saved', 'unchanged']),
  event: eventDetailSchema,
})

export const deleteEventResponseSchema = z.object({ outcome: z.literal('deleted') })

export const seriesDeletePreviewSchema = z.object({
  seriesId: z.string(),
  title: z.string(),
  fixed: z.boolean(),
  keptSessions: z.number(),
  keptAddedEvents: z.number(),
})

export const errorSchema = z.object({
  error: z.object({
    code: z.enum([
      'invalid_request',
      'unauthorized',
      'not_found',
      'method_not_allowed',
      'no_start_time',
      'plan_mismatch',
      'session_check_in_exists',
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
      'clock_ahead',
      'payload_too_large',
      'unsupported_media_type',
      'too_many_requests',
      'server_error',
      // Chats with Cy.
      'out_of_tokens',
      'turn_in_flight',
      'turn_in_flight_elsewhere',
      'already_answered',
      'already_stored',
      'website_only',
      'unavailable',
    ]),
    message: z.string(),
  }),
  // An event that can't be read must not cost the code beside it.
  event: eventDetailSchema.optional().catch(undefined),
})

export type ErrorCode = z.output<typeof errorSchema>['error']['code']

/** `checkedInAt` is the moment of the tap, and stays the same on every retry. */
export type SaveCheckInRequest =
  | {
      readonly kind: 'day'
      readonly answer: 'did' | 'didnt'
      readonly note?: string | null | undefined
      readonly checkedInAt: string
    }
  | {
      readonly kind: 'session'
      readonly routeId: string
      readonly results: readonly ItemResult[]
      readonly checkedInAt: string
    }

export interface SaveCheckInResponse {
  readonly outcome: 'saved' | 'unchanged' | 'kept_newer'
  readonly checkIn: CheckIn
}

export interface CreateEventResponse {
  readonly event: EventDetail
}

export interface EditEventResponse {
  readonly outcome: 'saved' | 'unchanged'
  readonly event: EventDetail
}

export interface DeleteEventResponse {
  readonly outcome: 'deleted'
}
