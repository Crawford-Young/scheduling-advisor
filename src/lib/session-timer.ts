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

/** Joins the non-empty pieces with commas and capitalizes the first letter. */
function sentence(pieces: readonly string[], fallback: string): string {
  const text = pieces.filter((piece) => piece !== '').join(', ')
  if (text === '') return fallback
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function rest(label: string, seconds: number): TimerSegment[] {
  return seconds > 0 ? [{ label, seconds, kind: 'rest' }] : []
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
  if (ctx.side !== null || perSide !== true) {
    return [{ label: labelFor(ctx.side), seconds, kind: 'work' }]
  }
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
        rest('Rest', dose.restSec ?? 0),
      )
    case 'sets':
      return repeat(
        dose.sets,
        (i) => work(ctx, [counter('set', i, dose.sets)], 'Set', SET_WORK_SEC, dose.perSide),
        rest('Rest', dose.restSec),
      )
    case 'intervals': {
      const effort = dose.workEffort ?? 'work'
      return repeat(
        dose.rounds,
        (i) =>
          work(ctx, [effort, counter('round', i, dose.rounds)], '', dose.workSec, dose.perSide),
        rest(sentence([dose.restEffort ?? 'rest'], ''), dose.restSec),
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
    rest('Rest', dose.restSec ?? 0),
  )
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
