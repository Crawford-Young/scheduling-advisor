import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { EDITED_PLANS_ERROR } from '@/lib/edited-plans'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionPairing, StoredSession } from '@/lib/series-match'
import { carryEditedPlans, reachingOwnPlans } from './edited-plans'

// Which plans count as edited and where each goes. The statements themselves,
// and the batch guard, run in real Postgres
// (tests/integration/series-replaced.pg.test.ts).

// Each awaited select takes the next queued rows.
const queued = vi.hoisted(() => [] as unknown[][])

vi.mock('@/db', () => {
  const chain = (): unknown => {
    const query: Record<string, unknown> = {
      then: (resolve: (rows: unknown) => void) => resolve(queued.shift()),
      as: () => ({ changed: null }),
    }
    for (const method of ['from', 'where', 'orderBy', 'for']) query[method] = () => query
    return query
  }
  return { db: { select: chain } }
})

interface Item {
  readonly id: string
  readonly name?: string
  readonly edited?: true
}

function exercise(items: readonly Item[], shared = false, id = 'ex'): DetailBlock {
  return {
    id,
    kind: 'exercise',
    shared,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: items.map(({ name = 'Plank', ...item }) => ({
            name,
            dose: { kind: 'hold', holds: 3, holdSec: 30 },
            cues: [],
            ...item,
          })),
        },
      ],
    },
  }
}

const NOTE: DetailBlock = { id: 'n1', kind: 'note', text: 'Mat', shared: false }
const SERIES_PLAN = [exercise([{ id: 'a' }, { id: 'b' }])]
const BY_HAND_ITEM: Item = { id: 'a', name: 'By hand', edited: true }
const BY_HAND = [exercise([BY_HAND_ITEM, { id: 'b' }])]

const at = (day: number, hour = 9): Date => new Date(Date.UTC(2026, 0, day, hour))

// When the rows below start, as the answer names it.
const START_6 = '2026-01-06T09:00:00.000Z'
const START_8 = '2026-01-08T09:00:00.000Z'

function row(id: string, day: number, details: unknown, seriesSlot = 0) {
  const times = { startAt: at(day), endAt: at(day, 10), allDay: false }
  return { id, title: `Session ${id}`, ...times, details, seriesSlot, stamp: id, parts: {} }
}

function planned(day: number, details?: DetailBlock[], seriesSlot = 0) {
  return {
    userId: 'u',
    title: 'Core',
    startAt: at(day, 18),
    seriesSlot,
    details,
  }
}

function carry(
  rows: ReturnType<typeof planned>[],
  agreed?: readonly string[],
  series: object = {},
  pairing?: SessionPairing,
) {
  return carryEditedPlans({
    current: {
      id: 'ser',
      userId: 'u',
      timeZone: 'UTC',
      details: SERIES_PLAN,
      dayVariants: [],
      slots: [],
      // No row the helper makes stands on this rule.
      freq: 'daily',
      weekdays: null,
      startMinutes: 0,
      durationMin: 60,
      ...series,
    } as never,
    planned: rows,
    goes: sql`true`,
    removable: sql`true`,
    agreed,
    pairing,
  })
}

async function carried(...args: Parameters<typeof carry>) {
  const result = await carry(...args)
  if ('refusal' in result) throw new Error('refused')
  return result
}

beforeEach(() => {
  vi.resetAllMocks()
  queued.length = 0
})

describe('carryEditedPlans', () => {
  it.each([
    ['no row goes', []],
    ['no row has a plan', [row('1', 6, [NOTE]), row('2', 8, null)]],
  ])('leaves the planned rows alone, still comparing under lock, when %s', async (_, read) => {
    queued.push(read)
    const rows = [planned(6)]

    const result = await carried(rows)

    expect(result.rows).toEqual(rows)
    expect(result.held).toHaveLength(1)
  })

  it('gives the row of the same day the edited plan, holding the read', async () => {
    queued.push([row('1', 6, BY_HAND), row('2', 8, SERIES_PLAN)], [])

    const result = await carried([planned(6, [NOTE, ...SERIES_PLAN]), planned(8, SERIES_PLAN)])

    expect(result.rows.map((next) => next.details)).toEqual([[NOTE, ...BY_HAND], SERIES_PLAN])
    expect(result.held).toHaveLength(1)
  })

  it('puts the plan in a row planned with none, not shared', async () => {
    queued.push([row('1', 6, [exercise([{ id: 'a', edited: true, name: 'Mine' }], true)])])

    const result = await carried([planned(6)])

    expect(result.rows[0]!.details).toEqual([exercise([{ id: 'a', edited: true, name: 'Mine' }])])
  })

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
  ])('shared %s onto a planned block shared %s comes out %s', async (own, next, shared) => {
    queued.push([row('1', 6, [exercise([{ id: 'a', name: 'Mine', edited: true }], own)])])

    const result = await carried([planned(6, [exercise([{ id: 'a' }], next)])])

    expect(result.rows[0]!.details![0]!.shared).toBe(shared)
  })

  it('takes a marked item the series itself holds for no edit', async () => {
    const same = [exercise([{ id: 'a', edited: true }, { id: 'b' }])]
    queued.push([row('1', 6, same)])
    const rows = [planned(8, SERIES_PLAN)]

    expect((await carried(rows)).rows).toEqual(rows)
  })

  // Jan 6 2026 is a Tuesday: weekday 2.
  it('compares a marked item with the row’s own weekday plan alone', async () => {
    const dayVariants = [{ weekday: 2, details: BY_HAND }]
    queued.push([row('1', 6, BY_HAND)])
    const onIt = [planned(8, SERIES_PLAN)]
    expect((await carried(onIt, undefined, { dayVariants })).rows).toEqual(onIt)

    queued.push([row('1', 6, BY_HAND)])
    const elsewhere = [{ weekday: 4, details: BY_HAND }]
    const result = await carried([planned(6, SERIES_PLAN)], undefined, {
      dayVariants: elsewhere,
    })
    expect(result.rows[0]!.details).toEqual(BY_HAND)
  })

  it('takes a weekday entry with no plan of its own for the series’ plan', async () => {
    const same = [exercise([{ id: 'a', edited: true }, { id: 'b' }])]
    queued.push([row('1', 6, same)])
    const rows = [planned(8, SERIES_PLAN)]

    const result = await carried(rows, undefined, { dayVariants: [{ weekday: 2 }] })

    expect(result.rows).toEqual(rows)
  })

  it('counts a row recorded as holding its own plan, whatever its items say', async () => {
    const cut = [{ ...exercise([{ id: 'a' }]), ownPlan: true } as DetailBlock]
    queued.push([row('1', 6, cut)])

    const result = await carried([planned(6, SERIES_PLAN)])

    expect(result.rows[0]!.details).toEqual(cut)
  })

  it('takes an unrecorded layout for the series’ own, older one', async () => {
    queued.push([row('1', 6, [exercise([{ id: 'a' }])])])
    const rows = [planned(6, SERIES_PLAN)]

    expect((await carried(rows)).rows).toEqual(rows)
  })

  it('counts a marked item when the series plan has no exercises', async () => {
    queued.push([row('1', 6, BY_HAND), row('2', 8, [NOTE])])

    const result = await carried([planned(6, [NOTE])], undefined, { details: [NOTE] })

    expect(result.rows[0]!.details).toEqual([NOTE, exercise([BY_HAND_ITEM, { id: 'b' }])])
  })

  it('prefers the row of the same slot on a day with two', async () => {
    queued.push([row('1', 6, BY_HAND, 1)])

    const result = await carried([planned(6, SERIES_PLAN, 0), planned(6, SERIES_PLAN, 1)])

    expect(result.rows.map((next) => next.details)).toEqual([SERIES_PLAN, BY_HAND])
  })

  /** A row standing at 09:00, where the rule generates it, or moved off it. */
  const stored = (id: string, hour: number, details: unknown) => ({
    ...row(id, 6, details),
    startAt: at(6, hour),
    endAt: at(6, hour + 1),
    allDay: false,
  })
  const RULE = { freq: 'daily', weekdays: null, startMinutes: 540, durationMin: 60 }

  it.each([
    ['one with no plan of its own', SERIES_PLAN, SERIES_PLAN],
    ['one with a plan of its own', BY_HAND, BY_HAND],
  ])('gives the day’s row first to the session standing on it, %s', async (_, theirs, kept) => {
    queued.push([stored('moved', 7, BY_HAND), stored('standing', 9, theirs)])

    const result = await carried([planned(6, SERIES_PLAN)], ['moved'], RULE)

    expect(result.rows[0]!.details).toEqual(kept)
  })

  it('names the moved session when the standing one has no plan of its own', async () => {
    queued.push([stored('moved', 7, BY_HAND), stored('standing', 9, SERIES_PLAN)])

    const result = await carry([planned(6, SERIES_PLAN)], undefined, RULE)

    expect(result).toHaveProperty('refusal.editedPlans', [
      {
        id: 'moved',
        title: 'Session moved',
        date: '2026-01-06',
        startAt: '2026-01-06T07:00:00.000Z',
      },
    ])
  })

  it('names each session with no planned row for its plan, writing nothing', async () => {
    // The second on Jan 6 finds its only row taken; Jan 8 has none. A row with
    // no start takes no plan. A null stored zone reads as UTC.
    queued.push([row('1', 6, BY_HAND), row('2', 6, BY_HAND), row('3', 8, BY_HAND)])

    const result = await carry(
      [planned(6, SERIES_PLAN), { ...planned(8), startAt: null as never }],
      ['2'],
      { timeZone: null },
    )

    expect(result).toEqual({
      refusal: {
        error: EDITED_PLANS_ERROR,
        editedPlans: [
          { id: '2', title: 'Session 2', date: '2026-01-06', startAt: START_6 },
          { id: '3', title: 'Session 3', date: '2026-01-08', startAt: START_8 },
        ],
      },
    })
  })

  it('names an all-day session by its date alone, in the series’ zone', async () => {
    const midnight = new Date('2026-01-06T05:00:00.000Z')
    queued.push([{ ...row('1', 6, BY_HAND), startAt: midnight, allDay: true }])

    const result = await carry([], undefined, { timeZone: 'America/New_York' })

    expect(result).toHaveProperty('refusal.editedPlans', [
      { id: '1', title: 'Session 1', date: '2026-01-06', startAt: null },
    ])
  })

  it('goes through once every lost session is agreed to', async () => {
    queued.push([row('1', 6, BY_HAND)])

    const result = await carried([], ['1', 'other'])

    expect(result.rows).toEqual([])
    expect(result.held).toHaveLength(1)
  })

  it('asks about a plan the planned row cannot hold', async () => {
    queued.push([row('1', 6, BY_HAND)])

    // The planned list already names a note by the exercise block's id.
    const result = await carry([planned(6, [{ ...NOTE, id: 'ex' }])])

    expect(result).toHaveProperty('refusal.editedPlans.0.id', '1')
  })
})

describe('carryEditedPlans with several times a day', () => {
  const EVENING = 1
  const byHand = (name: string) => [exercise([{ ...BY_HAND_ITEM, name }, { id: 'b' }])]
  const evening = (day: number) => ({
    ...planned(day, SERIES_PLAN, EVENING),
    startAt: at(day, 20),
  })
  const stored = (id: string): StoredSession => ({ id }) as StoredSession
  const pairs = (
    byStart: readonly (readonly [Date, string])[],
    unpaired: readonly string[] = [],
  ): SessionPairing => ({
    byStart: new Map(byStart.map(([start, id]) => [start.getTime(), stored(id)])),
    unpaired: unpaired.map(stored),
    blocking: undefined,
  })

  it('gives each planned time the plan of the session it is paired with', async () => {
    queued.push([row('1', 6, byHand('Mine')), row('2', 6, byHand('Later'), EVENING)])

    // Swapped, against the number each session has.
    const pairing = pairs([
      [at(6, 18), '2'],
      [at(6, 20), '1'],
    ])
    const result = await carried([planned(6, SERIES_PLAN), evening(6)], undefined, {}, pairing)

    expect(result.rows.map((next) => next.details)).toEqual([byHand('Later'), byHand('Mine')])
  })

  it('names a session paired with no time, though its day has another', async () => {
    queued.push([row('1', 6, SERIES_PLAN), row('2', 6, BY_HAND, EVENING)])

    const result = await carry([planned(6)], undefined, {}, pairs([[at(6, 18), '1']], ['2']))

    expect(result).toHaveProperty('refusal.editedPlans', [
      { id: '2', title: 'Session 2', date: '2026-01-06', startAt: START_6 },
    ])
  })

  it('names a session paired with no time, though its own time is free', async () => {
    queued.push([row('1', 6, BY_HAND)])

    const result = await carry([planned(6)], undefined, {}, pairs([], ['1']))

    expect(result).toHaveProperty('refusal.editedPlans.0.id', '1')
  })

  it('gives a session the pairing left out the free row of its own time', async () => {
    queued.push([row('1', 6, BY_HAND, EVENING)])

    const result = await carried([planned(6, SERIES_PLAN), evening(6)], undefined, {}, pairs([]))

    expect(result.rows.map((next) => next.details)).toEqual([SERIES_PLAN, BY_HAND])
  })

  it.each([
    ['another time only', [planned(6)], pairs([])],
    ['its own time, held by another session', [evening(6)], pairs([[at(6, 20), 'other']])],
  ])('names a session the pairing left out whose day has %s', async (_, rows, pairing) => {
    queued.push([row('1', 6, BY_HAND, EVENING)])

    const result = await carry(rows, undefined, {}, pairing)

    expect(result).toHaveProperty('refusal.editedPlans.0.id', '1')
  })

  it('reads a plan against the one its own time has on that weekday', async () => {
    const TUESDAY = 2
    // The evening's own plan holds the exercise as the session does.
    const dayVariants = [{ weekday: TUESDAY, slot: EVENING, details: BY_HAND }]
    queued.push([row('1', 6, BY_HAND), row('2', 6, BY_HAND, EVENING)])

    const result = await carry([], undefined, { dayVariants }, pairs([], ['1', '2']))

    expect(result).toHaveProperty('refusal.editedPlans', [
      { id: '1', title: 'Session 1', date: '2026-01-06', startAt: START_6 },
    ])
  })
})

describe('reachingOwnPlans', () => {
  const window = { from: at(1), to: at(6, 12) }
  const own = [{ ...exercise([{ id: 'a' }]), ownPlan: true } as DetailBlock]

  const reach = (read: unknown[], timeZone: string | null = 'UTC') => {
    queued.push(read)
    return reachingOwnPlans(
      { id: 'ser', timeZone, details: SERIES_PLAN, dayVariants: [] } as never,
      sql`true`,
      window,
      at(20),
    )
  }

  it('leaves the window as it is with no plan of a session’s own past it', async () => {
    expect(await reach([row('1', 6, SERIES_PLAN), row('2', 8, null)])).toBe(window)
  })

  it('reaches the end of the local day of the last session with its own plan', async () => {
    const result = await reach([row('1', 8, own), row('2', 7, own), row('3', 9, SERIES_PLAN)], null)

    expect(result).toEqual({ from: window.from, to: new Date(at(9, 0).getTime() - 1) })
  })

  it('reaches it for a session earlier on the window’s last day too', async () => {
    const result = await reach([row('1', 6, own)])

    expect(result.to).toEqual(new Date(at(7, 0).getTime() - 1))
  })
})
