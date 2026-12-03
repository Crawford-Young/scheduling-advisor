// Built-in session timers (habits slice 4). Turns one item's dose into an
// ordered list of timed segments — work, rest and a "Switch sides" cue — that
// `useSegmentTimer` runs. Pure and client-safe: no db, auth or browser APIs.

import type { Dose } from '@/lib/schemas/session-plan'
import { formatSpan } from '@/lib/session-plan-format'

export type TimerSegmentKind = 'work' | 'rest' | 'switch'

export interface TimerSegment {
  readonly label: string
  readonly seconds: number
  readonly kind: TimerSegmentKind
}

/** A set has no time in its dose, so each one gets this long to do its reps. */
export const SET_WORK_SEC = 40
/** The cue between the left and right side. */
export const SWITCH_SIDES_SEC = 5
const GET_READY_SEC = 5

/** The runner's lead-in before the first segment; never part of a segment list. */
export const GET_READY_SEGMENT: TimerSegment = {
  label: 'Get ready',
  seconds: GET_READY_SEC,
  kind: 'rest',
}

const SWITCH_SEGMENT: TimerSegment = {
  label: 'Switch sides',
  seconds: SWITCH_SIDES_SEC,
  kind: 'switch',
}

const SECONDS_PER_MINUTE = 60
const CLOCK_PAD_WIDTH = 2
const SIDES = ['left side', 'right side'] as const

type PartDose = Exclude<Dose, { kind: 'circuit' }>

/**
 * Label pieces around a dose's own wording. A circuit puts the part name in
 * front and the round after it; a per-side circuit fixes the side for its parts.
 */
interface LabelContext {
  readonly prefix: readonly string[]
  readonly side: string | null
  readonly suffix: readonly string[]
}

const TOP_LEVEL: LabelContext = { prefix: [], side: null, suffix: [] }

/** "hold 2 of 3", or nothing when there is only one. */
function counter(noun: string, index: number, count: number): string {
  return count === 1 ? '' : `${noun} ${index} of ${count}`
}

// A plain lowercase word ("plank", "left side") gets a capital; anything a
// person cased on purpose ("eGym row", "iPad stretch") is left as written.
const PLAIN_LOWERCASE_START = /^[a-z][a-z]/

/** Joins the non-empty pieces with commas, capitalizing a plain lowercase start. */
function sentence(pieces: readonly string[], fallback: string): string {
  const text = pieces.filter((piece) => piece !== '').join(', ')
  if (text === '') return fallback
  return PLAIN_LOWERCASE_START.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text
}

/**
 * What runs between two rounds: the rest when there is one. A round split into
 * sides ends on the right and the next begins on the left, so with no rest a
 * "Switch sides" cue goes between them instead; a rest already gives that time.
 */
function between(label: string, seconds: number, splitsSides: boolean): TimerSegment[] {
  if (seconds > 0) return [{ label, seconds, kind: 'rest' }]
  return splitsSides ? [SWITCH_SEGMENT] : []
}

/** True when this dose, not an outer circuit, splits each block into sides. */
function splitsSides(ctx: LabelContext, perSide: boolean | undefined): boolean {
  return ctx.side === null && perSide === true
}

/**
 * One block of work, split into left / switch / right when the dose is per side
 * and no outer circuit has already chosen the side.
 */
function work(
  ctx: LabelContext,
  core: readonly string[],
  fallback: string,
  seconds: number,
  perSide: boolean | undefined,
): TimerSegment[] {
  const labelFor = (side: string | null): string =>
    sentence([...ctx.prefix, side ?? '', ...core, ...ctx.suffix], fallback)
  if (!splitsSides(ctx, perSide)) return [{ label: labelFor(ctx.side), seconds, kind: 'work' }]
  const [left, right] = SIDES
  return [
    { label: labelFor(left), seconds, kind: 'work' },
    SWITCH_SEGMENT,
    { label: labelFor(right), seconds, kind: 'work' },
  ]
}

/** `count` blocks, with `between` after every block but the last. */
function repeat(
  count: number,
  block: (index: number) => TimerSegment[],
  between: TimerSegment[],
): TimerSegment[] {
  const out: TimerSegment[] = []
  for (let index = 1; index <= count; index++) {
    out.push(...block(index))
    if (index < count) out.push(...between)
  }
  return out
}

function partSegments(dose: PartDose, ctx: LabelContext): TimerSegment[] {
  switch (dose.kind) {
    case 'hold':
      return repeat(
        dose.holds,
        (i) => work(ctx, [counter('hold', i, dose.holds)], 'Hold', dose.holdSec, dose.perSide),
        between('Rest', dose.restSec ?? 0, splitsSides(ctx, dose.perSide)),
      )
    case 'sets':
      return repeat(
        dose.sets,
        (i) => work(ctx, [counter('set', i, dose.sets)], 'Set', SET_WORK_SEC, dose.perSide),
        between('Rest', dose.restSec, splitsSides(ctx, dose.perSide)),
      )
    case 'intervals': {
      const effort = dose.workEffort ?? 'work'
      return repeat(
        dose.rounds,
        (i) =>
          work(ctx, [effort, counter('round', i, dose.rounds)], '', dose.workSec, dose.perSide),
        between(
          sentence([dose.restEffort ?? 'rest'], ''),
          dose.restSec,
          splitsSides(ctx, dose.perSide),
        ),
      )
    }
    case 'duration':
      return work(
        ctx,
        [dose.effort ?? ''],
        'Go',
        Math.round(dose.minutes * SECONDS_PER_MINUTE),
        dose.perSide,
      )
  }
}

function circuitSegments(dose: Extract<Dose, { kind: 'circuit' }>): TimerSegment[] {
  const pass = (side: string | null, round: string): TimerSegment[] =>
    dose.parts.flatMap((part) =>
      partSegments(part.dose, { prefix: [part.name], side, suffix: [round] }),
    )
  return repeat(
    dose.rounds,
    (i) => {
      const round = counter('round', i, dose.rounds)
      if (dose.perSide !== true) return pass(null, round)
      const [left, right] = SIDES
      return [...pass(left, round), SWITCH_SEGMENT, ...pass(right, round)]
    },
    between('Rest', dose.restSec ?? 0, dose.perSide === true || roundEndsAndStartsSplit(dose)),
  )
}

/**
 * True when a round ends on a per-side part (so on the right) and the next round
 * begins on a per-side part (so on the left): the side changes at the boundary.
 */
function roundEndsAndStartsSplit(dose: Extract<Dose, { kind: 'circuit' }>): boolean {
  const first = dose.parts[0]
  const last = dose.parts[dose.parts.length - 1]
  return first?.dose.perSide === true && last?.dose.perSide === true
}

/**
 * The timed segments for one dose, or null when the dose holds no time. Only a
 * top-level `sets` dose with no rest is untimed; inside a circuit the round
 * itself is the timed structure, so a set part always gets `SET_WORK_SEC`.
 */
export function buildTimerSegments(dose: Dose): readonly TimerSegment[] | null {
  if (dose.kind === 'circuit') return circuitSegments(dose)
  if (dose.kind === 'sets' && dose.restSec === 0) return null
  return partSegments(dose, TOP_LEVEL)
}

export function totalSeconds(segments: readonly TimerSegment[]): number {
  return segments.reduce((sum, segment) => sum + segment.seconds, 0)
}

/** `95` → "1:35"; partial seconds round up, negatives read as "0:00". */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds))
  const minutes = Math.floor(whole / SECONDS_PER_MINUTE)
  const rest = String(whole % SECONDS_PER_MINUTE).padStart(CLOCK_PAD_WIDTH, '0')
  return `${minutes}:${rest}`
}

/** What the live region says when a segment starts: "Switch sides", "Rest 90 s". */
export function describeSegment(segment: TimerSegment): string {
  return segment.kind === 'rest' ? `${segment.label} ${formatSpan(segment.seconds)}` : segment.label
}
