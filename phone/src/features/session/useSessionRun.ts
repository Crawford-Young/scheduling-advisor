import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import type { Plan } from '@/pure/types'
import type { KeyValueStore } from '@/storage/key-value'
import { buzz, say } from './feedback'
import type { RunAction } from './run-state'
import { restored, stepRun, type RunMoment } from './run-step'
import { createRunSaver, readRun } from './run-store'

/** Often enough that a second never shows late. */
const TICK_MS = 200
/**
 * A tap that comes sooner after another is the second half of a double tap: by then another button
 * can be in the same place, as "Skip" is after "Set done".
 */
const DOUBLE_TAP_MS = 400
const ONCE_PER_TAP: ReadonlySet<RunAction['type']> = new Set([
  'pickRoute',
  'changeRoute',
  'open',
  'start',
  'startOver',
  'setDone',
  'markDone',
  'markNotDone',
  'skip',
])
const KEEP_AWAKE_TAG = 'session-timer'

type WithoutNow<Action> = Action extends unknown ? Omit<Action, 'nowMs'> : never
/** An action; the moment it happens is added here. */
export type RunIntent = WithoutNow<RunAction>

export interface SessionRun {
  /** Null until the saved run is read. */
  readonly moment: RunMoment | null
  /** Gives the moment after it. The same function while the plan stays the same. */
  readonly act: (intent: RunIntent) => RunMoment | null
}

/** The screen stays on while `isOn`. A phone that refuses only turns it off as usual. */
function useKeepScreenOn(isOn: boolean): void {
  useEffect(() => {
    if (!isOn) return undefined
    activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined)
    return () => {
      deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined)
    }
  }, [isOn])
}

/** One running session. The caller starts a new one for another `runKey` or another plan. */
export function useSessionRun(plan: Plan, store: KeyValueStore, runKey: string): SessionRun {
  const [moment, setMoment] = useState<RunMoment | null>(null)
  // What the next step starts from: a tick and a tap can come before the screen is drawn again.
  const latest = useRef<RunMoment | null>(null)
  const lastTapMs = useRef(-Infinity)
  const [save] = useState(() => createRunSaver(store, runKey, plan))

  const step = useCallback(
    (intent: RunIntent | null): RunMoment | null => {
      const before = latest.current
      if (before === null) return null
      const nowMs = Date.now()
      const action = intent === null ? null : ({ ...intent, nowMs } as RunAction)
      if (action !== null && ONCE_PER_TAP.has(action.type)) {
        const sinceMs = nowMs - lastTapMs.current
        if (sinceMs >= 0 && sinceMs < DOUBLE_TAP_MS) return before
        lastTapMs.current = nowMs
      }
      const { state, reading, atMs, ...feedback } = stepRun(plan, before, action, nowMs)
      const after: RunMoment = { state, reading, atMs }
      if (feedback.buzz !== null) buzz(feedback.buzz)
      if (feedback.say !== null) say(feedback.say)
      if (state !== before.state) void save(state, nowMs)
      latest.current = after
      setMoment(after)
      return after
    },
    [plan, save],
  )

  useEffect(() => {
    let isGone = false
    void readRun(store, runKey, plan, Date.now()).then((saved) => {
      // The same plan loaded again starts this effect again; the session is already under way.
      if (isGone || latest.current !== null) return
      latest.current = restored(plan, saved, Date.now())
      setMoment(latest.current)
    })
    return () => {
      isGone = true
    }
  }, [store, runKey, plan])

  const isRunning = moment?.reading?.status === 'running'
  useKeepScreenOn(isRunning)

  useEffect(() => {
    if (!isRunning) return undefined
    const ticker = setInterval(() => step(null), TICK_MS)
    // The ticker stands still while the app is away.
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'active') step(null)
    })
    return () => {
      clearInterval(ticker)
      app.remove()
    }
  }, [isRunning, step])

  return { moment, act: step }
}
