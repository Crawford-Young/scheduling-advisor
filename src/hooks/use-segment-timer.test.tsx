import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET_READY_SEGMENT, type TimerSegment } from '@/lib/session-timer'
import { useSegmentTimer, type SegmentTimerOptions } from './use-segment-timer'

const HOLD: TimerSegment = { label: 'Hold 1 of 2', seconds: 30, kind: 'work' }
const REST: TimerSegment = { label: 'Rest', seconds: 10, kind: 'rest' }
const HOLD_2: TimerSegment = { label: 'Hold 2 of 2', seconds: 30, kind: 'work' }
const SEGMENTS: readonly TimerSegment[] = [HOLD, REST, HOLD_2]
// 5 s lead-in + 30 + 10 + 30.
const TOTAL_MS = 75_000

function setup(options: SegmentTimerOptions = {}) {
  return renderHook((props: SegmentTimerOptions) => useSegmentTimer(SEGMENTS, props), {
    initialProps: options,
  })
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 3, 9, 0, 0))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useSegmentTimer — idle', () => {
  it('waits on the lead-in, with no interval running', () => {
    const { result } = setup()
    expect(result.current.status).toBe('idle')
    expect(result.current.running).toBe(false)
    expect(result.current.done).toBe(false)
    expect(result.current.segment).toEqual(GET_READY_SEGMENT)
    expect(result.current.segmentIndex).toBe(0)
    expect(result.current.remainingSeconds).toBe(5)
    expect(result.current.progress).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores pause, resume and next before it starts', () => {
    const onSegmentChange = vi.fn()
    const { result } = setup({ onSegmentChange })
    act(() => {
      result.current.pause()
      result.current.resume()
      result.current.next()
    })
    expect(result.current.status).toBe('idle')
    expect(onSegmentChange).not.toHaveBeenCalled()
  })
})

describe('useSegmentTimer — running', () => {
  it('counts the lead-in down on a 200 ms tick, then enters the first segment', () => {
    const onSegmentChange = vi.fn()
    const { result } = setup({ onSegmentChange })

    act(() => result.current.start())
    expect(result.current.status).toBe('running')
    expect(result.current.running).toBe(true)

    advance(1200)
    expect(result.current.remainingSeconds).toBe(4)
    expect(result.current.segment).toEqual(GET_READY_SEGMENT)

    advance(3800)
    expect(result.current.segment).toEqual(HOLD)
    expect(result.current.segmentIndex).toBe(1)
    expect(result.current.remainingSeconds).toBe(30)
    expect(onSegmentChange).toHaveBeenCalledTimes(1)
    expect(onSegmentChange).toHaveBeenCalledWith(GET_READY_SEGMENT, HOLD)
  })

  it('reports overall progress across the lead-in and every segment', () => {
    const { result } = setup()
    act(() => result.current.start())
    advance(TOTAL_MS / 3)
    expect(result.current.progress).toBeCloseTo(100 / 3, 0)
  })

  it('keeps wall-clock time when ticks are throttled, announcing only the landing segment', () => {
    const onSegmentChange = vi.fn()
    const { result } = setup({ onSegmentChange })
    act(() => result.current.start())

    // A background tab: the clock moves 41 s but no tick fires until the next one.
    vi.setSystemTime(Date.now() + 41_000)
    advance(200)

    expect(result.current.segment).toEqual(REST)
    // 5 + 30 + 10 = 45 s to the end of the rest; 41.2 s have passed.
    expect(result.current.remainingSeconds).toBe(4)
    expect(onSegmentChange).toHaveBeenCalledTimes(1)
    expect(onSegmentChange).toHaveBeenCalledWith(GET_READY_SEGMENT, REST)
  })

  it('uses the latest callbacks without restarting', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { result, rerender } = setup({ onSegmentChange: first })
    act(() => result.current.start())
    rerender({ onSegmentChange: second })

    advance(5000)

    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith(GET_READY_SEGMENT, HOLD)
  })
})

describe('useSegmentTimer — pause and resume', () => {
  it('freezes the remaining time and stops ticking while paused', () => {
    const { result } = setup()
    act(() => result.current.start())
    advance(7000)
    expect(result.current.remainingSeconds).toBe(28)

    act(() => result.current.pause())
    expect(result.current.status).toBe('paused')
    expect(result.current.running).toBe(false)
    expect(vi.getTimerCount()).toBe(0)

    vi.setSystemTime(Date.now() + 60_000)
    advance(1000)
    expect(result.current.remainingSeconds).toBe(28)

    act(() => result.current.resume())
    expect(result.current.status).toBe('running')
    advance(3000)
    expect(result.current.remainingSeconds).toBe(25)
    expect(result.current.segment).toEqual(HOLD)
  })

  it('toggles start, pause and resume', () => {
    const { result } = setup()
    act(() => result.current.toggle())
    expect(result.current.status).toBe('running')
    act(() => result.current.toggle())
    expect(result.current.status).toBe('paused')
    act(() => result.current.toggle())
    expect(result.current.status).toBe('running')
  })

  it('ignores a second pause and a resume while running', () => {
    const { result } = setup()
    act(() => result.current.start())
    advance(1000)
    act(() => result.current.resume())
    expect(result.current.status).toBe('running')
    act(() => result.current.pause())
    act(() => result.current.pause())
    expect(result.current.status).toBe('paused')
    expect(result.current.remainingSeconds).toBe(4)
  })
})

describe('useSegmentTimer — next', () => {
  it('skips to the next segment and reports the change', () => {
    const onSegmentChange = vi.fn()
    const { result } = setup({ onSegmentChange })
    act(() => result.current.start())

    act(() => result.current.next())
    expect(result.current.segment).toEqual(HOLD)
    expect(result.current.remainingSeconds).toBe(30)
    expect(onSegmentChange).toHaveBeenLastCalledWith(GET_READY_SEGMENT, HOLD)

    advance(10_000)
    expect(result.current.remainingSeconds).toBe(20)
  })

  it('stays paused on the new segment, with its full time', () => {
    const { result } = setup()
    act(() => result.current.start())
    advance(6000)
    act(() => result.current.pause())

    act(() => result.current.next())
    expect(result.current.status).toBe('paused')
    expect(result.current.segment).toEqual(REST)
    expect(result.current.remainingSeconds).toBe(10)
  })

  it('finishes when skipping past the last segment', () => {
    const onDone = vi.fn()
    const { result } = setup({ onDone })
    act(() => result.current.start())
    act(() => {
      result.current.next()
    })
    act(() => result.current.next())
    act(() => result.current.next())
    act(() => result.current.next())

    expect(result.current.status).toBe('done')
    expect(onDone).toHaveBeenCalledTimes(1)
  })
})

describe('useSegmentTimer — done and reset', () => {
  it('ends after every segment, calling onDone once and stopping the interval', () => {
    const onDone = vi.fn()
    const onSegmentChange = vi.fn()
    const { result } = setup({ onDone, onSegmentChange })
    act(() => result.current.start())

    advance(TOTAL_MS)

    expect(result.current.status).toBe('done')
    expect(result.current.done).toBe(true)
    expect(result.current.running).toBe(false)
    expect(result.current.remainingSeconds).toBe(0)
    expect(result.current.progress).toBe(100)
    expect(result.current.segment).toEqual(HOLD_2)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onSegmentChange).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)

    act(() => result.current.next())
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('restarts from the lead-in when started again after it ends', () => {
    const { result } = setup()
    act(() => result.current.start())
    advance(TOTAL_MS)

    act(() => result.current.toggle())

    expect(result.current.status).toBe('running')
    expect(result.current.segment).toEqual(GET_READY_SEGMENT)
    expect(result.current.remainingSeconds).toBe(5)
  })

  it('resets to idle and clears the interval', () => {
    const { result } = setup()
    act(() => result.current.start())
    advance(9000)

    act(() => result.current.reset())

    expect(result.current.status).toBe('idle')
    expect(result.current.segment).toEqual(GET_READY_SEGMENT)
    expect(result.current.progress).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('useSegmentTimer — finishing and clock jumps', () => {
  it('calls onDone exactly once when time runs well past the end', () => {
    const onDone = vi.fn()
    const { result } = setup({ onDone })
    act(() => result.current.start())

    advance(TOTAL_MS + 5000)

    expect(onDone).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('done')
    expect(result.current.remainingSeconds).toBe(0)
  })

  it('catches up to the current segment before pausing after a clock jump', () => {
    const onSegmentChange = vi.fn()
    const { result } = setup({ onSegmentChange })
    act(() => result.current.start())
    advance(1000)

    // 41 s have now passed with no tick: the run is 4 s from the end of the rest.
    vi.setSystemTime(Date.now() + 40_000)
    act(() => result.current.pause())

    expect(result.current.status).toBe('paused')
    expect(result.current.segment).toEqual(REST)
    expect(result.current.remainingSeconds).toBe(4)
    expect(onSegmentChange).toHaveBeenLastCalledWith(GET_READY_SEGMENT, REST)

    act(() => result.current.resume())
    advance(4000)
    expect(result.current.segment).toEqual(HOLD_2)
  })

  it('finishes instead of pausing when the jump passes the end', () => {
    const onDone = vi.fn()
    const { result } = setup({ onDone })
    act(() => result.current.start())

    vi.setSystemTime(Date.now() + TOTAL_MS + 1000)
    act(() => result.current.pause())

    expect(result.current.status).toBe('done')
    expect(onDone).toHaveBeenCalledTimes(1)
  })
})

describe('useSegmentTimer — lifecycle', () => {
  it('starts on mount when asked to', () => {
    const onSegmentChange = vi.fn()
    const { result } = setup({ autoStart: true, onSegmentChange })
    expect(result.current.status).toBe('running')

    advance(5000)

    expect(result.current.segment).toEqual(HOLD)
    expect(onSegmentChange).toHaveBeenCalledWith(GET_READY_SEGMENT, HOLD)
  })

  it('clears its interval on unmount', () => {
    const { result, unmount } = setup()
    act(() => result.current.start())
    expect(vi.getTimerCount()).toBe(1)

    unmount()

    expect(vi.getTimerCount()).toBe(0)
  })
})
