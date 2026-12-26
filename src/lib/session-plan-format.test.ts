import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import {
  buildSessionSummaries,
  formatDose,
  formatItemCount,
  formatSeconds,
  formatSessionWhen,
  resolveExerciseBlock,
  sessionDurationMinutes,
  summarizeSessionPlan,
} from './session-plan-format'

vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

const { reportMessage } = await import('@/lib/report-error')

beforeEach(() => {
  vi.clearAllMocks()
})

function item(id: string, name: string): SessionPlan['routes'][number]['items'][number] {
  return { id, name, dose: { kind: 'duration', minutes: 5 }, cues: [] }
}

const ONE_ROUTE_PLAN: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [item('a', 'Squat'), item('b', 'Push-up'), item('c', 'Row'), item('d', 'Plank')],
    },
  ],
}

const TWO_ROUTE_PLAN: SessionPlan = {
  routes: [
    { id: 'bw', name: 'Bodyweight', items: [item('a', 'Squat')] },
    { id: 'wt', name: 'Weights', items: [item('a', 'Goblet squat'), item('b', 'Deadlift')] },
  ],
}

describe('formatSeconds', () => {
  it('renders under a minute as seconds', () => {
    expect(formatSeconds(30)).toBe('30 s')
    expect(formatSeconds(59)).toBe('59 s')
  })

  it('renders whole minutes as minutes only', () => {
    expect(formatSeconds(60)).toBe('1 min')
    expect(formatSeconds(120)).toBe('2 min')
  })

  it('renders mixed minutes and seconds', () => {
    expect(formatSeconds(90)).toBe('1 min 30 s')
    expect(formatSeconds(125)).toBe('2 min 5 s')
  })
})

describe('formatDose — sets', () => {
  it('renders a rep range with rest', () => {
    expect(formatDose({ kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 })).toBe(
      '3 sets of 5 to 8, rest 90 s',
    )
  })

  it('switches a long rest to minutes', () => {
    expect(formatDose({ kind: 'sets', sets: 5, repsMin: 3, repsMax: 3, restSec: 180 })).toBe(
      '5 sets of 3, rest 3 min',
    )
  })

  it('renders a fixed rep count and omits a zero rest', () => {
    expect(formatDose({ kind: 'sets', sets: 2, repsMin: 15, repsMax: 15, restSec: 0 })).toBe(
      '2 sets of 15',
    )
  })

  it('uses the singular for one set', () => {
    expect(formatDose({ kind: 'sets', sets: 1, repsMin: 10, repsMax: 10, restSec: 45 })).toBe(
      '1 set of 10, rest 45 s',
    )
  })

  it('adds each side, then the weight, before the rest', () => {
    expect(
      formatDose({
        kind: 'sets',
        sets: 3,
        repsMin: 8,
        repsMax: 12,
        restSec: 60,
        weight: '25 lb',
        perSide: true,
      }),
    ).toBe('3 sets of 8 to 12 each side at 25 lb, rest 60 s')
  })
})

describe('formatDose — hold', () => {
  it('renders plural holds', () => {
    expect(formatDose({ kind: 'hold', holds: 3, holdSec: 30 })).toBe('3 holds of 30 s')
  })

  it('renders a single hold in minutes', () => {
    expect(formatDose({ kind: 'hold', holds: 1, holdSec: 120 })).toBe('1 hold of 2 min')
  })

  it('adds each side and a positive rest', () => {
    expect(formatDose({ kind: 'hold', holds: 2, holdSec: 45, restSec: 20, perSide: true })).toBe(
      '2 holds of 45 s each side, rest 20 s',
    )
  })

  it('omits a zero rest', () => {
    expect(formatDose({ kind: 'hold', holds: 2, holdSec: 45, restSec: 0 })).toBe('2 holds of 45 s')
  })
})

describe('formatDose — duration', () => {
  it('renders whole minutes', () => {
    expect(formatDose({ kind: 'duration', minutes: 30 })).toBe('30 min')
  })

  it('renders fractional minutes through seconds', () => {
    expect(formatDose({ kind: 'duration', minutes: 1.5 })).toBe('1 min 30 s')
    expect(formatDose({ kind: 'duration', minutes: 0.5 })).toBe('30 s')
  })

  it('adds each side and the effort', () => {
    expect(formatDose({ kind: 'duration', minutes: 2, effort: 'easy pace', perSide: true })).toBe(
      '2 min each side at easy pace',
    )
  })
})

describe('formatDose — intervals', () => {
  it('uses the effort words when present', () => {
    expect(
      formatDose({
        kind: 'intervals',
        rounds: 8,
        workSec: 30,
        restSec: 90,
        workEffort: 'hard',
        restEffort: 'easy',
      }),
    ).toBe('8 rounds: 30 s hard, 90 s easy')
  })

  it('falls back to work and rest', () => {
    expect(formatDose({ kind: 'intervals', rounds: 4, workSec: 20, restSec: 10 })).toBe(
      '4 rounds: 20 s work, 10 s rest',
    )
  })

  it('omits a zero rest and uses the singular for one round', () => {
    expect(formatDose({ kind: 'intervals', rounds: 1, workSec: 60, restSec: 0 })).toBe(
      '1 round: 60 s work',
    )
  })

  it('switches long segments to minutes', () => {
    expect(formatDose({ kind: 'intervals', rounds: 3, workSec: 150, restSec: 120 })).toBe(
      '3 rounds: 2 min 30 s work, 2 min rest',
    )
  })

  it('adds each side after the rounds', () => {
    expect(
      formatDose({ kind: 'intervals', rounds: 2, workSec: 30, restSec: 15, perSide: true }),
    ).toBe('2 rounds each side: 30 s work, 15 s rest')
  })
})

describe('formatDose — circuit', () => {
  const parts = [
    {
      id: 'p1',
      name: 'Burpee',
      dose: { kind: 'sets', sets: 1, repsMin: 10, repsMax: 10, restSec: 0 },
    },
  ] as const

  it('renders rounds and the between-round rest', () => {
    expect(formatDose({ kind: 'circuit', rounds: 3, parts: [...parts], restSec: 60 })).toBe(
      '3 rounds, rest 60 s',
    )
  })

  it('omits a missing rest and uses the singular for one round', () => {
    expect(formatDose({ kind: 'circuit', rounds: 1, parts: [...parts] })).toBe('1 round')
  })

  it('adds each side after the rounds', () => {
    expect(
      formatDose({ kind: 'circuit', rounds: 2, parts: [...parts], restSec: 30, perSide: true }),
    ).toBe('2 rounds each side, rest 30 s')
  })
})

describe('formatItemCount', () => {
  it('pluralises the item count', () => {
    expect(formatItemCount(1)).toBe('1 item')
    expect(formatItemCount(6)).toBe('6 items')
  })
})

describe('summarizeSessionPlan', () => {
  it('lists the first three item names with an ellipsis when there are more', () => {
    expect(summarizeSessionPlan(ONE_ROUTE_PLAN)).toBe('4 items · Squat, Push-up, Row …')
  })

  it('uses the singular and no ellipsis for one item', () => {
    expect(summarizeSessionPlan(TWO_ROUTE_PLAN)).toBe('1 item · Squat')
  })

  it('summarises the requested route', () => {
    expect(summarizeSessionPlan(TWO_ROUTE_PLAN, 1)).toBe('2 items · Goblet squat, Deadlift')
  })

  it('falls back to the first route for an out-of-range index', () => {
    expect(summarizeSessionPlan(TWO_ROUTE_PLAN, 9)).toBe('1 item · Squat')
  })

  it('shows exactly three names with no ellipsis', () => {
    const plan: SessionPlan = {
      routes: [{ id: 'r', name: 'R', items: [item('a', 'A'), item('b', 'B'), item('c', 'C')] }],
    }
    expect(summarizeSessionPlan(plan)).toBe('3 items · A, B, C')
  })
})

function exercise(plan: SessionPlan, id = 'ex'): DetailBlock {
  return { id, kind: 'exercise', plan, shared: false }
}

const NOTE: DetailBlock = { id: 'n1', kind: 'note', text: 'Bring water', shared: false }

describe('resolveExerciseBlock', () => {
  it("returns the event's own exercise block", () => {
    expect(resolveExerciseBlock([exercise(ONE_ROUTE_PLAN)])).toEqual(exercise(ONE_ROUTE_PLAN))
  })

  it('finds the exercise block among other blocks', () => {
    expect(resolveExerciseBlock([NOTE, exercise(ONE_ROUTE_PLAN)])).toEqual(exercise(ONE_ROUTE_PLAN))
  })

  it('returns null for an event with no exercise block, reporting nothing', () => {
    expect(resolveExerciseBlock([])).toBeNull()
    expect(resolveExerciseBlock([NOTE])).toBeNull()
    expect(resolveExerciseBlock(null)).toBeNull()
    expect(resolveExerciseBlock(undefined)).toBeNull()
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it('reports an invalid event list as the event and treats it as absent', () => {
    expect(resolveExerciseBlock('garbage')).toBeNull()
    expect(reportMessage).toHaveBeenCalledOnce()
    expect(reportMessage).toHaveBeenCalledWith('Invalid details on event; ignoring them')
  })

  it('treats a list with a malformed exercise plan as invalid', () => {
    expect(resolveExerciseBlock([{ id: 'ex', kind: 'exercise', plan: { routes: [] } }])).toBeNull()
    expect(reportMessage).toHaveBeenCalledOnce()
  })

  it('still resolves a plan whose only flaw is a diagram, without that diagram', () => {
    const route = ONE_ROUTE_PLAN.routes[0]!
    const items = route.items.map((item, i) =>
      i === 0 ? { ...item, diagram: { shapes: [] } } : item,
    )
    const stored = [{ ...exercise(ONE_ROUTE_PLAN), plan: { routes: [{ ...route, items }] } }]
    expect(resolveExerciseBlock(stored)).toEqual(exercise(ONE_ROUTE_PLAN))
    expect(reportMessage).toHaveBeenCalledOnce()
    expect(reportMessage).toHaveBeenCalledWith(
      'Dropped an invalid diagram from stored details on event at [0].plan.routes[0].items[0].diagram',
    )
  })
})

describe('buildSessionSummaries', () => {
  const line = (plan: SessionPlan): string | undefined =>
    buildSessionSummaries([{ id: 'e1', details: [exercise(plan)] }]).e1
  const route = (...items: SessionPlan['routes'][number]['items']): SessionPlan => ({
    routes: [{ id: 'r', name: 'R', items }],
  })

  it("maps each event with its own exercise block to that block's exercises, names first", () => {
    const summaries = buildSessionSummaries([
      { id: 'e1', details: [exercise(ONE_ROUTE_PLAN)] },
      { id: 'e2', details: [NOTE, exercise(TWO_ROUTE_PLAN)] },
      { id: 'e3', details: [] },
      { id: 'e4', details: [NOTE] },
    ])
    expect(summaries).toEqual({
      e1: 'Squat, Push-up, Row +1 more',
      // The first route's, where a plan offers a choice.
      e2: 'Squat',
    })
  })

  it('counts nothing when three names say it all', () => {
    expect(line(route(item('a', 'Squat'), item('b', 'Push-up'), item('c', 'Row')))).toBe(
      'Squat, Push-up, Row',
    )
  })

  it('names what is in a round, not the round', () => {
    const dose = { kind: 'duration', minutes: 1 } as const
    const finisher: SessionPlan['routes'][number]['items'][number] = {
      id: 'f',
      name: 'Finisher',
      dose: {
        kind: 'circuit',
        rounds: 3,
        parts: [
          { id: 'p', name: 'Swing', dose },
          { id: 'q', name: 'Plank', dose },
          { id: 's', name: 'Jump rope', dose },
        ],
      },
      cues: [],
    }
    expect(line(route(finisher))).toBe('Swing, Plank, Jump rope')
    expect(line(route(item('a', 'Squat'), finisher))).toBe('Squat, Swing, Plank +1 more')
  })

  it('leaves no empty slot for a blank name, and does not count it', () => {
    const blank = item('b', '  ')
    expect(line(route(item('a', 'Squat '), blank, item('c', 'Row')))).toBe('Squat, Row')
    const four = ['Squat', 'Push-up', 'Row', 'Plank'].map((name) => item(name, name))
    expect(line(route(blank, ...four))).toBe('Squat, Push-up, Row +1 more')
  })

  it('keeps a long name whole, for the popover (the chip cuts it)', () => {
    const long = 'Single-leg Romanian deadlift with a slow three second lower'
    expect(line(route(item('a', long), item('b', 'Row')))).toBe(`${long}, Row`)
  })
})

describe('formatSessionWhen', () => {
  // Local-wall-clock constructors: the expected strings read the same in any zone.
  const start = new Date(2026, 10, 30, 17, 15)
  const end = new Date(2026, 10, 30, 18, 8)

  it('renders day and 24-hour range', () => {
    expect(formatSessionWhen(start, end, false, true)).toBe('Mon 30 Nov · 17:15–18:08')
  })

  it('renders a 12-hour range', () => {
    expect(formatSessionWhen(start, end, false, false)).toBe('Mon 30 Nov · 5:15 PM–6:08 PM')
  })

  it('renders morning and midnight hours in 12-hour form', () => {
    const morning = new Date(2026, 11, 1, 0, 5)
    const later = new Date(2026, 11, 1, 9, 0)
    expect(formatSessionWhen(morning, later, false, false)).toBe('Tue 1 Dec · 12:05 AM–9:00 AM')
  })

  it('names the end day when the session crosses midnight', () => {
    const lateStart = new Date(2026, 10, 30, 23, 0)
    const nextDay = new Date(2026, 11, 1, 0, 30)
    expect(formatSessionWhen(lateStart, nextDay, false, true)).toBe(
      'Mon 30 Nov · 23:00–Tue 1 Dec 0:30',
    )
  })

  it('renders an all-day session', () => {
    expect(formatSessionWhen(start, end, true, true)).toBe('Mon 30 Nov · All day')
  })

  it('renders the start alone when there is no end', () => {
    expect(formatSessionWhen(start, null, false, true)).toBe('Mon 30 Nov · 17:15')
  })
})

describe('sessionDurationMinutes', () => {
  const start = new Date('2026-11-30T17:15:00.000Z')

  it('returns the whole minutes between start and end', () => {
    expect(sessionDurationMinutes(start, new Date('2026-11-30T18:08:00.000Z'), false)).toBe(53)
  })

  it('rounds a partial minute', () => {
    expect(sessionDurationMinutes(start, new Date('2026-11-30T17:45:40.000Z'), false)).toBe(31)
  })

  it('is null for an all-day or unscheduled event', () => {
    expect(sessionDurationMinutes(start, new Date('2026-11-30T23:59:00.000Z'), true)).toBeNull()
    expect(sessionDurationMinutes(null, null, false)).toBeNull()
    expect(sessionDurationMinutes(start, null, false)).toBeNull()
  })
})
