import {
  crossedBoundaries,
  pauseTimer,
  carryOver,
  readTimer,
  resumeTimer,
  skipSegment,
  startTimer,
  type TimerClock,
  type TimerSegment,
} from './session-timer'

const SEGMENTS: readonly TimerSegment[] = [
  { label: 'Hold 1 of 2', seconds: 30, kind: 'work' },
  { label: 'Rest', seconds: 10, kind: 'rest' },
  { label: 'Hold 2 of 2', seconds: 40, kind: 'work' },
]
const T0 = 1_800_000_000_000
const at = (seconds: number): number => T0 + seconds * 1000
const read = (clock: TimerClock | null, seconds: number): ReturnType<typeof readTimer> =>
  readTimer(clock, SEGMENTS, at(seconds))

describe('readTimer', () => {
  it('is idle on the first segment before a start', () => {
    expect(read(null, 5)).toEqual({
      status: 'idle',
      segmentIndex: 0,
      remainingSeconds: 30,
      progress: 0,
      passed: 0,
    })
  })

  it('counts down the current segment, rounding partial seconds up', () => {
    expect(read(startTimer(at(0)), 4.2)).toEqual({
      status: 'running',
      segmentIndex: 0,
      remainingSeconds: 26,
      progress: 0.0525,
      passed: 0,
    })
  })

  it('moves to the next segment exactly on its boundary', () => {
    expect(read(startTimer(at(0)), 30)).toMatchObject({
      segmentIndex: 1,
      remainingSeconds: 10,
      passed: 1,
    })
  })

  it('is right after a long sleep: done, full, nothing left', () => {
    expect(read(startTimer(at(0)), 3600)).toEqual({
      status: 'done',
      segmentIndex: 2,
      remainingSeconds: 0,
      progress: 1,
      passed: 3,
    })
  })

  it('never goes negative when the clock moved backwards', () => {
    expect(read(startTimer(at(0)), -100)).toEqual({
      status: 'running',
      segmentIndex: 0,
      remainingSeconds: 30,
      progress: 0,
      passed: 0,
    })
  })

  it('is done at once with nothing to time', () => {
    expect(readTimer(startTimer(T0), [], T0)).toEqual({
      status: 'done',
      segmentIndex: 0,
      remainingSeconds: 0,
      progress: 1,
      passed: 0,
    })
  })

  it('survives being saved as JSON', () => {
    const clock = pauseTimer(startTimer(at(0)), SEGMENTS, at(12))
    const restored = JSON.parse(JSON.stringify(clock)) as TimerClock
    expect(read(restored, 500)).toEqual(read(clock, 500))
  })
})

describe('pauseTimer and resumeTimer', () => {
  it('holds the time while paused and carries on from there', () => {
    const paused = pauseTimer(startTimer(at(0)), SEGMENTS, at(12))
    expect(read(paused, 900)).toMatchObject({ status: 'paused', remainingSeconds: 18 })
    const resumed = resumeTimer(paused, at(900))
    expect(read(resumed, 905)).toMatchObject({ status: 'running', remainingSeconds: 13 })
  })

  it('adds up several pauses', () => {
    let clock = startTimer(at(0))
    clock = resumeTimer(pauseTimer(clock, SEGMENTS, at(5)), at(25))
    clock = resumeTimer(pauseTimer(clock, SEGMENTS, at(30)), at(50))
    expect(read(clock, 55)).toMatchObject({ remainingSeconds: 15 })
  })

  it('keeps the elapsed time when the clock moved backwards during a pause', () => {
    const paused = pauseTimer(startTimer(at(0)), SEGMENTS, at(12))
    expect(read(resumeTimer(paused, at(-50)), -50)).toMatchObject({ remainingSeconds: 18 })
  })

  it('changes nothing when pausing twice, resuming a running timer or pausing a finished one', () => {
    const running = startTimer(at(0))
    const paused = pauseTimer(running, SEGMENTS, at(12))
    expect(pauseTimer(paused, SEGMENTS, at(20))).toBe(paused)
    expect(resumeTimer(running, at(20))).toBe(running)
    expect(pauseTimer(running, SEGMENTS, at(100))).toBe(running)
  })
})

describe('carryOver', () => {
  it('goes on from the last known time when the clock was set back', () => {
    const clock = carryOver(startTimer(at(0)), at(10), at(-500))
    expect(read(clock, -500).remainingSeconds).toBe(20)
    expect(read(clock, -495).remainingSeconds).toBe(15)
  })

  it('leaves a paused timer, and one whose clock went on, as they are', () => {
    const running = startTimer(at(0))
    expect(carryOver(running, at(10), at(11))).toBe(running)
    const paused = pauseTimer(running, SEGMENTS, at(5))
    expect(carryOver(paused, at(10), at(-500))).toBe(paused)
  })
})

describe('skipSegment', () => {
  it('jumps to the start of the next segment', () => {
    const skipped = skipSegment(startTimer(at(0)), SEGMENTS, at(5))
    expect(read(skipped, 5)).toMatchObject({ segmentIndex: 1, remainingSeconds: 10 })
    expect(read(skipped, 8)).toMatchObject({ segmentIndex: 1, remainingSeconds: 7 })
  })

  it('adds up skips made one after the other', () => {
    const first = skipSegment(startTimer(at(0)), SEGMENTS, at(5))
    const second = skipSegment(first, SEGMENTS, at(8))
    expect(read(second, 8)).toMatchObject({ segmentIndex: 2, remainingSeconds: 40 })
    expect(read(second, 18)).toMatchObject({ segmentIndex: 2, remainingSeconds: 30 })
  })

  it('stays paused when skipping while paused', () => {
    const paused = pauseTimer(startTimer(at(0)), SEGMENTS, at(5))
    const skipped = skipSegment(paused, SEGMENTS, at(60))
    expect(read(skipped, 90)).toMatchObject({
      status: 'paused',
      segmentIndex: 1,
      remainingSeconds: 10,
    })
  })

  it('finishes from the last segment, and then does nothing', () => {
    const done = skipSegment(startTimer(at(0)), SEGMENTS, at(45))
    expect(read(done, 45)).toMatchObject({ status: 'done', progress: 1 })
    expect(skipSegment(done, SEGMENTS, at(46))).toBe(done)
  })

  it('lands on the next segment even after the clock moved backwards', () => {
    const skipped = skipSegment(startTimer(at(0)), SEGMENTS, at(-20))
    expect(read(skipped, -20)).toMatchObject({ segmentIndex: 1, remainingSeconds: 10 })
  })
})

describe('crossedBoundaries', () => {
  const clock = startTimer(at(0))

  it('is empty on the first read, and while inside one segment', () => {
    expect(crossedBoundaries(null, read(clock, 50), SEGMENTS)).toEqual([])
    expect(crossedBoundaries(read(clock, 1), read(clock, 29), SEGMENTS)).toEqual([])
  })

  it('names the segment each crossed boundary opens', () => {
    expect(crossedBoundaries(read(clock, 29), read(clock, 30), SEGMENTS)).toEqual([SEGMENTS[1]])
  })

  it('lists every boundary slept through, ending with null for the finish', () => {
    expect(crossedBoundaries(read(clock, 1), read(clock, 600), SEGMENTS)).toEqual([
      SEGMENTS[1],
      SEGMENTS[2],
      null,
    ])
  })

  it('is empty when time went back or the timer was restarted', () => {
    expect(crossedBoundaries(read(clock, 50), read(clock, 1), SEGMENTS)).toEqual([])
  })
})
