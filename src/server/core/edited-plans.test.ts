import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { EDITED_PLANS_ERROR } from '@/lib/edited-plans'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { carryEditedPlans } from './edited-plans'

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

function row(id: string, day: number, details: unknown, seriesSlot: number | null = null) {
  return { id, title: `Session ${id}`, startAt: at(day), details, seriesSlot, stamp: id, parts: {} }
}

function planned(day: number, details?: DetailBlock[], seriesSlot: number | null = null) {
  return {
    userId: 'u',
    title: 'Core',
    startAt: at(day, 18),
    seriesSlot: seriesSlot ?? undefined,
    details,
  }
}

function carry(
  rows: ReturnType<typeof planned>[],
  agreed?: readonly string[],
  series: object = {},
) {
  return carryEditedPlans({
    current: {
      id: 'ser',
      userId: 'u',
      timeZone: 'UTC',
      details: SERIES_PLAN,
      dayVariants: [],
      ...series,
    } as never,
    planned: rows,
    goes: sql`true`,
    removable: sql`true`,
    agreed,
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
  ])('leaves the planned rows alone and holds nothing when %s', async (_, read) => {
    queued.push(read)
    const rows = [planned(6)]

    expect(await carry(rows)).toEqual({ rows, held: [] })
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

  it('takes a marked item a weekday’s plan holds for no edit', async () => {
    queued.push([row('1', 6, BY_HAND)])
    const rows = [planned(8, SERIES_PLAN)]

    const result = await carried(rows, undefined, {
      dayVariants: [{ weekday: 2, details: BY_HAND }],
    })

    expect(result.rows).toEqual(rows)
  })

  it('counts an exercise removed from the one session, which marks nothing', async () => {
    const cut = [exercise([{ id: 'a' }])]
    queued.push(
      [row('1', 6, cut)],
      [
        { id: '1', details: cut },
        { id: '2', details: SERIES_PLAN },
        { id: '3', details: null },
      ],
    )

    const result = await carried([planned(6, SERIES_PLAN)])

    expect(result.rows[0]!.details).toEqual(cut)
  })

  it('takes a layout two sessions share for an older series plan', async () => {
    const older = [exercise([{ id: 'a' }])]
    queued.push(
      [row('1', 6, older)],
      [
        { id: '1', details: older },
        { id: '2', details: older },
      ],
    )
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
          { id: '2', title: 'Session 2', date: '2026-01-06' },
          { id: '3', title: 'Session 3', date: '2026-01-08' },
        ],
      },
    })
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
