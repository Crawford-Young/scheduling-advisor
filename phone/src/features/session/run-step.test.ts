import { reduceRun, freshRun, type RunAction, type RunState } from './run-state'
import { restored, stepRun, type RunMoment } from './run-step'
import { armCircles, calfRaise, deadBug, planOf, twoRoutes, wallSit } from './testing'

const NOW = 1_800_000_000_000
const SECOND = 1000
// Get ready 5 s, hold 30 s, rest 20 s, hold 30 s.
const holds = planOf(wallSit, armCircles)
const sets = planOf(calfRaise, wallSit)

function at(seconds: number): number {
  return NOW + seconds * SECOND
}

function started(): RunMoment {
  return stepRun(
    holds,
    { state: freshRun(holds), reading: null },
    { type: 'start', nowMs: NOW },
    NOW,
  )
}

function openRow(itemId: string, nowMs = NOW): RunAction {
  return { type: 'open', itemId, nowMs }
}

describe('stepRun', () => {
  it('announces the lead-in, without a buzz, when a timer starts', () => {
    expect(started()).toMatchObject({
      reading: { status: 'running', remainingSeconds: 5 },
      buzz: null,
      say: 'Get ready 5 s',
    })
  })

  it('is quiet between two changes', () => {
    const next = stepRun(holds, started(), null, at(2))
    expect(next).toMatchObject({ reading: { remainingSeconds: 3 }, buzz: null, say: null })
    expect(next.state).toEqual(started().state)
  })

  it('buzzes and speaks once at a change', () => {
    const changed = stepRun(holds, started(), null, at(5))
    expect(changed).toMatchObject({ buzz: 'change', say: 'Hold 1 of 2' })
    expect(stepRun(holds, changed, null, at(5.2))).toMatchObject({ buzz: null, say: null })
  })

  it('buzzes once and names only where the timer is after missing changes', () => {
    expect(stepRun(holds, started(), null, at(60))).toMatchObject({
      buzz: 'change',
      say: 'Hold 2 of 2',
    })
  })

  it('finishes the exercise at the end and names the next', () => {
    const end = stepRun(holds, started(), null, at(85))
    expect(end).toMatchObject({
      state: { doneIds: ['wall-sit'], openId: 'arm-circles' },
      reading: null,
      buzz: 'end',
      say: 'Wall sit done. Next: Arm circles.',
    })
  })

  it('is quiet when paused, and when it goes on', () => {
    const paused = stepRun(holds, started(), { type: 'pause', nowMs: at(2) }, at(2))
    expect(paused).toMatchObject({ reading: { status: 'paused' }, buzz: null, say: null })
    const resumed = stepRun(holds, paused, { type: 'resume', nowMs: at(9) }, at(9))
    expect(resumed).toMatchObject({ reading: { remainingSeconds: 3 }, buzz: null, say: null })
  })

  it('counts a set, rests and says which set comes next', () => {
    const fresh = { state: freshRun(sets), reading: null }
    const resting = stepRun(sets, fresh, { type: 'setDone', nowMs: NOW }, NOW)
    expect(resting).toMatchObject({
      reading: { remainingSeconds: 60 },
      buzz: null,
      say: 'Rest 60 s',
    })

    const over = stepRun(sets, resting, null, at(60))
    expect(over).toMatchObject({ reading: null, buzz: 'end', say: 'Set 2 of 3' })
  })

  it('says the next set when there is no rest', () => {
    const plan = planOf(deadBug)
    const fresh = { state: freshRun(plan), reading: null }
    expect(stepRun(plan, fresh, { type: 'setDone', nowMs: NOW }, NOW).say).toBe('Set 2 of 2')
  })

  it('says when everything is done', () => {
    const plan = planOf(armCircles)
    const fresh = { state: freshRun(plan), reading: null }
    expect(stepRun(plan, fresh, { type: 'markDone' }, NOW).say).toBe(
      'Arm circles done. All exercises done.',
    )
  })

  it('names an exercise that is opened, and does not buzz for a timer found again', () => {
    const other = stepRun(holds, started(), openRow('arm-circles', at(10)), at(10))
    expect(other).toMatchObject({ reading: null, buzz: null, say: 'Arm circles' })
    const back = stepRun(holds, other, openRow('wall-sit', at(99)), at(99))
    expect(back).toMatchObject({ reading: { status: 'paused' }, buzz: null, say: 'Wall sit' })
  })

  it('has nothing to say about going back to the choice of routes', () => {
    const picked: RunState = reduceRun(twoRoutes, freshRun(twoRoutes), {
      type: 'pickRoute',
      routeId: 'quick',
    })
    const back = stepRun(twoRoutes, { state: picked, reading: null }, { type: 'changeRoute' }, NOW)
    expect(back.say).toBeNull()
  })
})

describe('restored', () => {
  it('starts fresh without a saved run', () => {
    expect(restored(holds, null, NOW)).toEqual({ state: freshRun(holds), reading: null })
  })

  it('finds a timer where the clock on the wall says it is', () => {
    expect(restored(holds, started().state, at(45))).toMatchObject({
      reading: { status: 'running', segmentIndex: 2, remainingSeconds: 10 },
    })
  })

  it('has finished an exercise whose timer ran out meanwhile', () => {
    expect(restored(holds, started().state, at(500))).toMatchObject({
      state: { doneIds: ['wall-sit'], openId: 'arm-circles' },
      reading: null,
    })
  })
})
