import type { PlanItem } from '@/pure/types'
import {
  currentTimer,
  doneInOrder,
  freshRun,
  isUntouched,
  openItem,
  reduceRun,
  setsDoneOf,
  type RunAction,
  type RunState,
} from './run-state'
import {
  armCircles,
  calfRaise,
  deadBug,
  kitchenCircuit,
  planOf,
  twoRoutes,
  wallSit,
} from './testing'

const NOW = 1_800_000_000_000
const SECOND = 1000
const plan = planOf(calfRaise, wallSit, armCircles)

function run(actions: readonly RunAction[], from = freshRun(plan), on = plan): RunState {
  return actions.reduce((state, action) => reduceRun(on, state, action), from)
}

function open(item: PlanItem, nowMs = NOW): RunAction {
  return { type: 'open', itemId: item.id, nowMs }
}

const setDone = (item: PlanItem, setsDone = 0): RunAction => ({
  type: 'setDone',
  itemId: item.id,
  setsDone,
  nowMs: NOW,
})
const markDone = (item: PlanItem): RunAction => ({ type: 'markDone', itemId: item.id })
const skip = (item: PlanItem, segmentIndex = 0, setsDone = 0, nowMs = NOW): RunAction => ({
  type: 'skip',
  itemId: item.id,
  setsDone,
  segmentIndex,
  nowMs,
})

describe('freshRun', () => {
  it('opens the first exercise of the only route', () => {
    expect(freshRun(plan)).toEqual({
      routeId: 'only',
      doneIds: [],
      openId: 'calf-raise',
      progress: {},
    })
  })

  it('waits for a choice when there are several routes', () => {
    expect(freshRun(twoRoutes)).toEqual({ routeId: null, doneIds: [], openId: null, progress: {} })
  })

  it('has nothing to open in a plan without exercises', () => {
    expect(freshRun({ routes: [] })).toMatchObject({ routeId: null, openId: null })
    expect(freshRun(planOf())).toMatchObject({ routeId: 'only', openId: null })
  })
})

describe('routes', () => {
  const picked = run([{ type: 'pickRoute', routeId: 'quick' }], freshRun(twoRoutes), twoRoutes)

  it('opens the first exercise of the chosen route', () => {
    expect(picked).toMatchObject({ routeId: 'quick', openId: 'dead-bug' })
  })

  it('goes back to the choice', () => {
    expect(reduceRun(twoRoutes, picked, { type: 'changeRoute' })).toEqual(freshRun(twoRoutes))
  })

  it('ignores a route the plan does not have', () => {
    const fresh = freshRun(twoRoutes)
    expect(reduceRun(twoRoutes, fresh, { type: 'pickRoute', routeId: 'gone' })).toBe(fresh)
  })

  it('is untouched until something is done or started', () => {
    expect(isUntouched(picked)).toBe(true)
    const started = reduceRun(twoRoutes, picked, setDone(deadBug))
    expect(isUntouched(started)).toBe(false)
    expect(isUntouched({ ...picked, doneIds: ['dead-bug'] })).toBe(false)
  })
})

describe('sets', () => {
  it('counts a set and starts the rest of the plan', () => {
    const state = run([setDone(calfRaise)])

    expect(setsDoneOf(state, calfRaise.id)).toBe(1)
    expect(currentTimer(plan, state)).toEqual({
      itemId: 'calf-raise',
      clock: { startedAtMs: NOW, pausedAtMs: null, pausedTotalMs: 0, skippedMs: 0 },
      segments: [{ label: 'Rest', seconds: 60, kind: 'rest' }],
    })
  })

  it('keeps the count when the rest ends', () => {
    const state = run([setDone(calfRaise), { type: 'timerEnded' }])

    expect(currentTimer(plan, state)).toBeNull()
    expect(setsDoneOf(state, calfRaise.id)).toBe(1)
    expect(state.openId).toBe('calf-raise')
  })

  it('starts no rest when the plan has none', () => {
    const bugs = planOf(deadBug, wallSit)
    const state = run([setDone(deadBug)], freshRun(bugs), bugs)

    expect(setsDoneOf(state, deadBug.id)).toBe(1)
    expect(currentTimer(bugs, state)).toBeNull()
  })

  it('finishes the exercise with the last set, without a rest, and opens the next', () => {
    const state = run([setDone(calfRaise, 0), setDone(calfRaise, 1), setDone(calfRaise, 2)])

    expect(state).toMatchObject({ doneIds: ['calf-raise'], openId: 'wall-sit' })
    expect(currentTimer(plan, state)).toBeNull()
  })

  it('counts no sets of a timed exercise', () => {
    const state = run([open(wallSit)])
    expect(reduceRun(plan, state, setDone(wallSit))).toBe(state)
  })
})

describe('timers', () => {
  const started = run([open(wallSit), { type: 'start', nowMs: NOW }])

  it('runs the whole exercise with a lead-in', () => {
    expect(currentTimer(plan, started)).toMatchObject({
      itemId: 'wall-sit',
      clock: { startedAtMs: NOW },
      segments: [{ label: 'Get ready' }, { kind: 'work' }, { kind: 'rest' }, { kind: 'work' }],
    })
  })

  it('does not start one that runs, or an exercise counted in sets', () => {
    expect(reduceRun(plan, started, { type: 'start', nowMs: NOW + SECOND })).toBe(started)
    const sets = freshRun(plan)
    expect(reduceRun(plan, sets, { type: 'start', nowMs: NOW })).toBe(sets)
  })

  it('pauses, goes on and skips', () => {
    const paused = run([{ type: 'pause', nowMs: NOW + SECOND }], started)
    expect(currentTimer(plan, paused)?.clock.pausedAtMs).toBe(NOW + SECOND)

    const resumed = run([{ type: 'resume', nowMs: NOW + 3 * SECOND }], paused)
    expect(currentTimer(plan, resumed)?.clock).toMatchObject({
      pausedAtMs: null,
      pausedTotalMs: 2 * SECOND,
    })

    const skipped = run([skip(wallSit, 0, 0, NOW + SECOND)], started)
    expect(currentTimer(plan, skipped)?.clock.skippedMs).toBe(4 * SECOND)
  })

  it('changes nothing when no timer is there', () => {
    const state = freshRun(plan)
    for (const type of ['pause', 'resume'] as const) {
      expect(reduceRun(plan, state, { type, nowMs: NOW })).toBe(state)
    }
    expect(reduceRun(plan, state, skip(calfRaise))).toBe(state)
    expect(reduceRun(plan, state, { type: 'timerEnded' })).toBe(state)
  })

  it('marks the exercise done at the end and opens the next, not started', () => {
    const state = run([{ type: 'timerEnded' }], started)

    expect(state).toMatchObject({ doneIds: ['wall-sit'], openId: 'arm-circles' })
    expect(currentTimer(plan, state)).toBeNull()
  })
})

describe('opening out of order', () => {
  it('pauses a timed exercise and finds it again where it was', () => {
    const state = run([
      open(wallSit),
      { type: 'start', nowMs: NOW },
      open(armCircles, NOW + 8 * SECOND),
    ])
    expect(state.openId).toBe('arm-circles')
    expect(currentTimer(plan, state)).toBeNull()

    const back = run([open(wallSit, NOW + 60 * SECOND)], state)
    expect(currentTimer(plan, back)?.clock).toMatchObject({
      startedAtMs: NOW,
      pausedAtMs: NOW + 8 * SECOND,
    })
  })

  it('ends a rest between sets but keeps the sets', () => {
    const state = run([setDone(calfRaise), open(wallSit), open(calfRaise)])

    expect(setsDoneOf(state, calfRaise.id)).toBe(1)
    expect(currentTimer(plan, state)).toBeNull()
  })

  it('ignores the open one and one that is not on the route', () => {
    const state = run([setDone(calfRaise)])
    expect(reduceRun(plan, state, open(calfRaise))).toBe(state)
    expect(reduceRun(plan, state, open(kitchenCircuit))).toBe(state)
  })
})

describe('done', () => {
  it('moves to the next one that is not done, and round to the ones passed over', () => {
    const last = run([open(armCircles), markDone(armCircles)])
    expect(last).toMatchObject({ doneIds: ['arm-circles'], openId: 'calf-raise' })

    const first = run([markDone(calfRaise)], last)
    expect(first).toMatchObject({ openId: 'wall-sit' })

    const all = run([markDone(wallSit)], first)
    expect(all.openId).toBeNull()
    expect(openItem(plan, all)).toBeNull()
  })

  it('lists the done ones in the order of the plan', () => {
    const state = run([open(armCircles), markDone(armCircles), markDone(calfRaise)])
    expect(state.doneIds).toEqual(['arm-circles', 'calf-raise'])
    expect(doneInOrder(plan, state)).toEqual(['calf-raise', 'arm-circles'])
  })

  it('can be taken back, from the start', () => {
    const state = run([
      setDone(calfRaise),
      markDone(calfRaise),
      open(calfRaise),
      { type: 'markNotDone' },
    ])
    expect(state).toMatchObject({ doneIds: [], openId: 'calf-raise' })
    expect(setsDoneOf(state, calfRaise.id)).toBe(0)
  })

  it('changes nothing when no exercise is open, or it is that way already', () => {
    const fresh = freshRun(plan)
    expect(reduceRun(plan, fresh, { type: 'markNotDone' })).toBe(fresh)
    const none = { ...fresh, openId: null }
    expect(reduceRun(plan, none, markDone(calfRaise))).toBe(none)
    expect(reduceRun(plan, none, { type: 'markNotDone' })).toBe(none)
    const reopened = run([markDone(calfRaise), open(calfRaise)])
    expect(reduceRun(plan, reopened, markDone(calfRaise))).toBe(reopened)
    expect(reduceRun(plan, reopened, setDone(calfRaise))).toBe(reopened)
  })

  it('does not start a timer again on a done exercise', () => {
    const reopened = run([open(wallSit), markDone(wallSit), open(wallSit)])
    expect(reduceRun(plan, reopened, { type: 'start', nowMs: NOW })).toBe(reopened)
  })
})

describe('a tap that arrives late', () => {
  it('counts a set once, and leaves the rest running', () => {
    const once = run([setDone(calfRaise, 0)])
    expect(reduceRun(plan, once, setDone(calfRaise, 0))).toBe(once)
    expect(setsDoneOf(once, calfRaise.id)).toBe(1)
    expect(currentTimer(plan, once)).not.toBeNull()
  })

  it('does nothing to the exercise that opened meanwhile', () => {
    const next = run([markDone(calfRaise)])
    expect(next.openId).toBe('wall-sit')
    expect(reduceRun(plan, next, markDone(calfRaise))).toBe(next)
    const bugs = planOf(calfRaise, deadBug)
    const onBugs = run([markDone(calfRaise)], freshRun(bugs), bugs)
    expect(reduceRun(bugs, onBugs, setDone(calfRaise, 0))).toBe(onBugs)
  })

  it('skips only the step it was made on', () => {
    const onHold = run([open(wallSit), { type: 'start', nowMs: NOW }, skip(wallSit, 0)])
    expect(reduceRun(plan, onHold, skip(wallSit, 0))).toBe(onHold)
    expect(reduceRun(plan, onHold, skip(armCircles, 1))).toBe(onHold)
    expect(reduceRun(plan, onHold, skip(wallSit, 1))).not.toBe(onHold)

    const secondRest = run([setDone(calfRaise, 0), { type: 'timerEnded' }, setDone(calfRaise, 1)])
    expect(reduceRun(plan, secondRest, skip(calfRaise, 0, 1))).toBe(secondRest)
    expect(reduceRun(plan, secondRest, skip(calfRaise, 0, 2))).not.toBe(secondRest)
  })
})

describe('starting a timed exercise over', () => {
  const later = NOW + 20 * SECOND
  const over = (item: PlanItem): RunAction => ({ type: 'startOver', itemId: item.id, nowMs: later })

  it('runs it from the lead-in again, also when it was paused', () => {
    const paused = run([
      open(wallSit),
      { type: 'start', nowMs: NOW },
      skip(wallSit, 0),
      { type: 'pause', nowMs: NOW + SECOND },
    ])
    expect(currentTimer(plan, run([over(wallSit)], paused))?.clock).toEqual({
      startedAtMs: later,
      pausedAtMs: null,
      pausedTotalMs: 0,
      skippedMs: 0,
    })
  })

  it('changes nothing for one not started, another one, or a rest between sets', () => {
    const waiting = run([open(wallSit)])
    expect(reduceRun(plan, waiting, over(wallSit))).toBe(waiting)
    const started = run([open(wallSit), { type: 'start', nowMs: NOW }])
    expect(reduceRun(plan, started, over(armCircles))).toBe(started)
    const resting = run([setDone(calfRaise)])
    expect(reduceRun(plan, resting, over(calfRaise))).toBe(resting)
  })
})
