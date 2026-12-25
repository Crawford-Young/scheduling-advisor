import { z } from 'zod'
import { exerciseDiagramSchema } from './exercise-diagram'

// Session-content model for tracked events/series (habits slice 1). A
// SessionPlan is stored as the `exercise` block of the `details` jsonb column
// of `events`/`event_series` (see detail-blocks.ts);
// CheckInResults is stored in `check_ins.results`. Pure module — no db or auth
// imports — so it is safe to import from client components. Every object is
// strict: an unknown key is rejected, never silently stripped, so a plan an LLM
// wrote can't lose fields on the way into the database.

// ── Caps ──────────────────────────────────────────────────────────────────────
// Generous bounds that reject garbage without constraining any real session.
const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3600
const MINUTES_PER_DAY = 24 * 60

export const MAX_SETS = 20
export const MAX_REPS = 500
export const MAX_HOLDS = 20
export const MAX_REST_SEC = SECONDS_PER_HOUR
export const MAX_HOLD_SEC = SECONDS_PER_HOUR
// Per-side holds record one value per side, so the actual array holds twice as many.
const MAX_HOLD_ACTUALS = MAX_HOLDS * 2
// Same for per-side sets: one reps value per side, left then right, alternating.
const MAX_SET_ACTUALS = MAX_SETS * 2
export const MAX_INTERVAL_SEC = SECONDS_PER_HOUR
export const MAX_MINUTES = MINUTES_PER_DAY
// Minutes are fractional (90 s = 1.5); the shortest planned duration is one second.
export const MIN_DOSE_MINUTES = 1 / SECONDS_PER_MINUTE
export const MAX_ROUNDS = 100
export const MAX_CIRCUIT_PARTS = 20
export const MAX_CUES = 10
export const MAX_ITEMS_PER_ROUTE = 50
export const MAX_ROUTES = 5
const MAX_RESULTS = MAX_ITEMS_PER_ROUTE

const MAX_ID_LENGTH = 64
export const MAX_NAME_LENGTH = 100
export const MAX_EFFORT_LENGTH = 100
export const MAX_CUE_LENGTH = 200
export const MAX_VARIANT_LENGTH = 100
export const MAX_WEIGHT_LENGTH = 50
export const MAX_NOTE_LENGTH = 500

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

// Rest may be zero (supersets, back-to-back rounds).
const restSecSchema = nonNegativeInt(MAX_REST_SEC)

const idSchema = boundedText(MAX_ID_LENGTH)
const nameSchema = boundedText(MAX_NAME_LENGTH)
const effortSchema = boundedText(MAX_EFFORT_LENGTH)
const cuesSchema = z.array(boundedText(MAX_CUE_LENGTH)).max(MAX_CUES)
// Free text, never a number: "25 lb", "red band", "2 × 12 kg".
const weightSchema = boundedText(MAX_WEIGHT_LENGTH)
const perSideSchema = z.boolean().optional()

function isUnique(keys: readonly string[]): boolean {
  return new Set(keys).size === keys.length
}

function hasUniqueIds(entries: readonly { readonly id: string }[]): boolean {
  return isUnique(entries.map((e) => e.id))
}

// ── Doses ─────────────────────────────────────────────────────────────────────

const setsDoseSchema = z
  .strictObject({
    kind: z.literal('sets'),
    sets: positiveInt(MAX_SETS),
    repsMin: positiveInt(MAX_REPS),
    repsMax: positiveInt(MAX_REPS),
    restSec: restSecSchema,
    // Planned load; progression writes the next weight here.
    weight: weightSchema.optional(),
    perSide: perSideSchema,
  })
  .refine((d) => d.repsMax >= d.repsMin, {
    message: 'repsMax must be at least repsMin',
    path: ['repsMax'],
  })

const holdDoseSchema = z.strictObject({
  kind: z.literal('hold'),
  holds: positiveInt(MAX_HOLDS),
  holdSec: positiveInt(MAX_HOLD_SEC),
  restSec: restSecSchema.optional(),
  perSide: perSideSchema,
})

const durationDoseSchema = z.strictObject({
  kind: z.literal('duration'),
  minutes: z.number().min(MIN_DOSE_MINUTES).max(MAX_MINUTES),
  // Free-text intensity, e.g. "conversational pace".
  effort: effortSchema.optional(),
  perSide: perSideSchema,
})

const intervalsDoseSchema = z.strictObject({
  kind: z.literal('intervals'),
  rounds: positiveInt(MAX_ROUNDS),
  workSec: positiveInt(MAX_INTERVAL_SEC),
  restSec: nonNegativeInt(MAX_INTERVAL_SEC),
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

const circuitPartSchema = z.strictObject({
  // Unique within the circuit; a circuit actual's per-part results key on it.
  id: idSchema,
  name: nameSchema,
  dose: circuitPartDoseSchema,
  cues: cuesSchema.optional(),
  diagram: exerciseDiagramSchema.optional(),
})

const circuitDoseSchema = z.strictObject({
  kind: z.literal('circuit'),
  rounds: positiveInt(MAX_ROUNDS),
  parts: z
    .array(circuitPartSchema)
    .nonempty()
    .max(MAX_CIRCUIT_PARTS)
    .refine(hasUniqueIds, 'Part ids must be unique within a circuit'),
  // Rest between rounds.
  restSec: restSecSchema.optional(),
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

export const sessionItemSchema = z.strictObject({
  id: idSchema,
  name: nameSchema,
  dose: doseSchema,
  cues: cuesSchema,
  // Names the bodyweight progression step, e.g. "Incline push-up".
  variant: boundedText(MAX_VARIANT_LENGTH).optional(),
  // How the exercise looks: a strict shape list, never markup.
  diagram: exerciseDiagramSchema.optional(),
  // A person set this item by hand, so a check-in does not overwrite it. Set and
  // dropped by the server alone (src/lib/edited-marks.ts); absent means no.
  edited: z.literal(true).optional(),
})
export type SessionItem = z.infer<typeof sessionItemSchema>

export const sessionRouteSchema = z.strictObject({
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
export const sessionPlanSchema = z.strictObject({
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

const setsActualSchema = z.strictObject({
  kind: z.literal('sets'),
  reps: z.array(nonNegativeInt(MAX_REPS)).max(MAX_SET_ACTUALS),
  weight: weightSchema.optional(),
})

const holdActualSchema = z.strictObject({
  kind: z.literal('hold'),
  // Seconds per hold. A perSide hold records left then right, alternating:
  // [L1, R1, L2, R2, …] — hence twice the planned-hold cap.
  holdSec: z.array(nonNegativeInt(MAX_HOLD_SEC)).max(MAX_HOLD_ACTUALS),
  weight: weightSchema.optional(),
})

const durationActualSchema = z.strictObject({
  kind: z.literal('duration'),
  minutes: z.number().nonnegative().max(MAX_MINUTES),
})

const intervalsActualSchema = z.strictObject({
  kind: z.literal('intervals'),
  rounds: nonNegativeInt(MAX_ROUNDS),
})

// Mirrors circuitPartDoseSchema: a part's actual is any kind except circuit.
const circuitPartActualSchema = z.discriminatedUnion('kind', [
  setsActualSchema,
  holdActualSchema,
  durationActualSchema,
  intervalsActualSchema,
])

const circuitActualSchema = z.strictObject({
  kind: z.literal('circuit'),
  rounds: nonNegativeInt(MAX_ROUNDS),
  // Optional per-part detail, keyed by the circuit part's id.
  parts: z
    .array(z.strictObject({ partId: idSchema, actual: circuitPartActualSchema }))
    .max(MAX_CIRCUIT_PARTS)
    .refine((parts) => isUnique(parts.map((p) => p.partId)), 'Each part may appear at most once')
    .optional(),
})

export const checkInActualSchema = z.discriminatedUnion('kind', [
  setsActualSchema,
  holdActualSchema,
  durationActualSchema,
  intervalsActualSchema,
  circuitActualSchema,
])
export type CheckInActual = z.infer<typeof checkInActualSchema>

export const checkInResultSchema = z.strictObject({
  itemId: idSchema,
  status: checkInStatusSchema,
  actual: checkInActualSchema.optional(),
  note: boundedText(MAX_NOTE_LENGTH).optional(),
})
export type CheckInResult = z.infer<typeof checkInResultSchema>

export const checkInResultsSchema = z
  .array(checkInResultSchema)
  .max(MAX_RESULTS)
  .refine((results) => isUnique(results.map((r) => r.itemId)), 'Each item may appear at most once')
export type CheckInResults = z.infer<typeof checkInResultsSchema>
