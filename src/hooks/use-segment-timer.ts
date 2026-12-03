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
  // The tick and the handlers read these synchronously, so several ticks
  // flushed in one batch never see a stale index.
  const indexRef = useRef(0)
  const endAtRef = useRef(0)
  const pendingAutoStartRef = useRef(autoStart)

  function finish(): void {
    const last = list.length - 1
    indexRef.current = last
    setState({ status: 'done', index: last, remainingMs: 0 })
    onDone?.()
  }

  const tick = useEffectEvent((): void => {
    const now = Date.now()
    const from = indexRef.current
    let index = from
    let end = endAtRef.current
    while (now >= end) {
      index++
      if (index >= list.length) {
        finish()
        return
      }
      end += segmentMs(list[index]!)
    }
    indexRef.current = index
    endAtRef.current = end
    setState({ status: 'running', index, remainingMs: end - now })
    if (index !== from) onSegmentChange?.(list[from]!, list[index]!)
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
    indexRef.current = 0
    endAtRef.current = Date.now() + LEAD_IN_MS
    setState({ status: 'running', index: 0, remainingMs: LEAD_IN_MS })
  }

  function pause(): void {
    if (state.status !== 'running') return
    setState({
      status: 'paused',
      index: indexRef.current,
      remainingMs: endAtRef.current - Date.now(),
    })
  }

  function resume(): void {
    if (state.status !== 'paused') return
    endAtRef.current = Date.now() + state.remainingMs
    setState({ ...state, status: 'running' })
  }

  function toggle(): void {
    if (state.status === 'running') pause()
    else if (state.status === 'paused') resume()
    else start()
  }

  function reset(): void {
    indexRef.current = 0
    setState({ status: 'idle', index: 0, remainingMs: LEAD_IN_MS })
  }

  function next(): void {
    if (state.status !== 'running' && state.status !== 'paused') return
    const from = indexRef.current
    const index = from + 1
    if (index >= list.length) {
      finish()
      return
    }
    const remainingMs = segmentMs(list[index]!)
    indexRef.current = index
    if (state.status === 'running') endAtRef.current = Date.now() + remainingMs
    setState({ status: state.status, index, remainingMs })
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
