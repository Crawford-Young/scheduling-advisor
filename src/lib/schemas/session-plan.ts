import { z } from 'zod'

// Session-content model for tracked events/series (habits slice 1). A
// SessionPlan is stored in the `plan` jsonb column of `events`/`event_series`;
// CheckInResults is stored in `check_ins.results`. Pure module — no db or auth
// imports — so it is safe to import from client components.

// ── Caps ──────────────────────────────────────────────────────────────────────
// Generous bounds that reject garbage without constraining any real session.
const SECONDS_PER_HOUR = 3600
const MINUTES_PER_DAY = 24 * 60

const MAX_SETS = 20
const MAX_REPS = 500
const MAX_HOLDS = 20
const MAX_REST_SEC = SECONDS_PER_HOUR
const MAX_HOLD_SEC = SECONDS_PER_HOUR
const MAX_INTERVAL_SEC = SECONDS_PER_HOUR
const MAX_MINUTES = MINUTES_PER_DAY
const MAX_ROUNDS = 100
const MAX_CIRCUIT_PARTS = 20
const MAX_CUES = 10
const MAX_ITEMS_PER_ROUTE = 50
const MAX_ROUTES = 5
const MAX_RESULTS = MAX_ITEMS_PER_ROUTE

const MAX_ID_LENGTH = 64
const MAX_NAME_LENGTH = 100
const MAX_EFFORT_LENGTH = 100
const MAX_CUE_LENGTH = 200
const MAX_VARIANT_LENGTH = 100
const MAX_WEIGHT_LENGTH = 50
const MAX_NOTE_LENGTH = 500

// ── Primitives ────────────────────────────────────────────────────────────────

function positiveInt(max: number): z.ZodNumber {
  return z.number().int().positive().max(max)
}

// Actuals record what happened, so zero is meaningful (e.g. 0 reps on a failed set).
function nonNegativeInt(max: number): z.ZodNumber {
  return z.number().int().nonnegative().max(max)
}

function boundedText(max: number): z.ZodString {
  return z.string().min(1).max(max)
}

const idSchema = boundedText(MAX_ID_LENGTH)
const nameSchema = boundedText(MAX_NAME_LENGTH)
const effortSchema = boundedText(MAX_EFFORT_LENGTH)
const perSideSchema = z.boolean().optional()

function hasUniqueIds(entries: readonly { readonly id: string }[]): boolean {
  return new Set(entries.map((e) => e.id)).size === entries.length
}

// ── Doses ─────────────────────────────────────────────────────────────────────

const setsDoseSchema = z
  .object({
    kind: z.literal('sets'),
    sets: positiveInt(MAX_SETS),
    repsMin: positiveInt(MAX_REPS),
    repsMax: positiveInt(MAX_REPS),
    restSec: positiveInt(MAX_REST_SEC),
    perSide: perSideSchema,
  })
  .refine((d) => d.repsMax >= d.repsMin, {
    message: 'repsMax must be at least repsMin',
    path: ['repsMax'],
  })

const holdDoseSchema = z.object({
  kind: z.literal('hold'),
  holds: positiveInt(MAX_HOLDS),
  holdSec: positiveInt(MAX_HOLD_SEC),
  restSec: positiveInt(MAX_REST_SEC).optional(),
  perSide: perSideSchema,
})

const durationDoseSchema = z.object({
  kind: z.literal('duration'),
  minutes: positiveInt(MAX_MINUTES),
  // Free-text intensity, e.g. "conversational pace".
  effort: effortSchema.optional(),
  perSide: perSideSchema,
})

const intervalsDoseSchema = z.object({
  kind: z.literal('intervals'),
  rounds: positiveInt(MAX_ROUNDS),
  workSec: positiveInt(MAX_INTERVAL_SEC),
  restSec: positiveInt(MAX_INTERVAL_SEC),
  workEffort: effortSchema.optional(),
  restEffort: effortSchema.optional(),
  perSide: perSideSchema,
})

// A circuit part takes any dose EXCEPT another circuit — circuits never nest.
const circuitPartDoseSchema = z.discriminatedUnion('kind', [
  setsDoseSchema,
  holdDoseSchema,
  durationDoseSchema,
  intervalsDoseSchema,
])

const circuitDoseSchema = z.object({
  kind: z.literal('circuit'),
  rounds: positiveInt(MAX_ROUNDS),
  parts: z
    .array(z.object({ name: nameSchema, dose: circuitPartDoseSchema }))
    .nonempty()
    .max(MAX_CIRCUIT_PARTS),
  perSide: perSideSchema,
})

export const doseSchema = z.discriminatedUnion('kind', [
  setsDoseSchema,
  holdDoseSchema,
  durationDoseSchema,
  intervalsDoseSchema,
  circuitDoseSchema,
])
export type Dose = z.infer<typeof doseSchema>

// ── Items, routes, plan ───────────────────────────────────────────────────────

export const sessionItemSchema = z.object({
  id: idSchema,
  name: nameSchema,
  dose: doseSchema,
  cues: z.array(boundedText(MAX_CUE_LENGTH)).max(MAX_CUES),
  // Names the bodyweight progression step, e.g. "Incline push-up".
  variant: boundedText(MAX_VARIANT_LENGTH).optional(),
})
export type SessionItem = z.infer<typeof sessionItemSchema>

export const sessionRouteSchema = z.object({
  id: idSchema,
  name: nameSchema,
  items: z
    .array(sessionItemSchema)
    .nonempty()
    .max(MAX_ITEMS_PER_ROUTE)
    .refine(hasUniqueIds, 'Item ids must be unique within a route'),
})
export type SessionRoute = z.infer<typeof sessionRouteSchema>

// One route = no choice; several = alternatives (e.g. "Bodyweight" or "Weights").
export const sessionPlanSchema = z.object({
  routes: z
    .array(sessionRouteSchema)
    .nonempty()
    .max(MAX_ROUTES)
    .refine(hasUniqueIds, 'Route ids must be unique'),
})
export type SessionPlan = z.infer<typeof sessionPlanSchema>

// ── Check-in results ──────────────────────────────────────────────────────────

export const checkInStatusSchema = z.enum(['done', 'partial', 'skipped'])
export type CheckInStatus = z.infer<typeof checkInStatusSchema>

export const checkInActualSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('sets'),
    reps: z.array(nonNegativeInt(MAX_REPS)).max(MAX_SETS),
    // Free text, never a number: "25 lb", "red band", "2 × 12 kg".
    weight: boundedText(MAX_WEIGHT_LENGTH).optional(),
  }),
  z.object({
    kind: z.literal('hold'),
    holdSec: z.array(nonNegativeInt(MAX_HOLD_SEC)).max(MAX_HOLDS),
  }),
  z.object({ kind: z.literal('duration'), minutes: nonNegativeInt(MAX_MINUTES) }),
  z.object({ kind: z.literal('intervals'), rounds: nonNegativeInt(MAX_ROUNDS) }),
  z.object({ kind: z.literal('circuit'), rounds: nonNegativeInt(MAX_ROUNDS) }),
])
export type CheckInActual = z.infer<typeof checkInActualSchema>

export const checkInResultSchema = z.object({
  itemId: idSchema,
  status: checkInStatusSchema,
  actual: checkInActualSchema.optional(),
  note: boundedText(MAX_NOTE_LENGTH).optional(),
})
export type CheckInResult = z.infer<typeof checkInResultSchema>

export const checkInResultsSchema = z
  .array(checkInResultSchema)
  .max(MAX_RESULTS)
  .refine(
    (results) => new Set(results.map((r) => r.itemId)).size === results.length,
    'Each item may appear at most once',
  )
export type CheckInResults = z.infer<typeof checkInResultsSchema>
