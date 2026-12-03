import { describe, expect, it } from 'vitest'
import type { Dose } from '@/lib/schemas/session-plan'
import {
  GET_READY_SEGMENT,
  SET_WORK_SEC,
  SWITCH_SIDES_SEC,
  buildTimerSegments,
  describeSegment,
  formatClock,
  totalSeconds,
  type TimerSegment,
} from './session-timer'

function labels(segments: readonly TimerSegment[] | null): string[] {
  return (segments ?? []).map((s) => s.label)
}

function build(dose: Dose): readonly TimerSegment[] {
  const segments = buildTimerSegments(dose)
  if (segments === null) throw new Error('expected a timer')
  return segments
}

describe('buildTimerSegments — hold', () => {
  it('numbers each hold and rests between holds, not after the last', () => {
    const segments = build({ kind: 'hold', holds: 3, holdSec: 30, restSec: 20 })
    expect(segments).toEqual([
      { label: 'Hold 1 of 3', seconds: 30, kind: 'work' },
      { label: 'Rest', seconds: 20, kind: 'rest' },
      { label: 'Hold 2 of 3', seconds: 30, kind: 'work' },
      { label: 'Rest', seconds: 20, kind: 'rest' },
      { label: 'Hold 3 of 3', seconds: 30, kind: 'work' },
    ])
  })

  it('runs holds back to back when there is no rest', () => {
    expect(labels(build({ kind: 'hold', holds: 2, holdSec: 45 }))).toEqual([
      'Hold 1 of 2',
      'Hold 2 of 2',
    ])
    expect(labels(build({ kind: 'hold', holds: 2, holdSec: 45, restSec: 0 }))).toEqual([
      'Hold 1 of 2',
      'Hold 2 of 2',
    ])
  })

  it('drops the counter for a single hold', () => {
    expect(build({ kind: 'hold', holds: 1, holdSec: 60 })).toEqual([
      { label: 'Hold', seconds: 60, kind: 'work' },
    ])
  })

  it('holds left, cues a switch, then holds right, for each hold', () => {
    const segments = build({ kind: 'hold', holds: 2, holdSec: 30, restSec: 15, perSide: true })
    expect(segments).toEqual([
      { label: 'Left side, hold 1 of 2', seconds: 30, kind: 'work' },
      { label: 'Switch sides', seconds: SWITCH_SIDES_SEC, kind: 'switch' },
      { label: 'Right side, hold 1 of 2', seconds: 30, kind: 'work' },
      { label: 'Rest', seconds: 15, kind: 'rest' },
      { label: 'Left side, hold 2 of 2', seconds: 30, kind: 'work' },
      { label: 'Switch sides', seconds: SWITCH_SIDES_SEC, kind: 'switch' },
      { label: 'Right side, hold 2 of 2', seconds: 30, kind: 'work' },
    ])
  })

  it('names only the side for a single per-side hold', () => {
    expect(labels(build({ kind: 'hold', holds: 1, holdSec: 60, perSide: true }))).toEqual([
      'Left side',
      'Switch sides',
      'Right side',
    ])
  })
})

describe('buildTimerSegments — intervals', () => {
  it('alternates work and rest per round, with no rest after the last round', () => {
    const segments = build({ kind: 'intervals', rounds: 3, workSec: 30, restSec: 90 })
    expect(segments).toEqual([
      { label: 'Work, round 1 of 3', seconds: 30, kind: 'work' },
      { label: 'Rest', seconds: 90, kind: 'rest' },
      { label: 'Work, round 2 of 3', seconds: 30, kind: 'work' },
      { label: 'Rest', seconds: 90, kind: 'rest' },
      { label: 'Work, round 3 of 3', seconds: 30, kind: 'work' },
    ])
  })

  it('labels work and rest with the planned efforts', () => {
    const segments = build({
      kind: 'intervals',
      rounds: 2,
      workSec: 20,
      restSec: 40,
      workEffort: 'hard',
      restEffort: 'easy jog',
    })
    expect(labels(segments)).toEqual(['Hard, round 1 of 2', 'Easy jog', 'Hard, round 2 of 2'])
  })

  it('skips rest segments when the rest is zero', () => {
    expect(labels(build({ kind: 'intervals', rounds: 2, workSec: 20, restSec: 0 }))).toEqual([
      'Work, round 1 of 2',
      'Work, round 2 of 2',
    ])
  })

  it('splits each round into sides when per side', () => {
    expect(
      labels(build({ kind: 'intervals', rounds: 2, workSec: 20, restSec: 10, perSide: true })),
    ).toEqual([
      'Left side, work, round 1 of 2',
      'Switch sides',
      'Right side, work, round 1 of 2',
      'Rest',
      'Left side, work, round 2 of 2',
      'Switch sides',
      'Right side, work, round 2 of 2',
    ])
  })

  it('names a single round by its effort alone', () => {
    expect(labels(build({ kind: 'intervals', rounds: 1, workSec: 60, restSec: 30 }))).toEqual([
      'Work',
    ])
  })
})

describe('buildTimerSegments — sets', () => {
  it('times each set at the set constant and rests between sets', () => {
    const segments = build({ kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 })
    expect(segments).toEqual([
      { label: 'Set 1 of 3', seconds: SET_WORK_SEC, kind: 'work' },
      { label: 'Rest', seconds: 90, kind: 'rest' },
      { label: 'Set 2 of 3', seconds: SET_WORK_SEC, kind: 'work' },
      { label: 'Rest', seconds: 90, kind: 'rest' },
      { label: 'Set 3 of 3', seconds: SET_WORK_SEC, kind: 'work' },
    ])
  })

  it('uses forty seconds as the set constant', () => {
    expect(SET_WORK_SEC).toBe(40)
  })

  it('runs left, switch, right inside each set when per side', () => {
    expect(
      labels(build({ kind: 'sets', sets: 2, repsMin: 8, repsMax: 8, restSec: 60, perSide: true })),
    ).toEqual([
      'Left side, set 1 of 2',
      'Switch sides',
      'Right side, set 1 of 2',
      'Rest',
      'Left side, set 2 of 2',
      'Switch sides',
      'Right side, set 2 of 2',
    ])
  })

  it('has no timer when the sets carry no rest, since nothing in the dose is timed', () => {
    expect(buildTimerSegments({ kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 0 })).toBe(
      null,
    )
  })
})

describe('buildTimerSegments — duration', () => {
  it('is one segment of the planned minutes', () => {
    expect(build({ kind: 'duration', minutes: 1.5 })).toEqual([
      { label: 'Go', seconds: 90, kind: 'work' },
    ])
  })

  it('takes its label from the effort', () => {
    expect(labels(build({ kind: 'duration', minutes: 20, effort: 'conversational pace' }))).toEqual(
      ['Conversational pace'],
    )
  })

  it('runs each side for the full time when per side', () => {
    expect(build({ kind: 'duration', minutes: 1, perSide: true })).toEqual([
      { label: 'Left side', seconds: 60, kind: 'work' },
      { label: 'Switch sides', seconds: SWITCH_SIDES_SEC, kind: 'switch' },
      { label: 'Right side', seconds: 60, kind: 'work' },
    ])
  })

  it('rounds fractional minutes to whole seconds', () => {
    expect(build({ kind: 'duration', minutes: 1 / 60 })[0]!.seconds).toBe(1)
  })
})

describe('buildTimerSegments — circuit', () => {
  it('walks every part in order each round, naming the part, with rest between rounds', () => {
    const segments = build({
      kind: 'circuit',
      rounds: 2,
      restSec: 30,
      parts: [
        { id: 'p', name: 'Plank', dose: { kind: 'hold', holds: 1, holdSec: 30 } },
        { id: 'j', name: 'Jog in place', dose: { kind: 'duration', minutes: 1 } },
      ],
    })
    expect(segments).toEqual([
      { label: 'Plank, round 1 of 2', seconds: 30, kind: 'work' },
      { label: 'Jog in place, round 1 of 2', seconds: 60, kind: 'work' },
      { label: 'Rest', seconds: 30, kind: 'rest' },
      { label: 'Plank, round 2 of 2', seconds: 30, kind: 'work' },
      { label: 'Jog in place, round 2 of 2', seconds: 60, kind: 'work' },
    ])
  })

  it("keeps each part's own counters, sides and rests", () => {
    expect(
      labels(
        build({
          kind: 'circuit',
          rounds: 1,
          parts: [
            {
              id: 's',
              name: 'Side plank',
              dose: { kind: 'hold', holds: 2, holdSec: 20, restSec: 10, perSide: true },
            },
          ],
        }),
      ),
    ).toEqual([
      'Side plank, left side, hold 1 of 2',
      'Switch sides',
      'Side plank, right side, hold 1 of 2',
      'Rest',
      'Side plank, left side, hold 2 of 2',
      'Switch sides',
      'Side plank, right side, hold 2 of 2',
    ])
  })

  it('times a set part even when it has no rest, because the circuit itself is timed', () => {
    expect(
      build({
        kind: 'circuit',
        rounds: 2,
        parts: [
          {
            id: 'b',
            name: 'Burpee',
            dose: { kind: 'sets', sets: 1, repsMin: 10, repsMax: 10, restSec: 0 },
          },
        ],
      }),
    ).toEqual([
      { label: 'Burpee, round 1 of 2', seconds: SET_WORK_SEC, kind: 'work' },
      { label: 'Burpee, round 2 of 2', seconds: SET_WORK_SEC, kind: 'work' },
    ])
  })

  it('runs every part on the left, switches, then every part on the right, when the circuit is per side', () => {
    expect(
      labels(
        build({
          kind: 'circuit',
          rounds: 2,
          restSec: 20,
          perSide: true,
          parts: [
            { id: 'l', name: 'Lunge', dose: { kind: 'duration', minutes: 0.5 } },
            // A part's own perSide is already covered by the circuit's sides.
            {
              id: 'h',
              name: 'Hip hold',
              dose: { kind: 'hold', holds: 1, holdSec: 15, perSide: true },
            },
          ],
        }),
      ),
    ).toEqual([
      'Lunge, left side, round 1 of 2',
      'Hip hold, left side, round 1 of 2',
      'Switch sides',
      'Lunge, right side, round 1 of 2',
      'Hip hold, right side, round 1 of 2',
      'Rest',
      'Lunge, left side, round 2 of 2',
      'Hip hold, left side, round 2 of 2',
      'Switch sides',
      'Lunge, right side, round 2 of 2',
      'Hip hold, right side, round 2 of 2',
    ])
  })

  it('names only the part in a single-round circuit', () => {
    expect(
      labels(
        build({
          kind: 'circuit',
          rounds: 1,
          restSec: 30,
          parts: [{ id: 'p', name: 'plank', dose: { kind: 'hold', holds: 1, holdSec: 30 } }],
        }),
      ),
    ).toEqual(['Plank'])
  })

  it('switches sides between rounds when a per-side part ends one round and starts the next', () => {
    expect(
      labels(
        build({
          kind: 'circuit',
          rounds: 2,
          parts: [
            {
              id: 'sp',
              name: 'Side plank',
              dose: { kind: 'hold', holds: 1, holdSec: 20, perSide: true },
            },
          ],
        }),
      ),
    ).toEqual([
      'Side plank, left side, round 1 of 2',
      'Switch sides',
      'Side plank, right side, round 1 of 2',
      'Switch sides',
      'Side plank, left side, round 2 of 2',
      'Switch sides',
      'Side plank, right side, round 2 of 2',
    ])
  })
})

describe('totalSeconds', () => {
  it('sums every segment', () => {
    expect(totalSeconds(build({ kind: 'hold', holds: 3, holdSec: 30, restSec: 20 }))).toBe(130)
    expect(totalSeconds([])).toBe(0)
  })
})

describe('GET_READY_SEGMENT', () => {
  it('is a five second lead-in, kept out of the segment list', () => {
    expect(GET_READY_SEGMENT).toEqual({ label: 'Get ready', seconds: 5, kind: 'rest' })
    expect(labels(build({ kind: 'hold', holds: 1, holdSec: 30 }))).not.toContain('Get ready')
  })
})

describe('formatClock', () => {
  it('renders minutes and zero-padded seconds', () => {
    expect(formatClock(0)).toBe('0:00')
    expect(formatClock(5)).toBe('0:05')
    expect(formatClock(95)).toBe('1:35')
    expect(formatClock(3600)).toBe('60:00')
  })

  it('rounds partial seconds up and never goes below zero', () => {
    expect(formatClock(4.2)).toBe('0:05')
    expect(formatClock(-3)).toBe('0:00')
  })
})

describe('describeSegment', () => {
  it('announces a switch, a rest with its length, and work by its label', () => {
    expect(describeSegment({ label: 'Switch sides', seconds: 5, kind: 'switch' })).toBe(
      'Switch sides',
    )
    expect(describeSegment({ label: 'Rest', seconds: 90, kind: 'rest' })).toBe('Rest 90 s')
    expect(describeSegment({ label: 'Rest', seconds: 180, kind: 'rest' })).toBe('Rest 3 min')
    expect(describeSegment({ label: 'Hold 2 of 3', seconds: 30, kind: 'work' })).toBe('Hold 2 of 3')
  })
})

describe('buildTimerSegments — per side with no rest between rounds', () => {
  it('cues a switch back to the left between holds (the default yoga shape)', () => {
    expect(build({ kind: 'hold', holds: 2, holdSec: 30, perSide: true })).toEqual([
      { label: 'Left side, hold 1 of 2', seconds: 30, kind: 'work' },
      { label: 'Switch sides', seconds: SWITCH_SIDES_SEC, kind: 'switch' },
      { label: 'Right side, hold 1 of 2', seconds: 30, kind: 'work' },
      { label: 'Switch sides', seconds: SWITCH_SIDES_SEC, kind: 'switch' },
      { label: 'Left side, hold 2 of 2', seconds: 30, kind: 'work' },
      { label: 'Switch sides', seconds: SWITCH_SIDES_SEC, kind: 'switch' },
      { label: 'Right side, hold 2 of 2', seconds: 30, kind: 'work' },
    ])
  })

  it('treats a zero rest like no rest', () => {
    expect(
      labels(build({ kind: 'hold', holds: 2, holdSec: 30, restSec: 0, perSide: true })),
    ).toEqual([
      'Left side, hold 1 of 2',
      'Switch sides',
      'Right side, hold 1 of 2',
      'Switch sides',
      'Left side, hold 2 of 2',
      'Switch sides',
      'Right side, hold 2 of 2',
    ])
  })

  it('lets a rest stand in for the switch, still returning to the left side', () => {
    const segments = labels(
      build({ kind: 'hold', holds: 2, holdSec: 30, restSec: 15, perSide: true }),
    )
    expect(segments.slice(2, 5)).toEqual([
      'Right side, hold 1 of 2',
      'Rest',
      'Left side, hold 2 of 2',
    ])
    expect(segments.filter((label) => label === 'Switch sides')).toHaveLength(2)
  })

  it('cues a switch between interval rounds', () => {
    expect(
      labels(build({ kind: 'intervals', rounds: 2, workSec: 20, restSec: 0, perSide: true })),
    ).toEqual([
      'Left side, work, round 1 of 2',
      'Switch sides',
      'Right side, work, round 1 of 2',
      'Switch sides',
      'Left side, work, round 2 of 2',
      'Switch sides',
      'Right side, work, round 2 of 2',
    ])
  })

  it('cues a switch between rounds of a per-side circuit', () => {
    expect(
      labels(
        build({
          kind: 'circuit',
          rounds: 2,
          perSide: true,
          parts: [{ id: 'l', name: 'Lunge', dose: { kind: 'duration', minutes: 0.5 } }],
        }),
      ),
    ).toEqual([
      'Lunge, left side, round 1 of 2',
      'Switch sides',
      'Lunge, right side, round 1 of 2',
      'Switch sides',
      'Lunge, left side, round 2 of 2',
      'Switch sides',
      'Lunge, right side, round 2 of 2',
    ])
  })

  it('cues a switch between the sets of a per-side set part inside a circuit', () => {
    expect(
      labels(
        build({
          kind: 'circuit',
          rounds: 1,
          parts: [
            {
              id: 's',
              name: 'Step-up',
              dose: { kind: 'sets', sets: 2, repsMin: 8, repsMax: 8, restSec: 0, perSide: true },
            },
          ],
        }),
      ),
    ).toEqual([
      'Step-up, left side, set 1 of 2',
      'Switch sides',
      'Step-up, right side, set 1 of 2',
      'Switch sides',
      'Step-up, left side, set 2 of 2',
      'Switch sides',
      'Step-up, right side, set 2 of 2',
    ])
  })

  it('adds no switch between sets that stay on one side of a per-side circuit', () => {
    expect(
      labels(
        build({
          kind: 'circuit',
          rounds: 1,
          perSide: true,
          parts: [
            {
              id: 's',
              name: 'Step-up',
              dose: { kind: 'sets', sets: 2, repsMin: 8, repsMax: 8, restSec: 0, perSide: true },
            },
          ],
        }),
      ),
    ).toEqual([
      'Step-up, left side, set 1 of 2',
      'Step-up, left side, set 2 of 2',
      'Switch sides',
      'Step-up, right side, set 1 of 2',
      'Step-up, right side, set 2 of 2',
    ])
  })

  it('adds no switch between rounds that are not per side', () => {
    expect(labels(build({ kind: 'hold', holds: 2, holdSec: 30 }))).not.toContain('Switch sides')
  })
})

describe('buildTimerSegments — names as written', () => {
  it('capitalizes only a plain lowercase word, leaving deliberate casing alone', () => {
    const part = (name: string): string =>
      labels(
        build({
          kind: 'circuit',
          rounds: 1,
          parts: [{ id: 'p', name, dose: { kind: 'hold', holds: 1, holdSec: 30 } }],
        }),
      )[0]!
    expect(part('plank')).toBe('Plank')
    expect(part('eGym row')).toBe('eGym row')
    expect(part('iPad stretch')).toBe('iPad stretch')
    expect(part('x')).toBe('x')
    expect(part('Plank')).toBe('Plank')
  })
})
