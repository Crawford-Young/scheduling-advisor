import { z } from 'zod'
import {
  ENTRY_UNITS,
  MAX_MEASURE_NAME,
  MAX_MEASURE_VALUE,
  canonicalEntryValue,
  entryDateError,
  type EntryUnit,
} from '@/lib/schemas/goals'
import {
  DEFAULT_UNIT_PREFS,
  formatMeasureValue,
  isMassUnit,
  type MeasureDimension,
  type UnitPrefs,
} from '@/lib/units'

// Cy's measure-entry proposal (cybond-specs#39 slice 4). A pure module: it
// reads and writes nothing, so the tool layer and the chat UI share it. The
// tool echoes a proposal; the only write is `logMeasureEntry`, called by the
// card when the person presses Confirm, and that action checks everything
// here again against its own session.

/** The longest amount `formatMeasureValue` can word, with room to spare. */
const MAX_AMOUNT_LENGTH = 40

/**
 * What the model may send: strict, so a user id, note or source is refused,
 * and the measure is named by id only. The value is in `unit` for a mass or
 * distance measure and bare for every other kind.
 */
export const proposeMeasureEntryInputSchema = z.strictObject({
  measureId: z
    .guid()
    .describe("A measure's `id` from getGoals. Only the user's own measures are accepted."),
  value: z
    .number()
    .min(0)
    .lt(MAX_MEASURE_VALUE)
    .describe(
      'The value to log. Duration is in minutes, a done measure takes 1 (done) or 0, a count is whole.',
    ),
  unit: z
    .enum(ENTRY_UNITS)
    .optional()
    .describe(
      "Required for a mass or distance measure (the measure's `unit` from getGoals, or the unit the user said); leave out for every other measure.",
    ),
  date: z.iso
    .date()
    .optional()
    .describe('The local day the value is for, YYYY-MM-DD. Leave out for today.'),
})
export type ProposeMeasureEntryInput = z.infer<typeof proposeMeasureEntryInputSchema>

/** The measure a proposal is for: the caller's own, as the session-bound lookup built it. */
export interface ProposalMeasure {
  readonly id: string
  readonly name: string
  readonly dimension: MeasureDimension
  readonly freeUnit: string | null
}

/**
 * The tool's output and the card's input. Every field is shown as text;
 * `amount` is display only, and Confirm sends `value` and `unit` to the
 * action, which converts and range-checks them itself.
 */
export interface MeasureEntryProposal {
  readonly measureId: string
  readonly measureName: string
  readonly value: number
  readonly unit?: EntryUnit
  readonly date: string
  readonly amount: string
}

export interface MeasureProposalError {
  readonly error: string
}

/** Unit prefs that show a canonical value back in the unit it was given in. */
function prefsFor(unit: EntryUnit | undefined): UnitPrefs {
  if (unit === undefined) return DEFAULT_UNIT_PREFS
  return isMassUnit(unit)
    ? { ...DEFAULT_UNIT_PREFS, massUnit: unit }
    : { ...DEFAULT_UNIT_PREFS, distanceUnit: unit }
}

/**
 * The proposal for `input` on `measure`, or the refusal the action would give:
 * the same day-window and unit/range checks, so a card is only ever shown for
 * an entry the action can accept. `today` is the viewer's local date.
 */
export function buildMeasureProposal(
  measure: ProposalMeasure,
  input: ProposeMeasureEntryInput,
  today: string,
): MeasureEntryProposal | MeasureProposalError {
  const date = input.date ?? today
  const dateError = entryDateError(date, today)
  if (dateError !== null) return { error: dateError }
  const canonical = canonicalEntryValue(measure.dimension, input.value, input.unit)
  if ('error' in canonical) return { error: canonical.error }
  return {
    measureId: measure.id,
    measureName: measure.name,
    value: input.value,
    ...(input.unit !== undefined && { unit: input.unit }),
    date,
    amount: formatMeasureValue(
      measure.dimension,
      canonical.value,
      prefsFor(input.unit),
      measure.freeUnit,
    ),
  }
}

const measureEntryProposalSchema = z.strictObject({
  measureId: z.guid(),
  measureName: z.string().min(1).max(MAX_MEASURE_NAME),
  value: z.number().min(0).lt(MAX_MEASURE_VALUE),
  unit: z.enum(ENTRY_UNITS).optional(),
  date: z.iso.date(),
  amount: z.string().min(1).max(MAX_AMOUNT_LENGTH),
})

/** A tool output as a proposal; null for a tool error or any other shape (no card is drawn). */
export function parseMeasureProposal(result: unknown): MeasureEntryProposal | null {
  const parsed = measureEntryProposalSchema.safeParse(result)
  return parsed.success ? parsed.data : null
}
