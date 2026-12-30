// A running session as plain data: which route, what is done, what is open, and a clock per
// exercise. Instants only, so it can be saved and is right after a restart.

import {
  carryOver,
  pauseTimer,
  readTimer,
  resumeTimer,
  skipSegment,
  startTimer,
  type TimerClock,
  type TimerSegment,
} from '@/pure/session-timer'
import type { Plan, PlanItem, PlanRoute } from '@/pure/types'
import { restSegments, timerSegments } from './steps'

export interface ItemProgress {
  /** For an exercise counted in sets; 0 for a timed one. */
  readonly setsDone: number
  /** The timer of a timed exercise, or the rest between two sets. */
  readonly clock: TimerClock | null
}

export interface RunState {
  /** Null until one is picked. */
  readonly routeId: string | null
  /** In the order they were done. */
  readonly doneIds: readonly string[]
  /** The exercise shown as a card; null when all are done. */
  readonly openId: string | null
  readonly progress: Readonly<Record<string, ItemProgress>>
}

/** What a button was on when it was tapped. A tap that comes after that has changed is ignored. */
interface TappedOn {
  readonly itemId: string
  readonly setsDone: number
}

export type RunAction =
  | { readonly type: 'pickRoute'; readonly routeId: string }
  | { readonly type: 'open'; readonly itemId: string; readonly nowMs: number }
  | {
      readonly type: 'start' | 'pause' | 'resume'
      readonly nowMs: number
    }
  | (TappedOn & { readonly type: 'setDone'; readonly nowMs: number })
  | (TappedOn & {
      readonly type: 'skip'
      /** The step of the timer that is skipped. */
      readonly segmentIndex: number
      readonly nowMs: number
    })
  | { readonly type: 'startOver'; readonly itemId: string; readonly nowMs: number }
  | { readonly type: 'markDone'; readonly itemId: string }
  | { readonly type: 'changeRoute' | 'timerEnded' | 'markNotDone' }

const NO_PROGRESS: ItemProgress = { setsDone: 0, clock: null }

function onRoute(route: PlanRoute): RunState {
  return { routeId: route.id, doneIds: [], openId: route.items[0]?.id ?? null, progress: {} }
}

export function freshRun({ routes }: Plan): RunState {
  const [only] = routes
  if (only !== undefined && routes.length === 1) return onRoute(only)
  return { routeId: null, doneIds: [], openId: null, progress: {} }
}

export function chosenRoute(plan: Plan, state: RunState): PlanRoute | null {
  return plan.routes.find(({ id }) => id === state.routeId) ?? null
}

function itemsOf(plan: Plan, state: RunState): readonly PlanItem[] {
  return chosenRoute(plan, state)?.items ?? []
}

export function openItem(plan: Plan, state: RunState): PlanItem | null {
  return itemsOf(plan, state).find(({ id }) => id === state.openId) ?? null
}

/** The ids of the finished exercises in the plan's order. */
export function doneInOrder(plan: Plan, state: RunState): readonly string[] {
  return itemsOf(plan, state).flatMap(({ id }) => (state.doneIds.includes(id) ? [id] : []))
}

function progressOf(state: RunState, itemId: string): ItemProgress {
  return state.progress[itemId] ?? NO_PROGRESS
}

export function setsDoneOf(state: RunState, itemId: string): number {
  return progressOf(state, itemId).setsDone
}

/** Nothing done or started, so another route can still be picked. */
export function isUntouched({ doneIds, progress }: RunState): boolean {
  return doneIds.length === 0 && Object.keys(progress).length === 0
}

export interface RunTimer {
  readonly itemId: string
  readonly clock: TimerClock
  readonly segments: readonly TimerSegment[]
}

/** The started timer of the open exercise. */
export function currentTimer(plan: Plan, state: RunState): RunTimer | null {
  const item = openItem(plan, state)
  if (item === null) return null
  const { clock } = progressOf(state, item.id)
  const segments = item.dose.kind === 'sets' ? restSegments(item.dose) : timerSegments(item.dose)
  return clock === null || segments === null ? null : { itemId: item.id, clock, segments }
}

function withProgress(state: RunState, itemId: string, change: Partial<ItemProgress>): RunState {
  const progress = { ...progressOf(state, itemId), ...change }
  return { ...state, progress: { ...state.progress, [itemId]: progress } }
}

/** The run for a clock that was set back since `lastMs`; the same object when nothing changes. */
export function carriedOver(state: RunState, lastMs: number, nowMs: number): RunState {
  return Object.entries(state.progress).reduce((carried, [itemId, { clock }]) => {
    const moved = clock === null ? null : carryOver(clock, lastMs, nowMs)
    return moved === clock ? carried : withProgress(carried, itemId, { clock: moved })
  }, state)
}

function withoutProgress(state: RunState, itemId: string): RunState {
  const { [itemId]: _gone, ...progress } = state.progress
  return { ...state, progress }
}

/** Done, and on to the next one that isn't: later ones first, then those passed over. */
function finished(plan: Plan, state: RunState, itemId: string): RunState {
  const items = itemsOf(plan, state)
  const doneIds = [...state.doneIds, itemId]
  const place = items.findIndex(({ id }) => id === itemId)
  const next = [...items.slice(place), ...items.slice(0, place)].find(
    ({ id }) => !doneIds.includes(id),
  )
  return { ...withoutProgress(state, itemId), doneIds, openId: next?.id ?? null }
}

/** A timed exercise waits where it was; a rest between sets is over. */
function put(plan: Plan, state: RunState, nowMs: number): RunState {
  const timer = currentTimer(plan, state)
  if (timer === null) return state
  const { itemId, clock, segments } = timer
  const isRest = openItem(plan, state)?.dose.kind === 'sets'
  return withProgress(state, itemId, { clock: isRest ? null : pauseTimer(clock, segments, nowMs) })
}

function countSet(plan: Plan, state: RunState, item: PlanItem, nowMs: number): RunState {
  if (item.dose.kind !== 'sets') return state
  const setsDone = setsDoneOf(state, item.id) + 1
  if (setsDone >= item.dose.sets) return finished(plan, state, item.id)
  const clock = restSegments(item.dose) === null ? null : startTimer(nowMs)
  return withProgress(state, item.id, { setsDone, clock })
}

function reduceClock(
  state: RunState,
  { itemId, clock, segments }: RunTimer,
  type: 'pause' | 'resume' | 'skip',
  nowMs: number,
): RunState {
  switch (type) {
    case 'pause':
      return withProgress(state, itemId, { clock: pauseTimer(clock, segments, nowMs) })
    case 'resume':
      return withProgress(state, itemId, { clock: resumeTimer(clock, nowMs) })
    case 'skip':
      return withProgress(state, itemId, { clock: skipSegment(clock, segments, nowMs) })
  }
}

function isStillOn(state: RunState, { itemId, setsDone }: TappedOn): boolean {
  return state.openId === itemId && setsDoneOf(state, itemId) === setsDone
}

/** The run after an action; the same object when nothing changed. */
export function reduceRun(plan: Plan, state: RunState, action: RunAction): RunState {
  const item = openItem(plan, state)
  const isDone = item !== null && state.doneIds.includes(item.id)

  switch (action.type) {
    case 'pickRoute': {
      const route = plan.routes.find(({ id }) => id === action.routeId)
      return route === undefined ? state : onRoute(route)
    }
    case 'changeRoute':
      return freshRun(plan)
    case 'open': {
      const known = itemsOf(plan, state).some(({ id }) => id === action.itemId)
      if (!known || action.itemId === state.openId) return state
      return { ...put(plan, state, action.nowMs), openId: action.itemId }
    }
    case 'start': {
      if (item === null || isDone || item.dose.kind === 'sets') return state
      if (currentTimer(plan, state) !== null) return state
      return withProgress(state, item.id, { clock: startTimer(action.nowMs) })
    }
    case 'startOver': {
      if (item === null || item.id !== action.itemId || item.dose.kind === 'sets') return state
      if (currentTimer(plan, state) === null) return state
      return withProgress(state, item.id, { clock: startTimer(action.nowMs) })
    }
    case 'skip': {
      const timer = currentTimer(plan, state)
      if (timer === null || !isStillOn(state, action)) return state
      const { segmentIndex } = readTimer(timer.clock, timer.segments, action.nowMs)
      if (segmentIndex !== action.segmentIndex) return state
      return reduceClock(state, timer, action.type, action.nowMs)
    }
    case 'pause':
    case 'resume': {
      const timer = currentTimer(plan, state)
      return timer === null ? state : reduceClock(state, timer, action.type, action.nowMs)
    }
    case 'setDone':
      return item === null || isDone || !isStillOn(state, action)
        ? state
        : countSet(plan, state, item, action.nowMs)
    case 'timerEnded': {
      if (item === null || currentTimer(plan, state) === null) return state
      return item.dose.kind === 'sets'
        ? withProgress(state, item.id, { clock: null })
        : finished(plan, state, item.id)
    }
    case 'markDone':
      return item === null || isDone || item.id !== action.itemId
        ? state
        : finished(plan, state, item.id)
    case 'markNotDone':
      if (item === null || !isDone) return state
      return { ...state, doneIds: state.doneIds.filter((id) => id !== item.id) }
  }
}
