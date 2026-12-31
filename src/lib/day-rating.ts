// Pure core of day ratings (cybond-specs#34): one private 1-5 rating per local
// day with an optional private note beside it, plus the optional birth year
// that sizes the owner's life-in-weeks view.
// No server dependencies, so the actions, the queries and the UI share it.
//
// A date is the viewer's LOCAL calendar date as `YYYY-MM-DD` (Postgres `date`,
// read back as text). "Today" is `localDateKey(now, <tz cookie zone>)`; the
// server never trusts a client's idea of today.
import { z } from 'zod'

export const MIN_DAY_RATING = 1
export const MAX_DAY_RATING = 5

export type DayRating = 1 | 2 | 3 | 4 | 5

/** The scale, low to high. */
export const DAY_RATINGS: readonly DayRating[] = [1, 2, 3, 4, 5]

/** One word per rating; the legend and the rating control's hints read these. */
export const DAY_RATING_LABELS: Readonly<Record<DayRating, string>> = {
  1: 'Rough',
  2: 'Hard',
  3: 'Okay',
  4: 'Good',
  5: 'Great',
}

/**
 * How many days before today a rating may still be set, changed or cleared:
 * day 30 back can, day 31 back is view-only. Only the Your days sheet reaches
 * that far; nothing prompts for those days.
 */
export const RATING_EDIT_DAYS_BACK = 30

/**
 * How many days (today included) prompts and cards may offer: today and
 * yesterday. An older day with no rating reads as missed and is never asked for.
 */
export const PROMPT_WINDOW_DAYS = 2

const DAYS_PER_WEEK = 7
const HEATMAP_WEEKS = 53

/** The year heatmap's span: 53 whole weeks, so a year always fills the grid. */
export const HEATMAP_DAYS = HEATMAP_WEEKS * DAYS_PER_WEEK

/** The youngest age the birth year allows (the app's minimum age). */
export const MIN_BIRTH_AGE = 13
/** The oldest age the birth year allows. */
export const MAX_BIRTH_AGE = 120

export const FUTURE_DATE_ERROR = 'You can only rate today or an earlier day'
export const STALE_DATE_ERROR = `You can only rate today and the ${RATING_EDIT_DAYS_BACK} days before it`

const DAY_MS = 24 * 60 * 60 * 1000

export function isDayRating(value: unknown): value is DayRating {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_DAY_RATING &&
    value <= MAX_DAY_RATING
  )
}

// `z.iso.date()` is strict `YYYY-MM-DD` and refuses impossible dates (Feb 30).
const localDateSchema = z.iso.date()

/** The longest day note, in characters, after trimming. */
export const MAX_DAY_NOTE_LENGTH = 1000

export const NOTE_TOO_LONG_ERROR = `Keep the note to ${MAX_DAY_NOTE_LENGTH} characters or fewer`
export const NOTE_NUL_ERROR = 'A note cannot contain a null character'
export const NOTE_SURROGATE_ERROR = 'A note cannot contain a broken character'

// Postgres `text` refuses U+0000, so it is turned away here as a validation
// error rather than surfacing as a failed write.
const NUL = '\u0000'

// A UTF-16 surrogate with no partner is not text: it cannot be stored as UTF-8.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

// Zero-width space, non-joiner, joiner, word joiner and the byte-order mark:
// they draw nothing, so a note made only of them (and spaces) is blank.
const ONLY_ZERO_WIDTH = /^[\s\u200B-\u200D\u2060\uFEFF]*$/

/**
 * The optional private day note: trimmed and capped; blank (spaces, zero-width
 * characters) or null means "no note".
 */
export const dayNoteSchema = z
  .string()
  .trim()
  .max(MAX_DAY_NOTE_LENGTH, NOTE_TOO_LONG_ERROR)
  .refine((note) => !note.includes(NUL), NOTE_NUL_ERROR)
  .refine((note) => !LONE_SURROGATE.test(note), NOTE_SURROGATE_ERROR)
  .nullable()
  .transform((note) => (note === null || ONLY_ZERO_WIDTH.test(note) ? null : note))

const dayRatingSchema = z.int().min(MIN_DAY_RATING).max(MAX_DAY_RATING)

// `note` has three readings: absent leaves a saved note untouched (a rating tap
// sends none), null or blank clears it, text replaces it. `expectedRating` is
// the rating the sender last saw on the day: with it the write applies only
// while the day still holds that rating and never creates the day, so a note
// saved from a stale tab cannot put back a rating changed elsewhere or bring
// back a cleared day (#268). `noteFrom` is the note a save made on its own (the
// page hidden or left, never a press) started from: when the day holds another
// note, both are kept (`mergedNote` in src/server/core/day-ratings.ts).
// `noteSent` is the text that save's page sent before it, which `note` follows.
export const setDayRatingSchema = z
  .strictObject({
    date: localDateSchema,
    rating: dayRatingSchema,
    note: dayNoteSchema.optional(),
    expectedRating: dayRatingSchema.optional(),
    noteFrom: dayNoteSchema.optional(),
    noteSent: dayNoteSchema.optional(),
  })
  .refine(({ note, expectedRating, noteFrom, noteSent }) =>
    noteFrom === undefined
      ? noteSent === undefined
      : note !== undefined && expectedRating !== undefined,
  )

/** Between two notes kept on one day. */
export const DAY_NOTE_BREAK = '\n'

/** Whether a day's stored note holds `text`: alone, or kept after another note. */
export function holdsDayNote(stored: string | null, text: string | null): boolean {
  if (stored === null || text === null) return stored === text
  return `${DAY_NOTE_BREAK}${stored}`.endsWith(`${DAY_NOTE_BREAK}${text}`)
}

export const clearDayRatingSchema = z.strictObject({ date: localDateSchema })

/** One day's note, asked for by its owner; any of their days, however old. */
export const readDayNoteSchema = z.strictObject({ date: localDateSchema })

function dateToUtcMs(date: string): number {
  return Date.parse(`${date}T00:00:00Z`)
}

/** Calendar days from `date` to `today` (both `YYYY-MM-DD`); negative when `date` is later. */
export function daysBefore(date: string, today: string): number {
  return Math.round((dateToUtcMs(today) - dateToUtcMs(date)) / DAY_MS)
}

const ISO_DATE_LENGTH = 10

/** `date` (`YYYY-MM-DD`) moved by `days` whole calendar days. */
export function shiftDate(date: string, days: number): string {
  return new Date(dateToUtcMs(date) + days * DAY_MS).toISOString().slice(0, ISO_DATE_LENGTH)
}

/** Why `date` cannot be rated when it is `today`, or null when it can. */
export function dayRatingDateError(date: string, today: string): string | null {
  const back = daysBefore(date, today)
  if (back < 0) return FUTURE_DATE_ERROR
  if (back > RATING_EDIT_DAYS_BACK) return STALE_DATE_ERROR
  return null
}

/** Whether `date` can still be rated when it is `today` (the server checks again). */
export function isEditableDay(date: string, today: string): boolean {
  return dayRatingDateError(date, today) === null
}

/** Whether prompts and cards may offer `date` when it is `today`: today or yesterday. */
export function isPromptDay(date: string, today: string): boolean {
  const back = daysBefore(date, today)
  return back >= 0 && back < PROMPT_WINDOW_DAYS
}

export interface BirthYearBounds {
  readonly min: number
  readonly max: number
}

/** The allowed birth years at `now` (UTC year; a day either side of New Year is moot). */
export function birthYearBounds(now: Date): BirthYearBounds {
  const year = now.getUTCFullYear()
  return { min: year - MAX_BIRTH_AGE, max: year - MIN_BIRTH_AGE }
}

/** A birth year within the bounds at `now`, or null to clear it. */
export function birthYearSchema(now: Date): z.ZodNullable<z.ZodInt> {
  const { min, max } = birthYearBounds(now)
  return z.int().min(min).max(max).nullable()
}

/** What the Settings birth-year text means: a year (null clears it) or why not. */
interface BirthYearRead {
  readonly birthYear: number | null
}
interface BirthYearError {
  readonly error: string
}
export type BirthYearInput = BirthYearRead | BirthYearError

const BIRTH_YEAR_PATTERN = /^\d{4}$/

/** Reads the Settings field: blank clears the year, else four digits within the bounds. */
export function parseBirthYearInput(text: string, now: Date): BirthYearInput {
  const trimmed = text.trim()
  if (trimmed === '') return { birthYear: null }
  const { min, max } = birthYearBounds(now)
  const year = BIRTH_YEAR_PATTERN.test(trimmed) ? Number(trimmed) : Number.NaN
  if (!(year >= min && year <= max)) return { error: `Enter a year from ${min} to ${max}.` }
  return { birthYear: year }
}

/** The failed writes of a day's rating, its note and a clear: each may be stored. */
export const RATING_SAVE_FAILED = 'Failed to save rating'
export const NOTE_SAVE_FAILED = 'Failed to save note'
export const RATING_CLEAR_FAILED = 'Failed to clear rating'
