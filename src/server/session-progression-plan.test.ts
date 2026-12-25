import { describe, expect, it } from 'vitest'
import {
  detailBlocksSchema,
  MAX_CHECKLIST_ITEMS,
  MAX_CHECKLIST_ITEM_LENGTH,
  MAX_DETAILS_CHARS,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import { PUSH_UP_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import type { DayVariant } from '@/lib/schemas/series-variants'
import type { CheckInResult, SessionItem } from '@/lib/schemas/session-plan'
import {
  planProgression,
  type PlannedProgression,
  type ProgressionSeries,
  type ProgressionSession,
} from './session-progression-plan'
import type { ProgressionInput } from './session-progression'

// What one check-in writes, worked out from the rows as read: no database here.
// The reads, the guards and the races are on a real Postgres in
// tests/integration/session-progression.pg.test.ts.

// The series runs Monday, Wednesday and Friday at 09:00 UTC, an hour long.
const WEDNESDAY = 3
const FRIDAY = 5
const MS_PER_DAY = 86_400_000
/** Monday 4 January 2027. */
const MONDAY_START = Date.UTC(2027, 0, 4, 9)
const HOUR_LATER = new Date(MONDAY_START + 3_600_000)
const SESSION = 'checked-in'

const dayStart = (day: number): Date => new Date(MONDAY_START + day * MS_PER_DAY)
const noon = (day: number): Date => new Date(dayStart(day).getTime() + 3 * 3_600_000)

function plank(holdSec: number, extra: Partial<SessionItem> = {}): SessionItem {
  return {
    id: 'plank',
    name: 'Plank',
    dose: { kind: 'hold', holds: 1, holdSec },
    cues: [],
    ...extra,
  }
}

function run(minutes: number): SessionItem {
  return { id: 'run', name: 'Run', dose: { kind: 'duration', minutes }, cues: [] }
}

function pushUp(extra: Partial<SessionItem> = {}): SessionItem {
  const dose = { kind: 'sets', sets: 1, repsMin: 8, repsMax: 10, restSec: 60 } as const
  return { id: 'push', name: 'Push-up', dose, cues: ['Old cue'], ...extra }
}

/** An item a person set by hand. */
const byHand = (item: SessionItem): SessionItem => ({ ...item, edited: true }) as SessionItem

const NOTE: DetailBlock = { id: 'n', kind: 'note', text: 'Invented note', shared: false }

/** A main route of `items`, and another route holding `other`. */
function twoRoutes(items: readonly SessionItem[], other: SessionItem): DetailBlock[] {
  const routes = [
    { id: 'main', name: 'Main', items: [...items] },
    { id: 'other', name: 'Other', items: [other] },
  ]
  return [NOTE, { id: 'ex', kind: 'exercise', shared: false, plan: { routes } } as DetailBlock]
}

const planOf = (...items: readonly SessionItem[]): DetailBlock[] => twoRoutes(items, plank(30))

const held = (holdSec: number): CheckInResult => ({
  itemId: 'plank',
  status: 'done',
  actual: { kind: 'hold', holdSec: [holdSec] },
})
const ran = (minutes: number): CheckInResult => ({
  itemId: 'run',
  status: 'done',
  actual: { kind: 'duration', minutes },
})
const PUSHED: CheckInResult = {
  itemId: 'push',
  status: 'done',
  actual: { kind: 'sets', reps: [10] },
}
const SKIPPED: CheckInResult = { itemId: 'plank', status: 'skipped' }

function session(
  id: string,
  day: number,
  details: unknown,
  extra: Partial<ProgressionSession> = {},
): ProgressionSession {
  return { id, startAt: dayStart(day), status: 'pending', details, checkIn: null, ...extra }
}

/** A session that holds a check-in of its own. */
function checkedIn(
  day: number,
  details: DetailBlock[],
  results: unknown,
  routeId: string | null = 'main',
): ProgressionSession {
  return session(`done-${day}`, day, details, { checkIn: { routeId, results } })
}

interface World {
  readonly input?: Partial<ProgressionInput>
  readonly series?: Partial<ProgressionSeries>
  readonly sessions?: readonly ProgressionSession[]
}

function played({ input, series, sessions = [] }: World): PlannedProgression {
  const own = input?.details ?? planOf(plank(30))
  return planProgression(
    {
      userId: 'user-1',
      eventId: SESSION,
      seriesId: 'series-1',
      startAt: dayStart(0),
      details: own,
      routeId: 'main',
      results: [held(30)],
      previous: null,
      now: HOUR_LATER,
      ...input,
    },
    {
      timeZone: 'UTC',
      weekdays: [1, WEDNESDAY, FRIDAY],
      startMinutes: 540,
      durationMin: 60,
      details: own,
      dayVariants: [],
      slots: [],
      ...series,
    },
    sessions,
  )
}

/** The new details of each session to write, by its id. */
const written = (planned: PlannedProgression): Record<string, unknown> =>
  Object.fromEntries(planned.sessions.map(({ id, details }) => [id, details]))

const friday = (...items: readonly SessionItem[]): DayVariant => ({
  weekday: FRIDAY,
  details: planOf(...items),
})

function expectSeriesKept(planned: PlannedProgression, series: Partial<ProgressionSeries>): void {
  expect(planned).toMatchObject({ seriesChanged: false, ...series })
}

describe('planProgression', () => {
  it('moves the track and every pending session after now, and says what it read', () => {
    const planned = played({
      sessions: [
        session('next', 2, planOf(plank(30))),
        session('completed', 2, planOf(plank(30)), { status: 'completed' }),
        session('begun', 0.01, planOf(plank(30))),
        session('before', -3, planOf(plank(30))),
        checkedIn(4, planOf(plank(30)), []),
      ],
    })

    expect(planned.seriesChanged).toBe(true)
    expect(planned.details).toEqual(planOf(plank(33)))
    expect(planned.dayVariants).toEqual([])
    expect(planned.sessions).toEqual([
      { id: 'next', stored: planOf(plank(30)), details: planOf(plank(33)) },
    ])
  })

  it('plans nothing when nothing was recorded, now or before', () => {
    const behind = [session('next', 2, planOf(plank(20)))]
    const planned = played({ input: { results: [SKIPPED] }, sessions: behind })
    expectSeriesKept(planned, { details: planOf(plank(30)) })
    expect(planned.sessions).toEqual([])
  })

  it('leaves an item skipped beside one that was met', () => {
    const details = planOf(plank(30), run(20))
    // One step from this session's, so only a result could move it.
    const planned = played({ input: { details }, series: { details: planOf(plank(30), run(22)) } })
    expect(planned.details).toEqual(planOf(plank(33), run(22)))
  })

  it('leaves a session without a plan, on its slot and off it', () => {
    const sessions = [session('bare', 2, [NOTE]), session('bare-at-noon', 1, [NOTE])]
    const planned = played({ sessions })
    expect(planned.details).toEqual(planOf(plank(33)))
    expect(planned.sessions).toEqual([])
  })

  it('brings a session behind up to its plan when the plan itself does not move', () => {
    const planned = played({
      input: { results: [held(28)] },
      sessions: [
        session('behind', 2, planOf(plank(20), run(10))),
        session('level', 4, planOf(plank(30))),
      ],
    })
    expectSeriesKept(planned, { details: planOf(plank(30)) })
    expect(written(planned)).toEqual({ behind: planOf(plank(30), run(10)) })
  })

  it('leaves a list no schema reads as it is, on a session and on the series', () => {
    const sessions = [session('broken', 2, 'broken'), session('no-plan', 2, [NOTE])]
    expect(written(played({ sessions }))).toEqual({})
    for (const details of ['broken', [NOTE]]) {
      const planned = played({
        series: { details },
        sessions: [session('next', 2, planOf(plank(30)))],
      })
      expectSeriesKept(planned, { details })
      expect(planned.sessions).toEqual([])
    }
  })

  it('writes a new move whole, and the old one back when it is taken back', () => {
    const own = planOf(pushUp({ diagram: PUSH_UP_DIAGRAM }))
    const up = played({ input: { details: own, results: [PUSHED] } })
    expect(up.details).toMatchObject([
      NOTE,
      { plan: { routes: [{ items: [{ variant: 'Close-grip push-up' }] }, {}] } },
    ])

    const back = played({
      input: {
        details: own,
        results: [{ ...PUSHED, status: 'skipped' }],
        previous: { routeId: 'main', results: [PUSHED] },
      },
      series: { details: up.details },
    })
    expect(back).toMatchObject({ seriesChanged: true, details: own })
  })

  it('moves nothing on a route the session does not have', () => {
    const planned = played({ input: { routeId: 'gone' } })
    expectSeriesKept(planned, { details: planOf(plank(30)) })
  })

  it('takes a step back on the route an earlier save was on', () => {
    const planned = played({
      input: {
        routeId: 'other',
        previous: { routeId: 'main', results: [held(30)] },
      },
      series: { details: planOf(plank(33)) },
    })
    expect(planned.details).toEqual(twoRoutes([plank(30)], plank(33)))
  })

  it('leaves the step of another check-in when this one holds no amounts', () => {
    const planned = played({
      input: { results: [{ itemId: 'plank', status: 'done' }] },
      series: { details: planOf(plank(33)) },
      sessions: [session('next', 2, planOf(plank(33)))],
    })
    expectSeriesKept(planned, { details: planOf(plank(33)) })
    expect(planned.sessions).toEqual([])
  })

  it('takes back its own step when it is corrected to no amounts', () => {
    const planned = played({
      input: {
        results: [{ itemId: 'plank', status: 'done' }],
        previous: { routeId: 'main', results: [held(30)] },
      },
      series: { details: planOf(plank(33)) },
    })
    expect(planned).toMatchObject({ seriesChanged: true, details: planOf(plank(30)) })
  })

  it('ignores an earlier save that names no route', () => {
    const planned = played({ input: { previous: { routeId: null, results: [held(30)] } } })
    expect(planned.details).toEqual(planOf(plank(33)))
  })
})

describe('the track of a session', () => {
  it('is its weekday’s own plan, and an equal plan of another day does not move', () => {
    const own = { weekday: WEDNESDAY, details: planOf(plank(30)) }
    const planned = played({
      input: { startAt: dayStart(2), now: dayStart(3) },
      series: { dayVariants: [own, friday(plank(30))] },
      sessions: [
        session('friday', 4, planOf(plank(30))),
        session('monday', 7, planOf(plank(30))),
        session('wednesday', 9, planOf(plank(30))),
      ],
    })
    expect(planned.details).toEqual(planOf(plank(30)))
    expect(planned.dayVariants).toEqual([{ ...own, details: planOf(plank(33)) }, friday(plank(30))])
    expect(written(planned)).toEqual({ wednesday: planOf(plank(33)) })
  })

  it('is the series’ own on a weekday whose variant has no plan', () => {
    const titled = { weekday: 1, title: 'Long gym' }
    const planned = played({ series: { dayVariants: [titled] } })
    expect(planned).toMatchObject({ details: planOf(plank(33)), dayVariants: [titled] })
  })

  it('stays its weekday’s when the plan has gone one step on and another day’s is equal', () => {
    // Monday was met: its plan is at 33. Friday's own plan happens to be the old 30.
    const planned = played({
      input: { results: [held(10)], previous: { routeId: 'main', results: [held(30)] } },
      series: { details: planOf(plank(33)), dayVariants: [friday(plank(30))] },
    })
    expect(planned.details).toEqual(planOf(plank(27)))
    expect(planned.dayVariants).toEqual([friday(plank(30))])
  })

  it('reads the weekday in the zone of the series, UTC when it has none', () => {
    const series = { details: planOf(plank(30)), dayVariants: [friday(plank(30))] }
    // Thursday 20:00 in UTC is Friday 09:00 in Auckland.
    const input = { startAt: new Date(Date.UTC(2027, 0, 7, 20)), now: dayStart(5) }
    const auckland = played({ input, series: { ...series, timeZone: 'Pacific/Auckland' } })
    expect(auckland.dayVariants).toEqual([friday(plank(33))])
    // In UTC it is a day the series does not run, until it has that slot.
    expectSeriesKept(played({ input, series: { ...series, timeZone: null } }), series)
    const thursday = { ...friday(plank(30)), weekday: FRIDAY - 1 }
    const inUtc = {
      ...series,
      timeZone: null,
      weekdays: [FRIDAY - 1],
      startMinutes: 20 * 60,
      dayVariants: [thursday],
    }
    expect(played({ input, series: inUtc }).dayVariants).toEqual([
      { ...thursday, details: planOf(plank(33)) },
    ])
  })
})

// The row does not say which slot it was dragged from.
describe('a series several times a day', () => {
  const evening = { slot: 1, startMinutes: 18 * 60, durationMin: 60 }
  const at18 = (day: number): Date => new Date(dayStart(day).getTime() + 9 * 3_600_000)
  const morningPlan = { weekday: 1, details: planOf(plank(30)) }
  const eveningPlan = { weekday: 1, slot: 1, details: planOf(plank(30)) }

  it('moves the plan of the time checked in alone, not the other one of that weekday', () => {
    const planned = played({
      series: { slots: [evening], dayVariants: [morningPlan, eveningPlan] },
      sessions: [
        session('morning', 7, planOf(plank(30))),
        session('evening', 7, planOf(plank(30)), { startAt: at18(7) }),
      ],
    })
    expect(planned.details).toEqual(planOf(plank(30)))
    expect(planned.dayVariants).toEqual([
      { ...morningPlan, details: planOf(plank(33)) },
      eveningPlan,
    ])
    expect(written(planned)).toEqual({ morning: planOf(plank(33)) })
  })

  it('finds the plan of an extra time by that time, whatever the order they are stored in', () => {
    const planned = played({
      input: { startAt: at18(0), now: dayStart(1) },
      series: { slots: [evening], dayVariants: [morningPlan, eveningPlan] },
      sessions: [
        session('morning', 7, planOf(plank(30))),
        session('evening', 7, planOf(plank(30)), { startAt: at18(7) }),
      ],
    })
    expect(planned.dayVariants).toEqual([
      morningPlan,
      { ...eveningPlan, details: planOf(plank(33)) },
    ])
    expect(written(planned)).toEqual({ evening: planOf(plank(33)) })
  })

  it('follows the series’ own plan at a time with none of its own', () => {
    const planned = played({
      input: { startAt: at18(0), now: dayStart(1) },
      series: { slots: [evening], dayVariants: [morningPlan] },
      sessions: [session('evening', 7, planOf(plank(30)), { startAt: at18(7) })],
    })
    expect(planned.details).toEqual(planOf(plank(33)))
    expect(planned.dayVariants).toEqual([morningPlan])
    expect(written(planned)).toEqual({ evening: planOf(plank(33)) })
  })

  it('has no plan at a time that does not run on that weekday', () => {
    const planned = played({
      input: { startAt: at18(0), now: dayStart(1) },
      series: { slots: [{ ...evening, weekdays: [FRIDAY] }], dayVariants: [morningPlan] },
    })
    expect(planned.seriesChanged).toBe(false)
  })

  it('has to fit the shortest time that shares the plan', () => {
    const own = planOf(run(20))
    const input = { details: own, results: [ran(20)] }
    const fits = played({ input, series: { slots: [evening] } })
    expect(fits.seriesChanged).toBe(true)
    const short = played({ input, series: { slots: [{ ...evening, durationMin: 20 }] } })
    expect(short.seriesChanged).toBe(false)
  })

  it('has to fit its own length at an extra time with a plan of its own', () => {
    const own = planOf(run(20))
    const planned = played({
      input: { startAt: at18(0), now: dayStart(1), details: own, results: [ran(20)] },
      series: {
        slots: [{ ...evening, durationMin: 20 }],
        dayVariants: [{ ...eveningPlan, details: own }],
      },
    })
    expect(planned.seriesChanged).toBe(false)
  })
})

describe('a session dragged off its slot, in a series with several plans', () => {
  const before = (...results: CheckInResult[]) => ({ routeId: 'main', results })
  const FREE_DAY = { startAt: dayStart(3), now: dayStart(3.5) }
  const NOON = { startAt: noon(2), now: dayStart(3) }

  it('moves no plan, not even the only one that equals it', () => {
    for (const when of [FREE_DAY, NOON]) {
      for (const [base, own] of [
        [30, 90],
        [90, 30],
        [30, 30],
      ] as const) {
        const series = { details: planOf(plank(base)), dayVariants: [friday(plank(own))] }
        const input = { ...when, details: planOf(plank(30)) }
        expectSeriesKept(played({ input, series }), series)
      }
    }
  })

  it('takes no step back when it is corrected, wherever the plans stand', () => {
    const previous = before(held(30))
    for (const [base, own] of [
      [33, 90],
      [36, 33],
    ] as const) {
      const series = { details: planOf(plank(base)), dayVariants: [friday(plank(own))] }
      const input = { ...FREE_DAY, details: planOf(plank(30)), results: [held(10)], previous }
      expectSeriesKept(played({ input, series }), series)
    }
  })

  it('stays as it is while it waits, even with a plan equal to it', () => {
    const planned = played({
      series: { dayVariants: [friday(plank(33))] },
      sessions: [
        session('free-day', 3, planOf(plank(30))),
        session('at-noon', 4, planOf(plank(30)), { startAt: noon(4) }),
        session('monday', 7, planOf(plank(30))),
      ],
    })
    expect(written(planned)).toEqual({ monday: planOf(plank(33)) })
  })

  it('moves and follows the plan as any other when the series has only one', () => {
    const planned = played({
      input: FREE_DAY,
      series: { dayVariants: [{ weekday: FRIDAY, title: 'Long gym' }] },
      sessions: [session('at-noon', 4, planOf(plank(30)), { startAt: noon(4) })],
    })
    expect(planned.details).toEqual(planOf(plank(33)))
    expect(written(planned)).toEqual({ 'at-noon': planOf(plank(33)) })
  })

  it('still counts in the week of every plan it can belong to', () => {
    // Monday's session, held at noon, was met: 30 went to 33. Friday's plan is at 30 too.
    const series = { details: planOf(plank(33)), dayVariants: [friday(plank(30))] }
    const wednesday = {
      startAt: dayStart(2),
      now: dayStart(3),
      details: planOf(plank(33)),
      results: [held(33)],
    }
    const done = (startAt: Date): ProgressionSession => ({
      ...checkedIn(0, planOf(plank(30)), [held(30)]),
      startAt,
    })
    expectSeriesKept(played({ input: wednesday, series, sessions: [done(noon(0))] }), series)
    const alone = played({ input: wednesday, series })
    expect(alone.details).toEqual(planOf(plank(36)))
  })

  it('counts item by item, so a second save finds the same week as the first', () => {
    // Held at noon on Monday: the plank a step behind this one, the run a step ahead.
    const monday = { ...checkedIn(0, planOf(plank(27), run(22)), [held(27)]), startAt: noon(0) }
    const input = {
      startAt: dayStart(2),
      now: dayStart(3),
      details: planOf(plank(30), run(20)),
      results: [held(30), ran(5)],
    }
    const sessions = [monday]
    const dayVariants = [friday(plank(90), run(5))]
    const saved = played({ input, series: { details: input.details, dayVariants }, sessions })
    expect(saved.details).toEqual(planOf(plank(30), run(18)))
    const previous = before(...input.results)
    const series = { details: planOf(plank(30), run(18)), dayVariants }
    expectSeriesKept(played({ input: { ...input, previous }, series, sessions }), series)
  })

  it('stops an older check-in on the items a dragged one recorded since', () => {
    const noonWednesday = {
      ...checkedIn(2, planOf(plank(33), run(60)), [held(33), ran(60)]),
      startAt: noon(2),
    }
    const planned = played({
      input: { details: planOf(plank(30), run(20)), results: [held(10), ran(20)] },
      series: { dayVariants: [friday(plank(90), run(60))] },
      sessions: [noonWednesday],
    })
    expect(planned.details).toEqual(planOf(plank(30), run(22)))
  })
})

describe('what a person set by hand', () => {
  it('on the checked-in session never reaches the series', () => {
    const planned = played({
      input: { details: planOf(byHand(plank(33))), results: [held(33)] },
      series: { details: planOf(plank(30)) },
      sessions: [session('next', 2, planOf(plank(30)))],
    })
    expectSeriesKept(planned, { details: planOf(plank(30)) })
    expect(planned.sessions).toEqual([])
  })

  it('on the checked-in session alone, an item the series does not have, stays there', () => {
    const planned = played({
      input: { details: planOf(plank(30), byHand(run(20))), results: [held(30), ran(20)] },
      series: { details: planOf(plank(30)) },
    })
    expect(planned.details).toEqual(planOf(plank(33)))
  })

  it('on an upcoming session stays, beside the items that move', () => {
    const own = planOf(byHand(plank(30)), run(10))
    const planned = played({
      input: { details: planOf(plank(30), run(10)), results: [held(30), ran(10)] },
      sessions: [session('next', 2, own)],
    })
    expect(written(planned)).toEqual({ next: planOf(byHand(plank(30)), run(11)) })
  })

  it('on the series stands until a session done on it moves it, and loses the mark then', () => {
    const series = { details: planOf(byHand(plank(45))) }
    const next = [session('next', 2, planOf(plank(30)))]
    const old = played({ series, sessions: next })
    expectSeriesKept(old, series)
    expect(written(old)).toEqual({ next: planOf(plank(45)) })

    const done = played({
      input: { details: planOf(plank(45)), results: [held(45)] },
      series,
    })
    expect(done.details).toEqual(planOf(plank(49)))
  })

  it('on the series after this check-in moved it stays, equal or not', () => {
    const previous = { routeId: 'main', results: [held(30)] }
    for (const holdSec of [30, 45]) {
      const series = { details: planOf(byHand(plank(holdSec))) }
      expectSeriesKept(played({ input: { previous }, series }), series)
    }
  })

  it('on the series moves by a check-in corrected after one that left it there', () => {
    const planned = played({
      input: { previous: { routeId: 'main', results: [held(25)] } },
      series: { details: planOf(byHand(plank(30))) },
    })
    expect(planned.details).toEqual(planOf(plank(33)))
  })
})

describe('a plan that is not the one checked in', () => {
  it('is left alone when it is more than a step away', () => {
    for (const template of [plank(36), plank(30, { name: 'Side plank' }), run(10)]) {
      const series = { details: planOf(template) }
      expectSeriesKept(played({ series }), series)
    }
  })

  it('moves when it is one step away: a session logged late', () => {
    const planned = played({
      input: { results: [held(10)] },
      series: { details: planOf(plank(33)) },
    })
    expect(planned.details).toEqual(planOf(plank(27)))
  })
})

describe('a later check-in', () => {
  const later = (
    details: DetailBlock[],
    results: unknown,
    routeId: string | null = 'main',
    day = 2,
  ) =>
    played({
      input: { details: planOf(plank(30), run(10)), results: [held(30), ran(10)] },
      series: { dayVariants: [friday(plank(20), run(10))] },
      sessions: [checkedIn(day, details, results, routeId)],
    }).details

  it('stops the items it recorded, and only those', () => {
    const own = planOf(plank(30), run(10))
    expect(later(own, [held(30)])).toEqual(planOf(plank(30), run(11)))
    expect(later(own, [held(30), ran(10)])).toEqual(own)
  })

  it.each<[string, DetailBlock[], unknown, string | null, number?]>([
    ['that skipped the item', planOf(plank(30), run(10)), [SKIPPED], 'main'],
    ['on another route', planOf(plank(30), run(10)), [held(30)], 'other'],
    ['of the whole event', planOf(plank(30), run(10)), [held(30)], null],
    ['whose results do not read', planOf(plank(30), run(10)), 'broken', 'main'],
    ['on an item changed by hand', planOf(byHand(plank(50)), run(10)), [held(50)], 'main'],
    ['of another track', planOf(plank(20), run(10)), [held(20)], 'main', 4],
  ])('%s stops nothing', (_name, details, results, routeId, day) => {
    expect(later(details, results, routeId, day)).toEqual(planOf(plank(33), run(11)))
  })
})

describe('the week before', () => {
  const heldBack = (before: ProgressionSession, dayVariants: readonly DayVariant[] = []) =>
    played({
      input: { details: planOf(plank(33)), results: [held(33)] },
      series: { dayVariants },
      sessions: [before],
    }).details

  it('is the seven local dates ending on the session’s', () => {
    // Tuesday 00:00 is the first minute of the seven dates.
    const tuesday = new Date(Date.UTC(2026, 11, 29))
    const mondayEnd = new Date(tuesday.getTime() - 1)
    const row = (startAt: Date) => session('before', 0, planOf(plank(30)), { startAt })
    expect(heldBack(row(tuesday))).toEqual(planOf(plank(33)))
    expect(heldBack(row(mondayEnd))).toEqual(planOf(plank(36)))
  })

  it('leaves out items set by hand, other tracks and sessions without the item', () => {
    const free = planOf(plank(36))
    expect(heldBack(session('b', -3, planOf(plank(30))))).toEqual(planOf(plank(33)))
    expect(heldBack(session('b', -3, planOf(byHand(plank(30)))))).toEqual(free)
    expect(heldBack(session('b', -3, planOf(plank(20))), [friday(plank(20))])).toEqual(free)
    expect(heldBack(session('b', -3, planOf(run(10))))).toEqual(free)
  })
})

describe('the length of the event', () => {
  const RUNS = { details: planOf(run(28)), results: [ran(28)] }

  it('stops the plan where the work fills it', () => {
    expect(played({ input: RUNS, series: { durationMin: 30 } }).details).toEqual(planOf(run(30)))
    expect(played({ input: RUNS, series: { durationMin: 29 } }).details).toEqual(planOf(run(28)))
  })

  it('is the weekday’s own when the track has one', () => {
    const input = { ...RUNS, startAt: dayStart(4), now: dayStart(5) }
    const longer = { ...friday(run(28)), durationMin: 30 }
    const planned = played({ input, series: { durationMin: 20, dayVariants: [longer] } })
    expect(planned.dayVariants).toEqual([{ ...longer, details: planOf(run(30)) }])
    const plain = played({ input, series: { durationMin: 20, dayVariants: [friday(run(28))] } })
    expectSeriesKept(plain, { dayVariants: [friday(run(28))] })
  })

  it('is the shortest of the days that share the plan, whichever day is checked in', () => {
    const shares = (weekday: number, durationMin: number): DayVariant => ({ weekday, durationMin })
    const onFriday = { ...RUNS, startAt: dayStart(4), now: dayStart(5) }
    const planned = (input: Partial<ProgressionInput>, dayVariants: DayVariant[]): unknown =>
      played({ input, series: { durationMin: 28, dayVariants } }).details

    const longFriday = [shares(FRIDAY, 90)]
    expect(planned(onFriday, longFriday)).toEqual(planOf(run(28)))
    const allLonger = [shares(1, 30), shares(WEDNESDAY, 40), shares(FRIDAY, 90)]
    for (const input of [RUNS, onFriday]) {
      expect(planned(input, allLonger)).toEqual(planOf(run(30)))
    }
  })

  it('leaves out a short day with its own plan, and one the series does not run', () => {
    const shortFriday = { ...friday(run(5)), durationMin: 10 }
    const shortSunday = { weekday: 0, durationMin: 10 }
    const series = { durationMin: 30, dayVariants: [shortFriday, shortSunday] }
    expect(played({ input: RUNS, series }).details).toEqual(planOf(run(30)))
  })

  it('counts a shorter day of a series that runs every day', () => {
    const series = { durationMin: 30, dayVariants: [{ weekday: 0, durationMin: 28 }] }
    for (const weekdays of [null, []]) {
      expectSeriesKept(played({ input: RUNS, series: { ...series, weekdays } }), {
        dayVariants: series.dayVariants,
        details: RUNS.details,
      })
    }
  })

  it('is held by the plan that grows, not by the session it is logged on', () => {
    // 28 and 30 seconds fit half an hour; the plan has since taken the run to 29.
    const input = { details: planOf(run(28), plank(30)), results: [held(30)] }
    const series = { durationMin: 30, details: planOf(run(29.5), plank(30)) }
    expectSeriesKept(played({ input, series }), { details: series.details, dayVariants: [] })
  })

  it('leaves room for a step up that a step down in the same check-in makes', () => {
    const input = {
      details: planOf(plank(30), run(20)),
      results: [held(30), ran(5)],
    }
    const series = { durationMin: 21, details: planOf(plank(30), run(20.5)) }
    expect(played({ input, series }).details).toEqual(planOf(plank(33), run(18)))
  })

  it('leaves a step it once had room for when the check-in is saved again', () => {
    // The run was made longer by hand since, and fills the event.
    const details = planOf(byHand(run(30)), plank(33))
    const input = {
      details: planOf(run(20), plank(30)),
      results: [held(30)],
      previous: { routeId: 'main', results: [held(30)] },
    }
    expectSeriesKept(played({ input, series: { durationMin: 30, details } }), { details })
  })

  it('never stops a step from being taken back', () => {
    const input = {
      details: planOf(run(20)),
      results: [{ itemId: 'run', status: 'skipped' } as const],
      previous: { routeId: 'main', results: [ran(5)] },
    }
    const planned = played({ input, series: { durationMin: 10, details: planOf(run(18)) } })
    expect(planned.details).toEqual(planOf(run(20)))
  })

  it('leaves a corrected check-in where saving it right the first time would', () => {
    const details = planOf(plank(30), run(20))
    for (const durationMin of [20, 21, 22, 23, 60]) {
      for (const first of [5, 15, 20]) {
        for (const then of [5, 15, 20]) {
          const input = { details, results: [held(30), ran(then)] }
          const direct = played({ input, series: { durationMin } })
          const wrong = played({
            input: { ...input, results: [held(30), ran(first)] },
            series: { durationMin },
          })
          const corrected = played({
            input: { ...input, previous: { routeId: 'main', results: [held(30), ran(first)] } },
            series: { durationMin, details: wrong.details },
          })
          expect(corrected.details).toEqual(direct.details)
        }
      }
    }
  })

  it('counts an item set by hand for one day as the series plans it', () => {
    const planned = played({
      input: { details: planOf(byHand(run(60)), plank(30)), results: [held(30)] },
      series: { durationMin: 30, details: planOf(run(28), plank(30)) },
    })
    expect(planned.details).toEqual(planOf(run(28), plank(33)))
  })
})

/** `base` with checklists up to a few characters under the size cap. */
function nearSizeCap(base: DetailBlock[]): DetailBlock[] {
  const list = [...base]
  const room = (): number => MAX_DETAILS_CHARS - JSON.stringify(list).length
  const OVERHEAD = 120
  for (let b = 0; room() > OVERHEAD; b++) {
    const items: { id: string; text: string; done: boolean }[] = []
    list.push({ id: `pad-${b}`, kind: 'checklist', label: 'Pad', shared: false, items })
    while (items.length < MAX_CHECKLIST_ITEMS && room() > OVERHEAD) {
      const length = Math.min(MAX_CHECKLIST_ITEM_LENGTH, room() - OVERHEAD / 2)
      items.push({ id: `i${items.length}`, text: 'x'.repeat(length), done: false })
    }
  }
  return list
}

describe('a list at its size cap', () => {
  const own = planOf(pushUp())
  const full = nearSizeCap(own)
  const input = { details: own, results: [PUSHED] }

  it('stays on a session while the series and the others move', () => {
    expect(detailBlocksSchema.safeParse(full).success).toBe(true)
    const planned = played({
      input,
      sessions: [session('full', 2, full), session('other', 4, own)],
    })
    expect(planned.seriesChanged).toBe(true)
    expect(Object.keys(written(planned))).toEqual(['other'])
  })

  it('stays on the series, and the sessions stay with it', () => {
    const planned = played({
      input,
      series: { details: full },
      sessions: [session('next', 2, own)],
    })
    expectSeriesKept(planned, { details: full })
    expect(planned.sessions).toEqual([])
  })
})

describe('a session holding a plan of its own', () => {
  it('keeps the record of it through a check-in that moves it', () => {
    const own = planOf(plank(30), run(10)).map((block) =>
      block.kind === 'exercise' ? { ...block, ownPlan: true as const } : block,
    )
    const planned = played({
      input: { details: planOf(plank(30), run(10)), results: [held(30), ran(10)] },
      sessions: [session('next', 2, own)],
    })

    expect(written(planned).next).toContainEqual(expect.objectContaining({ ownPlan: true }))
  })
})
