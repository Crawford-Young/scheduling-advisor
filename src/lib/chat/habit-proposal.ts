import { z } from 'zod'
import { MAX_DETAIL_LINES_PER_EVENT, summarizeDetailBlocks } from '@/lib/chat/detail-summary'
import { cleanModelDetails } from '@/lib/chat/model-details'
import { dayOfWeekSchema, WEEKDAY_ORDER, type DayOfWeek } from '@/lib/chat/weekdays'
import { detailBlocksSchema, type DetailBlock } from '@/lib/schemas/detail-blocks'
import { MAX_DESCRIPTION_LENGTH, MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { dropInvalidDiagrams } from '@/lib/schemas/exercise-diagram'
import { sessionItemSchema } from '@/lib/schemas/session-plan'
import { weeklyTargetSchema } from '@/lib/schemas/tracking'
import { MINUTES_PER_HOUR } from '@/lib/series-generation'

// Cy's habit proposal: a week of sessions, each with its plan, in one call. A
// pure module, so the tool layer and the chat UI share it. The tool answers a
// proposal and writes nothing; the only write is `createSeries`, called by the
// card when the person presses Confirm.
//
// A chat step is capped in output tokens, so the model writes each exercise
// once and its sessions name it by id. `buildHabitProposal` puts the plans
// together and refuses, in words the model can act on, what would not store.

export const MIN_HABIT_WEEKS = 2
export const MAX_HABIT_WEEKS = 52
export const MAX_HABIT_EXERCISES = 12
/** One session per weekday: a second one that day is a second habit. */
export const MAX_HABIT_SESSIONS = WEEKDAY_ORDER.length

const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR
const TIME_DIGITS = 2
const ISO_DATE_LENGTH = 'YYYY-MM-DD'.length

/** An exercise as the model wrote it: only its keys are known before the checks. */
export interface HabitExerciseInput {
  readonly id: string
  readonly name?: unknown
  readonly dose?: unknown
  readonly cues?: unknown
  readonly variant?: unknown
  readonly diagram?: unknown
  readonly [key: string]: unknown
}

export interface HabitSessionInput {
  readonly day: DayOfWeek
  readonly start: string
  readonly minutes: number
  readonly title?: string
  readonly exercises?: readonly string[]
}

export interface HabitProposalInput {
  readonly title: string
  readonly description?: string
  readonly date: string
  readonly weeklyTarget?: number
  readonly weeks?: number
  readonly sessions: readonly HabitSessionInput[]
  readonly exercises?: readonly HabitExerciseInput[]
  readonly details?: readonly (Readonly<Record<string, unknown>> & { kind: string })[]
}

export interface HabitProposalSession {
  readonly day: DayOfWeek
  /** Its first day on or after the habit's start. */
  readonly date: string
  readonly start: string
  readonly end: string
  readonly minutes: number
  readonly title?: string
  readonly details?: DetailBlock[]
}

export interface HabitProposal {
  readonly title: string
  readonly description?: string
  readonly date: string
  /** Absent: it keeps going. */
  readonly weeks?: number
  readonly weeklyTarget: number
  /**
   * There only when the setting shares no blocks and one was flagged shared, so
   * that flag was asked for. Without it Confirm follows the setting it finds.
   */
  readonly sharingAsked?: true
  /** In the order their first days come. */
  readonly sessions: readonly HabitProposalSession[]
}

interface HabitBuilt {
  readonly ok: true
  readonly proposal: HabitProposal
}
interface HabitRefused {
  readonly ok: false
  readonly error: string
}
export type HabitProposalResult = HabitBuilt | HabitRefused

export interface HabitProposalSummary {
  readonly proposed: string
  readonly from: string
  readonly weeks: number | 'open-ended'
  readonly weeklyTarget: number
  readonly sessions: readonly string[]
}

const EXERCISE_KEYS: readonly string[] = ['id', 'name', 'dose', 'cues', 'variant', 'diagram']
const dateSchema = z.iso.date()
const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)

/** Ends the build with a message for the model; caught in `buildHabitProposal`. */
class HabitRefusal extends Error {}

function refuseRepeats(values: readonly string[], message: (repeated: string) => string): void {
  const repeated = values.find((value, index) => values.indexOf(value) !== index)
  if (repeated !== undefined) throw new HabitRefusal(message(repeated))
}

/** The exercise, or a circuit's parts, with no diagram that would fail the strict parse. */
function withoutBadDiagrams(item: unknown): unknown {
  const plan = dropInvalidDiagrams({ routes: [{ items: [item] }] }) as {
    readonly routes: readonly [{ readonly items: readonly [unknown] }]
  }
  return plan.routes[0].items[0]
}

/**
 * The exercise as written, once it is known to store. Its bad diagrams stay in:
 * `cleanModelDetails` drops and reports them with the block they end up in.
 */
function checkedExercise(exercise: HabitExerciseInput): Readonly<Record<string, unknown>> {
  const unknownKey = Object.keys(exercise).find((key) => !EXERCISE_KEYS.includes(key))
  if (unknownKey !== undefined) {
    throw new HabitRefusal(
      `Exercise "${exercise.id}" has a key it cannot take: ${unknownKey}. Use only ${EXERCISE_KEYS.join(', ')}.`,
    )
  }
  const item = { ...exercise, cues: exercise.cues ?? [] }
  const parsed = sessionItemSchema.safeParse(withoutBadDiagrams(item))
  if (!parsed.success) {
    throw new HabitRefusal(
      `Exercise "${exercise.id}" is not valid: ${z.prettifyError(parsed.error)}`,
    )
  }
  return item
}

/** Every exercise by its id, checked; refuses an id defined twice or one no session names. */
function exercisesById(
  exercises: readonly HabitExerciseInput[],
  sessions: readonly HabitSessionInput[],
): ReadonlyMap<string, Readonly<Record<string, unknown>>> {
  refuseRepeats(
    exercises.map(({ id }) => id),
    (id) => `Two exercises have the id "${id}". Give each exercise its own id.`,
  )
  const used = new Set(sessions.flatMap((session) => session.exercises ?? []))
  const unused = exercises.find(({ id }) => !used.has(id))
  if (unused !== undefined) {
    throw new HabitRefusal(
      `No session uses the exercise "${unused.id}". Name it in a session or leave it out.`,
    )
  }
  return new Map(exercises.map((exercise) => [exercise.id, checkedExercise(exercise)]))
}

/** A calendar day's place in `WEEKDAY_ORDER`. Read in UTC, so no zone moves it. */
function weekdayIndex(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay()
}

/** The first `day` on or after `date`. Counted in UTC, so no zone or clock change moves it. */
function firstOn(date: string, day: DayOfWeek): string {
  const wait =
    (WEEKDAY_ORDER.indexOf(day) - weekdayIndex(date) + WEEKDAY_ORDER.length) % WEEKDAY_ORDER.length
  const first = new Date(`${date}T00:00:00Z`)
  first.setUTCDate(first.getUTCDate() + wait)
  const written = first.toISOString().slice(0, ISO_DATE_LENGTH)
  // Past the year 9999 a date takes more digits than YYYY-MM-DD has.
  if (!dateSchema.safeParse(written).success) {
    throw new HabitRefusal(`There is no ${day} left on the calendar from ${date}. Start earlier.`)
  }
  return written
}

function endOf(session: HabitSessionInput): string {
  if (!timeSchema.safeParse(session.start).success) {
    throw new HabitRefusal(
      `${session.day} starts at ${session.start}, which is not a time. Use HH:MM, 00:00 to 23:59.`,
    )
  }
  const end = minuteOfDay(session.start) + session.minutes
  if (end >= MINUTES_PER_DAY) {
    throw new HabitRefusal(
      `The ${session.day} session at ${session.start} would run to midnight or past it. Start it earlier or make it shorter.`,
    )
  }
  return [Math.floor(end / MINUTES_PER_HOUR), end % MINUTES_PER_HOUR]
    .map((part) => String(part).padStart(TIME_DIGITS, '0'))
    .join(':')
}

/**
 * The session's plan, then the blocks every session gets. The ids are made
 * here and are the same for the same plan, so two sessions that match compare
 * equal and store as one.
 */
function detailsOf(
  session: HabitSessionInput,
  exercises: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  common: NonNullable<HabitProposalInput['details']>,
  sharedDefault: boolean,
): DetailBlock[] | undefined {
  const ids = session.exercises ?? []
  refuseRepeats(
    ids,
    (id) => `The ${session.day} session lists the exercise "${id}" twice. List it once.`,
  )
  const items = ids.map((id) => {
    const item = exercises.get(id)
    if (item === undefined) {
      throw new HabitRefusal(
        `The ${session.day} session names the exercise "${id}", which is not in the exercises list.`,
      )
    }
    return item
  })
  const plan = { routes: [{ id: 'route', name: 'Main', items }] }
  const raw = [
    ...(items.length > 0 ? [{ id: 'plan', kind: 'exercise', plan }] : []),
    ...common.map((block, index) => ({ ...block, id: `block-${index + 1}` })),
  ]
  if (raw.length === 0) return undefined
  const cleaned = cleanModelDetails(raw, sharedDefault)
  if (!cleaned.ok) throw new HabitRefusal(cleaned.error)
  return cleaned.details
}

function assemble(input: HabitProposalInput, sharedDefault: boolean): HabitProposal {
  const { title, description, date, weeks, sessions, exercises = [], details = [] } = input
  if (!dateSchema.safeParse(date).success) {
    throw new HabitRefusal(`${date} is not a date on the calendar. Use YYYY-MM-DD.`)
  }
  refuseRepeats(
    sessions.map(({ day }) => day),
    (day) =>
      `Two sessions are on ${day}. A habit has one session a day: propose the second as its own habit.`,
  )
  const weeklyTarget = input.weeklyTarget ?? sessions.length
  if (weeklyTarget > sessions.length) {
    throw new HabitRefusal(
      `weeklyTarget is ${weeklyTarget}, but the week has only ${sessions.length} to do. Lower it or add sessions.`,
    )
  }
  if (details.some(({ kind }) => kind === 'exercise')) {
    throw new HabitRefusal(
      'details cannot hold an exercise block. Put exercises in the exercises list and name them in each session.',
    )
  }
  const byId = exercisesById(exercises, sessions)
  const built = sessions.map((session): HabitProposalSession => {
    const blocks = detailsOf(session, byId, details, sharedDefault)
    return {
      day: session.day,
      date: firstOn(date, session.day),
      start: session.start,
      end: endOf(session),
      minutes: session.minutes,
      ...(session.title !== undefined && { title: session.title }),
      ...(blocks !== undefined && { details: blocks }),
    }
  })
  const sharesBlock = built.some((session) => session.details?.some(({ shared }) => shared))
  return {
    title,
    ...(description !== undefined && { description }),
    date,
    ...(weeks !== undefined && { weeks }),
    weeklyTarget,
    ...(!sharedDefault && sharesBlock && { sharingAsked: true }),
    sessions: built.sort((a, b) => a.date.localeCompare(b.date)),
  }
}

/**
 * The habit the model asked for, ready for the card, or why it cannot be one.
 * A bad diagram costs only itself (reported); anything else refuses the call,
 * also what only the card's own check (`parseHabitProposal`) would turn down.
 */
export function buildHabitProposal(
  input: HabitProposalInput,
  sharedDefault: boolean,
): HabitProposalResult {
  try {
    const proposal = assemble(input, sharedDefault)
    const parsed = habitProposalSchema.safeParse(proposal)
    if (parsed.success) return { ok: true, proposal }
    return { ok: false, error: `The habit is not valid: ${z.prettifyError(parsed.error)}` }
  } catch (error) {
    if (error instanceof HabitRefusal) return { ok: false, error: error.message }
    throw error
  }
}

function minuteOfDay(time: string): number {
  const [hours, minutes] = time.split(':').map(Number) as [number, number]
  return hours * MINUTES_PER_HOUR + minutes
}

const habitSessionSchema = z
  .strictObject({
    day: dayOfWeekSchema,
    date: dateSchema,
    start: timeSchema,
    end: timeSchema,
    minutes: z.number().int().positive(),
    title: z.string().min(1).max(MAX_TITLE_LENGTH).optional(),
    details: detailBlocksSchema.optional(),
  })
  .refine(({ day, date }) => WEEKDAY_ORDER[weekdayIndex(date)] === day, {
    message: 'The day is not the day of the date',
    path: ['day'],
  })
  .refine(({ start, end, minutes }) => minuteOfDay(end) - minuteOfDay(start) === minutes, {
    message: 'The length is not the time from start to end',
    path: ['minutes'],
  })

const habitProposalSchema = z.strictObject({
  title: z.string().min(1).max(MAX_TITLE_LENGTH),
  description: z.string().max(MAX_DESCRIPTION_LENGTH).optional(),
  date: dateSchema,
  weeks: z.number().int().min(MIN_HABIT_WEEKS).max(MAX_HABIT_WEEKS).optional(),
  weeklyTarget: weeklyTargetSchema,
  sharingAsked: z.literal(true).optional(),
  sessions: z
    .array(habitSessionSchema)
    .min(1)
    .max(MAX_HABIT_SESSIONS)
    .refine((sessions) => new Set(sessions.map(({ day }) => day)).size === sessions.length, {
      message: 'Two sessions are on one weekday',
    }),
})

/** A stored or streamed tool output as a proposal; null for a tool error or anything else. */
export function parseHabitProposal(output: unknown): HabitProposal | null {
  const parsed = habitProposalSchema.safeParse(output)
  return parsed.success ? parsed.data : null
}

function sessionLine({ day, date, start, end, title, details = [] }: HabitProposalSession): string {
  const blocks = summarizeDetailBlocks(details, MAX_DETAIL_LINES_PER_EVENT)
  const heading = `${day} ${date} ${start}-${end}${title === undefined ? '' : ` ${title}`}`
  return [heading, ...blocks].join('; ')
}

/** What the model reads back: the week in short lines, never the plans it just wrote. */
export function habitProposalSummaryForModel(proposal: HabitProposal): HabitProposalSummary {
  return {
    proposed: proposal.title,
    from: proposal.date,
    weeks: proposal.weeks ?? 'open-ended',
    weeklyTarget: proposal.weeklyTarget,
    sessions: proposal.sessions.map(sessionLine),
  }
}
