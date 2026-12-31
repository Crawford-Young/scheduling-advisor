import type { JSONValue } from 'ai'
import { z } from 'zod'
import { CLIPPED_MARK, singleLine } from '@/lib/chat/card-signal'
import { titleMatches } from '@/lib/chat/event-target'
import { formatWeekdays, minutesSinceMidnight } from '@/lib/chat/proposal-series'
import { WEEKDAY_ORDER, dayOfWeekSchema } from '@/lib/chat/weekdays'
import { replaceEditedPlansSchema, type EditedPlanSession } from '@/lib/edited-plans'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import { BASE_SLOT, type DayVariant, type SeriesSlot } from '@/lib/schemas/series-variants'
import { weeklyTargetSchema } from '@/lib/schemas/tracking'
import { describeSeriesPattern, type SeriesPatternInput } from '@/lib/series-pattern-words'
import {
  ALL_WEEKDAYS,
  daySlots,
  ruleWeekdays,
  slotClash,
  slotsOnRuleDays,
  type SlotRule,
} from '@/lib/series-slots'
import { seriesZoneNote } from '@/lib/series-zone-note'
import { minutesToTimeString } from '@/lib/time-of-day'
import { sessionsPerWeek } from '@/lib/weekly-target'

// Cy's proposeSeriesChanges: a change to a whole series, one card each. Pure:
// what a call may ask, the card a change draws or why it draws none, what the
// card's Confirm sends back, and what the model reads. It names where each
// field ends, never a shift, so the same call sent again finds nothing to
// change. The reads and the write are src/server/chat-series-changes.ts.

/** The most series one call may change, and the most cards one confirm may send. */
export const MAX_SERIES_CHANGES = 20
const MAX_MINUTES = 1440
const VERSION_LENGTH = 64

const seriesChangeRequestSchema = z.object({
  ref: z.string().describe("The series' ref, e.g. s2"),
  expectedTitle: z.string().describe("The series' title as listed"),
  title: z.string().trim().min(1).max(MAX_TITLE_LENGTH).optional().describe('New title'),
  start: z
    .string()
    .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
    .optional()
    .describe("New start, HH:mm in the series' own zone"),
  minutes: z.number().int().min(1).max(MAX_MINUTES).optional().describe('New length'),
  weekdays: z
    .array(dayOfWeekSchema)
    .min(1)
    .max(WEEKDAY_ORDER.length)
    .optional()
    .describe('Every weekday it then runs on'),
  habit: z.object({ on: z.boolean(), weeklyTarget: weeklyTargetSchema.optional() }).optional(),
})

/** One series the model names, and what it should become. */
export type SeriesChangeRequest = z.infer<typeof seriesChangeRequestSchema>

export const seriesChangeInputSchema = z
  .object({ changes: z.array(seriesChangeRequestSchema).min(1).max(MAX_SERIES_CHANGES) })
  .refine(({ changes }) => new Set(changes.map(({ ref }) => ref)).size === changes.length, {
    message: 'Name each series once, with all its changes together',
  })
export type SeriesChangeInput = z.infer<typeof seriesChangeInputSchema>

/** The fields of the stored series a change reads. */
export interface SeriesChangeRow extends SlotRule, SeriesPatternInput {
  readonly startMinutes: number
  readonly slots: readonly SeriesSlot[]
  readonly dayVariants: readonly DayVariant[]
  readonly timeZone: string | null
  readonly tracked: boolean
  readonly weeklyTarget: number | null
  readonly fixed: boolean
  readonly mergedIntoId: string | null
}

const seriesChangesSchema = z
  .strictObject({
    title: z.string().min(1).max(MAX_TITLE_LENGTH).optional(),
    startMinutes: z
      .number()
      .int()
      .min(0)
      .max(MAX_MINUTES - 1)
      .optional(),
    durationMin: z.number().int().min(1).max(MAX_MINUTES).optional(),
    /** Beside `weekdays` when the series was daily. */
    freq: z.literal('weekly').optional(),
    weekdays: z
      .array(
        z
          .number()
          .int()
          .min(0)
          .max(WEEKDAY_ORDER.length - 1),
      )
      .min(1)
      .max(WEEKDAY_ORDER.length)
      .optional(),
    tracked: z.boolean().optional(),
    weeklyTarget: weeklyTargetSchema.optional(),
  })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined), {
    message: 'A card changes something',
  })

/** The fields a card changes, as the series stores them. */
export type SeriesChanges = Readonly<z.infer<typeof seriesChangesSchema>>

/** What one card's Confirm sends; "Save anyway" adds the sessions the answer named. */
export const seriesConfirmSchema = z.strictObject({
  seriesId: z.uuid(),
  version: z.string().length(VERSION_LENGTH),
  changes: seriesChangesSchema,
  replaceEditedPlans: replaceEditedPlansSchema,
})
export type SeriesConfirmInput = z.infer<typeof seriesConfirmSchema>

export const seriesConfirmListSchema = z.array(seriesConfirmSchema).min(1).max(MAX_SERIES_CHANGES)

/** Why a confirmed card changed nothing, for the refusals that carry nothing more. */
export type SeriesChangeRefusal = 'missing' | 'merged' | 'fixed' | 'changed' | 'invalid' | 'failed'

/** The answer to one confirmed card. */
export type ConfirmSeriesChangeResult =
  | { readonly done: true }
  | { readonly refused: SeriesChangeRefusal }
  /** A fixed session stands where another would go: `message` names it, for the person. */
  | { readonly refused: 'blocked'; readonly message: string }
  /** Sessions whose edited plan would go: "Save anyway" sends back exactly these ids. */
  | { readonly refused: 'edited_plans'; readonly sessions: readonly EditedPlanSession[] }

/** One answer per card, in order, or the whole list's refusal, with nothing written. */
export type ConfirmSeriesChangesResult =
  { readonly results: readonly ConfirmSeriesChangeResult[] } | { readonly refused: 'failed' }

/** Why a change draws no card. */
export type SeriesLeftOutReason =
  | 'unchanged'
  | 'unknown'
  | 'mismatch'
  | 'fixed'
  | 'merged'
  | 'weekdays'
  | 'clash'
  | 'target'
  | 'no_target'
  | 'confirmed'

export const SERIES_LEFT_OUT_NOTES: Readonly<Record<SeriesLeftOutReason, string>> = Object.freeze({
  unchanged: 'Nothing to change.',
  unknown: 'Series not found.',
  mismatch: 'The series has another title.',
  fixed: 'Fixed. Only the Events page can change it.',
  merged: 'Merged into another series. Change that one.',
  weekdays: 'Repeats by month or year, so it takes no weekdays.',
  clash: 'Two of its times would start together on one day.',
  target: 'The weekly target is above its sessions a week.',
  no_target: 'Repeats by month or year, so it takes no weekly target.',
  confirmed: 'A confirmed card in this chat already changed this.',
})

/** The words of one card. `title` is the stored one. */
export interface SeriesCardWords {
  readonly title: string
  /** One per changed field: "Start: 07:00 → 06:30". */
  readonly lines: readonly string[]
}

/** What a change draws, before the server adds the series' id and version. */
export interface SeriesCardDraft extends SeriesCardWords {
  readonly notes: readonly string[]
  readonly changes: SeriesChanges
  /** "Los Angeles time", when its times are on another clock than the viewer's. */
  readonly zone?: string
}

/** One card, as the browser gets it. */
export interface SeriesChangeCard extends SeriesCardWords {
  readonly seriesId: string
  readonly notes: readonly string[]
  readonly changes: SeriesChanges
  readonly version: string
}

/** What one call drew, and what it left out. */
export interface SeriesChangeProposal {
  readonly cards: readonly SeriesChangeCard[]
  /** What was left out, in words for the person. */
  readonly notes: readonly string[]
  /** The same for the model, by ref. */
  readonly leftOut: Readonly<Record<string, string>>
  /** The zone of each drawn series whose times are on another clock, by ref. */
  readonly zones: Readonly<Record<string, string>>
}

const ARROW = ' → '
const PART_SEPARATOR = ' · '
const UPCOMING_NOTE = 'Applies to upcoming sessions.'
const EXTRA_TIMES_NOTE = 'The extra times stay as they are.'
const OWN_TITLES_NOTE = 'Days or times with their own title keep it.'

function daysText(weekdays: readonly number[]): string {
  if (weekdays.length === ALL_WEEKDAYS.length) return 'Every day'
  return formatWeekdays(weekdays.map((day) => WEEKDAY_ORDER[day]!)).replaceAll(PART_SEPARATOR, ', ')
}

type HabitState = Pick<SeriesChangeRow, 'tracked' | 'weeklyTarget'>

function habitText({ tracked, weeklyTarget }: HabitState): string {
  if (!tracked) return 'off'
  return weeklyTarget === null ? 'on' : `on, ${weeklyTarget} a week`
}

/** The sessions a week of a weekly or daily rule, each of its times counted. */
function weekCount(rule: SlotRule): number {
  return ruleWeekdays(rule).reduce((sum, day) => sum + daySlots(rule, day).length, 0)
}

/** `row` once the change's own fields are stored, without what stood on a day it leaves. */
function changedRow(row: SeriesChangeRow, changes: SeriesChanges): SeriesChangeRow {
  const after = { ...row, ...changes }
  const days = ruleWeekdays(after)
  return {
    ...after,
    slots: slotsOnRuleDays(row.slots, days),
    dayVariants: row.dayVariants.filter(({ weekday }) => days.includes(weekday)),
  }
}

function weekdayChange(
  row: SeriesChangeRow,
  { weekdays }: SeriesChangeRequest,
): SeriesChanges | 'weekdays' {
  if (weekdays === undefined) return {}
  if (row.freq !== 'weekly' && row.freq !== 'daily') return 'weekdays'
  const days = ALL_WEEKDAYS.filter((day) => weekdays.includes(WEEKDAY_ORDER[day]!))
  if (daysText(days) === daysText(ruleWeekdays(row))) return {}
  return { ...(row.freq === 'daily' && { freq: 'weekly' as const }), weekdays: days }
}

function habitChange(
  row: SeriesChangeRow,
  after: SeriesChangeRow,
  { habit }: SeriesChangeRequest,
): SeriesChanges | 'target' | 'no_target' {
  if (habit === undefined) return {}
  const tracked = habit.on === row.tracked ? {} : { tracked: habit.on }
  if (!habit.on) return tracked
  if (after.freq !== 'weekly' && after.freq !== 'daily') {
    return habit.weeklyTarget === undefined ? tracked : 'no_target'
  }
  const most = weekCount(after)
  if (habit.weeklyTarget !== undefined && habit.weeklyTarget > most) return 'target'
  const target =
    habit.weeklyTarget ??
    Math.min(row.weeklyTarget ?? sessionsPerWeek(after.freq, after.weekdays ?? []), most)
  return target === row.weeklyTarget ? tracked : { ...tracked, weeklyTarget: target }
}

function changeLines(row: SeriesChangeRow, after: SeriesChangeRow): string[] {
  const line = (label: string, from: string, to: string): string[] =>
    from === to ? [] : [`${label}: ${from}${ARROW}${to}`]
  return [
    ...line('Title', singleLine(row.title), singleLine(after.title)),
    ...line(
      'Start',
      minutesToTimeString(row.startMinutes),
      minutesToTimeString(after.startMinutes),
    ),
    ...line('Length', `${row.durationMin}`, `${after.durationMin}`).map((text) => `${text} min`),
    ...line('Days', daysText(ruleWeekdays(row)), daysText(ruleWeekdays(after))),
    ...line('Habit', habitText(row), habitText(after)),
  ]
}

/** Which days keep a start or length of their own that the change does not reach. */
function ownTimesNote(after: SeriesChangeRow, changes: SeriesChanges): string[] {
  const start = changes.startMinutes !== undefined
  const length = changes.durationMin !== undefined
  const days = after.dayVariants
    .filter(
      (own) =>
        (own.slot ?? BASE_SLOT) === BASE_SLOT &&
        ((start && own.startMinutes !== undefined) || (length && own.durationMin !== undefined)),
    )
    .map(({ weekday }) => WEEKDAY_ORDER[weekday]!)
  if (days.length === 0) return []
  const what = start && length ? 'start or length' : start ? 'start' : 'length'
  return [`${days.join(', ')} ${days.length === 1 ? 'keeps its' : 'keep their'} own ${what}.`]
}

function cardNotes(
  after: SeriesChangeRow,
  changes: SeriesChanges,
  zone: string | null,
): readonly string[] {
  const retimed = changes.startMinutes !== undefined || changes.durationMin !== undefined
  const ownTitle = [...after.slots, ...after.dayVariants].some(({ title }) => title !== undefined)
  const sessions = weekCount(after)
  const { weeklyTarget } = after
  const unreached =
    changes.weekdays !== undefined &&
    after.tracked &&
    weeklyTarget !== null &&
    weeklyTarget > sessions
  return [
    UPCOMING_NOTE,
    ...ownTimesNote(after, changes),
    ...(retimed && after.slots.length > 0 ? [EXTRA_TIMES_NOTE] : []),
    ...(changes.title !== undefined && ownTitle ? [OWN_TITLES_NOTE] : []),
    ...(unreached
      ? [`The weekly target stays ${weeklyTarget}, above the ${sessions} it now has a week.`]
      : []),
    ...(zone === null ? [] : [`Its times are in ${zone}.`]),
  ]
}

/**
 * The card `request` draws over the stored series, or why it draws none. The
 * title named must be the series' own, or the new one it already took.
 */
export function seriesChangeCard(
  row: SeriesChangeRow,
  request: SeriesChangeRequest,
  viewer: { readonly timeZone: string; readonly now: Date },
): SeriesCardDraft | SeriesLeftOutReason {
  const { title, expectedTitle, start, minutes } = request
  const renamed = title !== undefined && titleMatches(row.title, title)
  if (!titleMatches(row.title, expectedTitle) && !renamed) return 'mismatch'
  if (row.mergedIntoId !== null) return 'merged'
  if (row.fixed) return 'fixed'
  const days = weekdayChange(row, request)
  if (typeof days === 'string') return days
  const startMinutes = start === undefined ? row.startMinutes : minutesSinceMidnight(start)
  const rule: SeriesChanges = {
    ...(title !== undefined && title !== row.title && { title }),
    ...(startMinutes !== row.startMinutes && { startMinutes }),
    ...(minutes !== undefined && minutes !== row.durationMin && { durationMin: minutes }),
    ...days,
  }
  const habit = habitChange(row, changedRow(row, rule), request)
  if (typeof habit === 'string') return habit
  const changes: SeriesChanges = { ...rule, ...habit }
  if (Object.keys(changes).length === 0) return 'unchanged'
  const after = changedRow(row, changes)
  if (slotClash(after) !== null) return 'clash'
  const zone = seriesZoneNote(row.timeZone, viewer.timeZone, viewer.now)
  return {
    title: row.title,
    lines: changeLines(row, after),
    notes: cardNotes(after, changes, zone),
    changes,
    ...(zone !== null && { zone }),
  }
}

/** Whether the stored series already has every field the card would change. */
export function holdsSeriesChange(
  row: Pick<SeriesChangeRow, keyof SeriesChanges>,
  { weekdays, ...changes }: SeriesChanges,
): boolean {
  const fields = Object.entries(changes) as [keyof typeof changes, unknown][]
  return (
    fields.every(([field, value]) => value === undefined || row[field] === value) &&
    (weekdays === undefined || JSON.stringify(row.weekdays) === JSON.stringify(weekdays))
  )
}

/** How a card is named, before what it changes. */
export function seriesChangeHead(title: string): string {
  return `Change series ${singleLine(title)}`
}

/** The one line that names a card, in its `Proposed:` and `[CONFIRMED]` lines. */
export function seriesChangeSummary({ title, lines }: SeriesCardWords): string {
  return [seriesChangeHead(title), ...lines].join(PART_SEPARATOR)
}

/** Whether a confirmed summary names the series now called `title`. */
function namesSeries(summary: string, title: string): boolean {
  if (`${summary}${PART_SEPARATOR}`.startsWith(`${seriesChangeHead(title)}${PART_SEPARATOR}`))
    return true
  return summary.startsWith('Change series ') && bringsTo(summary, 'Title', singleLine(title))
}

/** Whether a confirmed summary's `label` line ends where the field is now. */
function bringsTo(summary: string, label: string, now: string): boolean {
  const opening = `${PART_SEPARATOR}${label}: `
  const at = summary.indexOf(opening)
  if (at < 0) return summary.endsWith(CLIPPED_MARK) && label !== 'Title'
  const [line] = summary.slice(at + opening.length).split(PART_SEPARATOR)
  return line!.endsWith(CLIPPED_MARK) || line!.endsWith(`${ARROW}${now}`)
}

/**
 * Whether a confirmed card already brought one of this card's fields to where
 * it is now, so a Retry never makes a relative change ("an hour earlier")
 * twice. A field changed back in the app since no longer counts; a line
 * clipped before it shows the field does.
 */
export function hasConfirmedSeriesChange(
  { title, lines }: SeriesCardWords,
  confirmed: readonly string[],
): boolean {
  return confirmed
    .filter((summary) => namesSeries(summary, title))
    .some((summary) =>
      lines.some((line) => {
        const colon = line.indexOf(': ')
        const label = line.slice(0, colon)
        const from = line.slice(colon + 2, line.lastIndexOf(ARROW))
        return bringsTo(summary, label, label === 'Length' ? `${from} min` : from)
      }),
    )
}

export const SERIES_CHANGE_TOOL_NAME = 'proposeSeriesChanges'

/** What a call's output draws: its cards, and the notes under them. */
export type DrawnSeriesChanges = Pick<SeriesChangeProposal, 'cards' | 'notes'>

const drawnSeriesChangesSchema = z.object({
  cards: z
    .array(
      z.object({
        seriesId: z.uuid(),
        title: z.string(),
        lines: z.array(z.string()).min(1),
        notes: z.array(z.string()),
        changes: seriesChangesSchema,
        version: z.string().length(VERSION_LENGTH),
      }),
    )
    .min(1)
    .max(MAX_SERIES_CHANGES),
  notes: z.array(z.string()),
})

/** A `proposeSeriesChanges` output, read; null for a refusal or anything Confirm could not send. */
export function parseSeriesChangeProposal(output: unknown): DrawnSeriesChanges | null {
  const parsed = drawnSeriesChangesSchema.safeParse(output)
  return parsed.success ? parsed.data : null
}

const leftOutSchema = z.object({ leftOut: z.record(z.string(), z.unknown()) })

/** Whether a call left out a series that a confirmed card had already changed (a Retry only). */
export function leftOutConfirmedSeries(output: unknown): boolean {
  const parsed = leftOutSchema.safeParse(output)
  return (
    parsed.success && Object.values(parsed.data.leftOut).includes(SERIES_LEFT_OUT_NOTES.confirmed)
  )
}

const drawnSchema = z.object({
  cards: z.array(z.unknown()),
  leftOut: z.record(z.string(), z.string()),
  zones: z.record(z.string(), z.string()),
})

/** What the model is told: how many cards, what was left out and any other zone, by ref. */
export function seriesChangeForModel(output: unknown): JSONValue {
  const parsed = drawnSchema.safeParse(output)
  if (!parsed.success) return output as JSONValue
  const { cards, leftOut, zones } = parsed.data
  return {
    proposed: cards.length,
    ...(Object.keys(leftOut).length > 0 && { leftOut }),
    ...(Object.keys(zones).length > 0 && { zones }),
  }
}

/** One series of a week, as getWeekSchedule lists it: what proposeSeriesChanges can change. */
export interface WeekSeriesEntry {
  readonly ref: string
  readonly title: string
  readonly pattern: string
  readonly start: string
  readonly minutes: number
  readonly tracked: boolean
  readonly weeklyTarget?: number
  readonly fixed?: true
}

export function weekSeriesEntry(ref: string, row: SeriesChangeRow): WeekSeriesEntry {
  const { title, startMinutes, durationMin, tracked, weeklyTarget, fixed } = row
  return {
    ref,
    title,
    pattern: describeSeriesPattern(row, { use24h: true }),
    start: minutesToTimeString(startMinutes),
    minutes: durationMin,
    tracked,
    ...(tracked && weeklyTarget !== null && { weeklyTarget }),
    ...(fixed && { fixed }),
  }
}
