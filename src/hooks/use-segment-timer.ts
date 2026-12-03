import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { GET_READY_SEGMENT, totalSeconds, type TimerSegment } from '@/lib/session-timer'

export type SegmentTimerStatus = 'idle' | 'running' | 'paused' | 'done'

export interface SegmentTimerOptions {
  /** Fires when a new segment begins. A throttled tick that crosses several reports only the landing one. */
  readonly onSegmentChange?: (prev: TimerSegment, next: TimerSegment) => void
  readonly onDone?: () => void
  /** Start running on mount, for a timer opened by the click that starts it. */
  readonly autoStart?: boolean
}

export interface SegmentTimer {
  readonly status: SegmentTimerStatus
  readonly running: boolean
  readonly done: boolean
  /** The current segment; the "Get ready" lead-in while idle or counting in. */
  readonly segment: TimerSegment
  /** Position in the run: 0 is the lead-in, 1 the first segment. */
  readonly segmentIndex: number
  readonly remainingSeconds: number
  /** Overall progress, 0–100, across the lead-in and every segment. */
  readonly progress: number
  readonly start: () => void
  readonly pause: () => void
  readonly resume: () => void
  /** Start when idle or done, else pause or resume. */
  readonly toggle: () => void
  readonly reset: () => void
  /** Skip to the next segment; past the last one, finish. */
  readonly next: () => void
}

interface TimerState {
  readonly status: SegmentTimerStatus
  readonly index: number
  readonly remainingMs: number
}

const TICK_MS = 200
const MS_PER_SECOND = 1000
const PERCENT = 100

function segmentMs(segment: TimerSegment): number {
  return segment.seconds * MS_PER_SECOND
}

const LEAD_IN_MS = segmentMs(GET_READY_SEGMENT)

/**
 * Runs a list of timed segments behind a 5 s "Get ready" lead-in. Time is
 * wall-clock (an end instant compared with `Date.now()` on a 200 ms tick), so a
 * throttled background tab catches up rather than drifting. Pass a stable
 * (memoized) `segments` array: the run is indexed into it.
 */
export function useSegmentTimer(
  segments: readonly TimerSegment[],
  options: SegmentTimerOptions = {},
): SegmentTimer {
  const { onSegmentChange, onDone, autoStart = false } = options
  const list = useMemo(() => [GET_READY_SEGMENT, ...segments], [segments])
  const totalMs = useMemo(() => totalSeconds(list) * MS_PER_SECOND, [list])

  const [state, setState] = useState<TimerState>(() => ({
    status: autoStart ? 'running' : 'idle',
    index: 0,
    remainingMs: LEAD_IN_MS,
  }))
  // The engine lives in refs, read and written synchronously, so ticks flushed
  // in one batch (or a click between renders) never act on stale values. The
  // state above only mirrors them for rendering.
  const statusRef = useRef<SegmentTimerStatus>(autoStart ? 'running' : 'idle')
  const indexRef = useRef(0)
  const endAtRef = useRef(0)
  const remainingRef = useRef(LEAD_IN_MS)
  const pendingAutoStartRef = useRef(autoStart)

  function commit(status: SegmentTimerStatus, index: number, remainingMs: number): void {
    statusRef.current = status
    indexRef.current = index
    remainingRef.current = remainingMs
    setState({ status, index, remainingMs })
  }

  function finish(): void {
    commit('done', list.length - 1, 0)
    onDone?.()
  }

  /** Moves the run up to `now`; false when that reaches the end, which finishes it. */
  function catchUp(now: number): boolean {
    const from = indexRef.current
    let index = from
    let end = endAtRef.current
    while (now >= end) {
      index++
      if (index >= list.length) {
        finish()
        return false
      }
      end += segmentMs(list[index]!)
    }
    indexRef.current = index
    endAtRef.current = end
    if (index !== from) onSegmentChange?.(list[from]!, list[index]!)
    return true
  }

  const tick = useEffectEvent((): void => {
    // The interval outlives a finish until the next render clears it.
    if (statusRef.current !== 'running') return
    const now = Date.now()
    if (catchUp(now)) commit('running', indexRef.current, endAtRef.current - now)
  })

  useEffect(() => {
    if (state.status !== 'running') return
    if (pendingAutoStartRef.current) {
      pendingAutoStartRef.current = false
      endAtRef.current = Date.now() + LEAD_IN_MS
    }
    const id = setInterval(() => tick(), TICK_MS)
    return () => clearInterval(id)
  }, [state.status])

  function start(): void {
    endAtRef.current = Date.now() + LEAD_IN_MS
    commit('running', 0, LEAD_IN_MS)
  }

  function pause(): void {
    if (statusRef.current !== 'running') return
    const now = Date.now()
    if (catchUp(now)) commit('paused', indexRef.current, endAtRef.current - now)
  }

  function resume(): void {
    if (statusRef.current !== 'paused') return
    endAtRef.current = Date.now() + remainingRef.current
    commit('running', indexRef.current, remainingRef.current)
  }

  function toggle(): void {
    if (statusRef.current === 'running') pause()
    else if (statusRef.current === 'paused') resume()
    else start()
  }

  function reset(): void {
    commit('idle', 0, LEAD_IN_MS)
  }

  function next(): void {
    const status = statusRef.current
    if (status !== 'running' && status !== 'paused') return
    const from = indexRef.current
    const index = from + 1
    if (index >= list.length) {
      finish()
      return
    }
    const remainingMs = segmentMs(list[index]!)
    if (status === 'running') endAtRef.current = Date.now() + remainingMs
    commit(status, index, remainingMs)
    onSegmentChange?.(list[from]!, list[index]!)
  }

  const segment = list[state.index]!
  const beforeMs = totalSeconds(list.slice(0, state.index)) * MS_PER_SECOND
  const elapsedMs = beforeMs + segmentMs(segment) - state.remainingMs

  return {
    status: state.status,
    running: state.status === 'running',
    done: state.status === 'done',
    segment,
    segmentIndex: state.index,
    remainingSeconds: Math.ceil(state.remainingMs / MS_PER_SECOND),
    progress: (PERCENT * elapsedMs) / totalMs,
    start,
    pause,
    resume,
    toggle,
    reset,
    next,
  }
}
