// One step of a running session: an action, or only time passing. It gives the next state and
// what the phone should do about the change. No clock is read here.

import {
  crossedBoundaries,
  describeSegment,
  readTimer,
  type TimerReading,
} from '@/pure/session-timer'
import type { Plan } from '@/pure/types'
import {
  carriedOver,
  currentTimer,
  freshRun,
  openItem,
  reduceRun,
  setsDoneOf,
  type RunAction,
  type RunState,
} from './run-state'
import { setCountText } from './steps'

export interface RunMoment {
  readonly state: RunState
  /** Of the open exercise's timer; null when none is started. */
  readonly reading: TimerReading | null
  /** When this was, by the phone's clock. */
  readonly atMs: number
}

/** A softer buzz as one step follows another, and a clear one when the timer is over. */
export type Buzz = 'change' | 'end'

export interface RunStep extends RunMoment {
  readonly buzz: Buzz | null
  /** For the screen reader. */
  readonly say: string | null
}

function readingOf(plan: Plan, state: RunState, nowMs: number): TimerReading | null {
  const timer = currentTimer(plan, state)
  return timer === null ? null : readTimer(timer.clock, timer.segments, nowMs)
}

/** Ends a timer that has run out. */
function settled(plan: Plan, state: RunState, nowMs: number): RunMoment {
  const reading = readingOf(plan, state, nowMs)
  if (reading?.status !== 'done') return { state, reading, atMs: nowMs }
  return { state: reduceRun(plan, state, { type: 'timerEnded' }), reading: null, atMs: nowMs }
}

/** However many changes were passed, one buzz: the phone may have been away for all of them. */
function buzzFor(plan: Plan, before: RunMoment, state: RunState, nowMs: number): Buzz | null {
  const then = currentTimer(plan, before.state)
  const now = currentTimer(plan, state)
  const isSame = then?.itemId === now?.itemId && then?.clock.startedAtMs === now?.clock.startedAtMs
  if (now === null || !isSame) return null
  const reading = readTimer(now.clock, now.segments, nowMs)
  const last = crossedBoundaries(before.reading, reading, now.segments).at(-1)
  if (last === undefined) return null
  return last === null ? 'end' : 'change'
}

/** What is under way in the open exercise, with a key that tells two rests apart. */
function underWay(plan: Plan, { state, reading }: RunMoment): { key: string; text: string } {
  const segment = currentTimer(plan, state)?.segments[reading?.segmentIndex ?? 0]
  if (segment !== undefined) {
    return { key: `step ${reading?.segmentIndex}`, text: describeSegment(segment) }
  }
  const item = openItem(plan, state)
  if (item?.dose.kind !== 'sets') return { key: '', text: '' }
  const text = setCountText(item.dose, setsDoneOf(state, item.id), false) ?? ''
  return { key: text, text }
}

function sayFor(plan: Plan, before: RunMoment, after: RunMoment): string | null {
  const opened = openItem(plan, after.state)
  if (after.state.doneIds.length > before.state.doneIds.length) {
    const done = openItem(plan, before.state)?.name ?? ''
    return `${done} done. ${opened === null ? 'All exercises done.' : `Next: ${opened.name}.`}`
  }
  if (after.state.openId !== before.state.openId) return opened?.name ?? null
  const now = underWay(plan, after)
  return now.key === underWay(plan, before).key ? null : now.text
}

export function stepRun(
  plan: Plan,
  last: RunMoment,
  action: RunAction | null,
  nowMs: number,
): RunStep {
  const before = { ...last, state: carriedOver(last.state, last.atMs, nowMs) }
  const state = action === null ? before.state : reduceRun(plan, before.state, action)
  const after = settled(plan, state, nowMs)
  return {
    ...after,
    buzz: buzzFor(plan, before, state, nowMs),
    say: sayFor(plan, before, after) || null,
  }
}

/** The saved run as it is now, or a fresh one. */
export function restored(plan: Plan, saved: RunState | null, nowMs: number): RunMoment {
  return settled(plan, saved ?? freshRun(plan), nowMs)
}
