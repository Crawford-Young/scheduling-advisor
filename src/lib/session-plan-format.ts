// Plain-English rendering of a SessionPlan for the session page and the
// calendar popover (habits slice 3). Pure — no db or auth — and client-safe.
// Times are LOCAL wall clock (local Date getters only, never ISO substrings),
// per the repo's local-wall-clock invariant.

import { reportMessage } from '@/lib/report-error'
import {
  detailBlocksSchema,
  findExerciseBlock,
  type DetailBlock,
  type ExerciseBlock,
} from '@/lib/schemas/detail-blocks'
import type { Dose, SessionPlan } from '@/lib/schemas/session-plan'

const SECONDS_PER_MINUTE = 60
// Rests and interval segments read as seconds ("rest 90 s") until they reach
// this length, then as minutes ("rest 3 min") — the plan's own wording style.
const SHORT_SPAN_MAX_SEC = 120
const SUMMARY_NAME_COUNT = 3
const SUMMARY_SEPARATOR = ' · '
const SUMMARY_ELLIPSIS = ' …'

const DAY_SHORT_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const
const NOON_HOUR = 12
const HOURS_PER_HALF_DAY = 12
const MINUTE_PAD_WIDTH = 2
const RANGE_DASH = '–'
const ALL_DAY_LABEL = 'All day'

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`
}

/** `30` → "30 s", `120` → "2 min", `90` → "1 min 30 s". */
export function formatSeconds(seconds: number): string {
  if (seconds < SECONDS_PER_MINUTE) return `${seconds} s`
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE)
  const rest = seconds % SECONDS_PER_MINUTE
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`
}

/** Rest and interval spans: "90 s" below 2 min, then `formatSeconds` ("3 min"). */
export function formatSpan(seconds: number): string {
  return seconds < SHORT_SPAN_MAX_SEC ? `${seconds} s` : formatSeconds(seconds)
}

function eachSide(perSide: boolean | undefined): string {
  return perSide === true ? ' each side' : ''
}

function restClause(restSec: number | undefined): string {
  return restSec !== undefined && restSec > 0 ? `, rest ${formatSpan(restSec)}` : ''
}

/**
 * One dose in plain English, e.g. "3 sets of 5 to 8, rest 90 s" or
 * "8 rounds: 30 s hard, 90 s easy". A circuit renders only its rounds and
 * between-round rest — the UI lists its parts separately.
 */
export function formatDose(dose: Dose): string {
  switch (dose.kind) {
    case 'sets': {
      const reps =
        dose.repsMin === dose.repsMax ? `${dose.repsMin}` : `${dose.repsMin} to ${dose.repsMax}`
      const weight = dose.weight !== undefined ? ` at ${dose.weight}` : ''
      return `${plural(dose.sets, 'set')} of ${reps}${eachSide(dose.perSide)}${weight}${restClause(dose.restSec)}`
    }
    case 'hold':
      return `${plural(dose.holds, 'hold')} of ${formatSeconds(dose.holdSec)}${eachSide(dose.perSide)}${restClause(dose.restSec)}`
    case 'duration': {
      const time = formatSeconds(Math.round(dose.minutes * SECONDS_PER_MINUTE))
      const effort = dose.effort !== undefined ? ` at ${dose.effort}` : ''
      return `${time}${eachSide(dose.perSide)}${effort}`
    }
    case 'intervals': {
      const work = `${formatSpan(dose.workSec)} ${dose.workEffort ?? 'work'}`
      const rest =
        dose.restSec > 0 ? `, ${formatSpan(dose.restSec)} ${dose.restEffort ?? 'rest'}` : ''
      return `${plural(dose.rounds, 'round')}${eachSide(dose.perSide)}: ${work}${rest}`
    }
    case 'circuit':
      return `${plural(dose.rounds, 'round')}${eachSide(dose.perSide)}${restClause(dose.restSec)}`
  }
}

/** "1 item" / "6 items". */
export function formatItemCount(count: number): string {
  return plural(count, 'item')
}

/** One line for the calendar popover: "4 items · Squat, Push-up, Row …". */
export function summarizeSessionPlan(plan: SessionPlan, routeIndex = 0): string {
  // sessionPlanSchema guarantees at least one route.
  const route = plan.routes[routeIndex] ?? plan.routes[0]!
  const names = route.items.slice(0, SUMMARY_NAME_COUNT).map((i) => i.name)
  const more = route.items.length > SUMMARY_NAME_COUNT ? SUMMARY_ELLIPSIS : ''
  return `${formatItemCount(route.items.length)}${SUMMARY_SEPARATOR}${names.join(', ')}${more}`
}

function parseDetails(value: unknown, source: 'event' | 'series'): DetailBlock[] | null {
  if (value === null || value === undefined) return null
  const result = detailBlocksSchema.safeParse(value)
  if (result.success) return result.data
  reportMessage(`Invalid details on ${source}; ignoring them`)
  return null
}

function exerciseFrom(value: unknown, source: 'event' | 'series'): ExerciseBlock | null {
  const blocks = parseDetails(value, source)
  return blocks === null ? null : findExerciseBlock(blocks)
}

/**
 * The exercise block a session shows: the event's own exercise block wins,
 * else its series' block. An invalid stored `details` value is reported and
 * treated as absent.
 */
export function resolveExerciseBlock(
  eventDetails: unknown,
  seriesDetails: unknown,
): ExerciseBlock | null {
  return exerciseFrom(eventDetails, 'event') ?? exerciseFrom(seriesDetails, 'series')
}

export interface SummaryEventInput {
  readonly id: string
  readonly seriesId: string | null
  readonly details: unknown
}

export interface SummarySeriesInput {
  readonly id: string
  readonly details: unknown
}

/**
 * Event id → popover summary, for every event with a resolvable exercise
 * block. Each series' details are validated once and reused for every
 * occurrence, so a corrupt series reports once rather than once per occurrence.
 */
export function buildSessionSummaries(
  events: readonly SummaryEventInput[],
  series: readonly SummarySeriesInput[],
): Record<string, string> {
  const seriesBlocks = new Map(series.map((s) => [s.id, exerciseFrom(s.details, 'series')]))
  const summaries: Record<string, string> = {}
  for (const event of events) {
    const seriesBlock = event.seriesId !== null ? (seriesBlocks.get(event.seriesId) ?? null) : null
    const block = exerciseFrom(event.details, 'event') ?? seriesBlock
    if (block !== null) summaries[event.id] = summarizeSessionPlan(block.plan)
  }
  return summaries
}

function formatDay(date: Date): string {
  return `${DAY_SHORT_NAMES[date.getDay()]} ${date.getDate()} ${MONTH_SHORT_NAMES[date.getMonth()]}`
}

function formatClock(date: Date, use24h: boolean): string {
  const minutes = String(date.getMinutes()).padStart(MINUTE_PAD_WIDTH, '0')
  const hour = date.getHours()
  if (use24h) return `${hour}:${minutes}`
  const hour12 = hour % HOURS_PER_HALF_DAY === 0 ? HOURS_PER_HALF_DAY : hour % HOURS_PER_HALF_DAY
  return `${hour12}:${minutes} ${hour < NOON_HOUR ? 'AM' : 'PM'}`
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

/**
 * The session page eyebrow in LOCAL wall clock, e.g. "Mon 30 Nov · 17:15–18:08".
 * Call it only in the browser — the server cannot know the viewer's zone.
 */
export function formatSessionWhen(
  start: Date,
  end: Date | null,
  allDay: boolean,
  use24h: boolean,
): string {
  const day = formatDay(start)
  if (allDay) return `${day}${SUMMARY_SEPARATOR}${ALL_DAY_LABEL}`
  const from = formatClock(start, use24h)
  if (end === null) return `${day}${SUMMARY_SEPARATOR}${from}`
  const endDay = isSameLocalDay(start, end) ? '' : `${formatDay(end)} `
  return `${day}${SUMMARY_SEPARATOR}${from}${RANGE_DASH}${endDay}${formatClock(end, use24h)}`
}

const MS_PER_MINUTE = 60_000

/** Planned length in whole minutes; null for an all-day or unscheduled event. */
export function sessionDurationMinutes(
  startAt: Date | null,
  endAt: Date | null,
  allDay: boolean,
): number | null {
  if (allDay || startAt === null || endAt === null) return null
  return Math.round((endAt.getTime() - startAt.getTime()) / MS_PER_MINUTE)
}
