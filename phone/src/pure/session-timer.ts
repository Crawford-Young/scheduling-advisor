// Session timers. The segments are the web's (src/lib/session-timer.ts): one item's dose as an
// ordered list of work, rest and "Switch sides" cues. The clock below them holds only instants,
// so it can be saved and is right after the app slept. Nothing here ticks.

import { formatSpan } from './format-dose'
import type { Dose } from './types'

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

const MS_PER_SECOND = 1000

/** A started timer, as plain data. A timer not yet started is `null`. */
export interface TimerClock {
  readonly startedAtMs: number
  readonly pausedAtMs: number | null
  readonly pausedTotalMs: number
  /** Time jumped over by skipping segments. */
  readonly skippedMs: number
}

export type TimerStatus = 'idle' | 'running' | 'paused' | 'done'

export interface TimerReading {
  readonly status: TimerStatus
  /** The current segment; the last one once done. */
  readonly segmentIndex: number
  /** Left in the current segment, partial seconds rounded up. */
  readonly remainingSeconds: number
  /** Across every segment, 0 to 1. */
  readonly progress: number
  /** How many segments are over. */
  readonly passed: number
}

export function startTimer(nowMs: number): TimerClock {
  return { startedAtMs: nowMs, pausedAtMs: null, pausedTotalMs: 0, skippedMs: 0 }
}

/** Running time so far; below zero if the phone's clock moved back past the start. */
function rawElapsedMs(clock: TimerClock, nowMs: number): number {
  return (clock.pausedAtMs ?? nowMs) - clock.startedAtMs - clock.pausedTotalMs + clock.skippedMs
}

/**
 * Where a timer is at `nowMs`. Put `GET_READY_SEGMENT` first in `segments` for a lead-in.
 */
export function readTimer(
  clock: TimerClock | null,
  segments: readonly TimerSegment[],
  nowMs: number,
): TimerReading {
  const elapsedMs = clock === null ? 0 : Math.max(0, rawElapsedMs(clock, nowMs))
  let endMs = 0
  let passed = 0
  for (const segment of segments) {
    endMs += segment.seconds * MS_PER_SECOND
    if (clock === null || elapsedMs < endMs) {
      const totalMs = totalSeconds(segments) * MS_PER_SECOND
      const status = clock === null ? 'idle' : clock.pausedAtMs === null ? 'running' : 'paused'
      return {
        status,
        segmentIndex: passed,
        remainingSeconds:
          clock === null ? segment.seconds : Math.ceil((endMs - elapsedMs) / MS_PER_SECOND),
        progress: elapsedMs / totalMs,
        passed,
      }
    }
    passed++
  }
  return {
    status: 'done',
    segmentIndex: Math.max(0, passed - 1),
    remainingSeconds: 0,
    progress: 1,
    passed,
  }
}

/** Unchanged when already paused or finished. */
export function pauseTimer(
  clock: TimerClock,
  segments: readonly TimerSegment[],
  nowMs: number,
): TimerClock {
  if (readTimer(clock, segments, nowMs).status !== 'running') return clock
  return { ...clock, pausedAtMs: nowMs }
}

/** Unchanged when not paused. The elapsed time is kept even if the clock moved back. */
export function resumeTimer(clock: TimerClock, nowMs: number): TimerClock {
  if (clock.pausedAtMs === null) return clock
  const pausedTotalMs = clock.pausedTotalMs + nowMs - clock.pausedAtMs
  return { ...clock, pausedAtMs: null, pausedTotalMs }
}

/**
 * The timer for a clock that was set back since `lastMs`, when it was read last: it goes on from
 * where it was then. Unchanged while time only goes forward.
 */
export function carryOver(clock: TimerClock, lastMs: number, nowMs: number): TimerClock {
  if (clock.pausedAtMs !== null || nowMs >= lastMs) return clock
  return { ...clock, startedAtMs: clock.startedAtMs + nowMs - lastMs }
}

/** Jumps to the start of the next segment; from the last one, finishes. */
export function skipSegment(
  clock: TimerClock,
  segments: readonly TimerSegment[],
  nowMs: number,
): TimerClock {
  const { status, segmentIndex } = readTimer(clock, segments, nowMs)
  if (status === 'done') return clock
  const endMs = totalSeconds(segments.slice(0, segmentIndex + 1)) * MS_PER_SECOND
  return { ...clock, skippedMs: clock.skippedMs + endMs - rawElapsedMs(clock, nowMs) }
}

/**
 * The boundaries passed between two reads of one timer, for haptics: for each, the segment it
 * opens, or null for the finish. Empty on the first read.
 */
export function crossedBoundaries(
  previous: TimerReading | null,
  current: TimerReading,
  segments: readonly TimerSegment[],
): readonly (TimerSegment | null)[] {
  if (previous === null) return []
  const crossed: (TimerSegment | null)[] = []
  for (let index = previous.passed + 1; index <= current.passed; index++) {
    crossed.push(segments[index] ?? null)
  }
  return crossed
}
