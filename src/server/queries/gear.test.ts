import { beforeEach, describe, expect, it, vi } from 'vitest'

// Two reads, told apart by their table: db.select(fields).from(table).where(p).orderBy(...order)
const reads = vi.hoisted(() => ({
  rows: new Map<unknown, readonly unknown[]>(),
  calls: [] as {
    fields: unknown
    table: unknown
    where: unknown
    order: readonly unknown[]
  }[],
}))
const mockSelect = vi.hoisted(() =>
  vi.fn((fields: unknown) => ({
    from: (table: unknown) => ({
      where: (where: unknown) => ({
        orderBy: (...order: unknown[]) => {
          reads.calls.push({ fields, table, where, order })
          return Promise.resolve(reads.rows.get(table) ?? [])
        },
      }),
    }),
  })),
)

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  userGear: {
    id: 'userGear.id',
    userId: 'userGear.userId',
    name: 'userGear.name',
    nameKey: 'userGear.nameKey',
    seriesId: 'userGear.seriesId',
    createdAt: 'userGear.createdAt',
  },
  eventSeries: {
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
    title: 'eventSeries.title',
    usesGear: 'eventSeries.usesGear',
    mergedIntoId: 'eventSeries.mergedIntoId',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  asc: vi.fn((col: unknown) => ({ op: 'asc', col })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))

import { auth } from '@/auth'
import { eventSeries, userGear } from '@/db/schema'
import { GEAR_SUGGESTIONS } from '@/lib/gear'
import { getMyGear, getMyGearNames } from './gear'

const USER_ID = 'user-1'
const LIFT = 'series-lift'
const WORKOUT = 'series-workout'
const UNMARKED = 'series-unmarked'

/** The caller's marked series, as the read orders them (by title, case-insensitively). */
const SERIES = [
  { id: LIFT, title: 'Morning lift' },
  { id: WORKOUT, title: ' workout ' },
]
const GEAR = [
  { id: 'gear-1', name: 'Pull-Up Bar', seriesId: WORKOUT },
  { id: 'gear-2', name: 'Water bottle', seriesId: null },
  { id: 'gear-3', name: 'Belt', seriesId: LIFT },
  // Filed under a series that is unmarked now, or deleted, or not the caller's: Other.
  { id: 'gear-4', name: 'Kindle', seriesId: UNMARKED },
  { id: 'gear-5', name: 'Kettlebell', seriesId: WORKOUT },
]

function read(table: unknown): (typeof reads.calls)[number] {
  const call = reads.calls.find((made) => made.table === table)
  expect(call).toBeDefined()
  return call!
}

beforeEach(() => {
  vi.clearAllMocks()
  reads.calls.length = 0
  reads.rows = new Map<unknown, readonly unknown[]>([
    [eventSeries, SERIES],
    [userGear, GEAR],
  ])
  vi.mocked(auth).mockResolvedValue({ user: { id: USER_ID } } as never)
})

describe('getMyGear', () => {
  it('takes no argument: the owner is the session user', () => {
    expect(getMyGear).toHaveLength(0)
  })

  it('returns nothing, and reads nothing, when signed out', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getMyGear()).toEqual({ sections: [], other: [] })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it("reads the session user's items by name, never whole rows, oldest first, ties by id", async () => {
    await getMyGear()
    const gear = read(userGear)
    expect(gear.fields).toEqual({
      id: userGear.id,
      name: userGear.name,
      seriesId: userGear.seriesId,
    })
    expect(gear.where).toEqual({ op: 'eq', col: userGear.userId, val: USER_ID })
    expect(gear.order).toEqual([
      { op: 'asc', col: userGear.createdAt },
      { op: 'asc', col: userGear.id },
    ])
  })

  it("reads only the session user's series marked as using gear, by title case-insensitively", async () => {
    await getMyGear()
    const series = read(eventSeries)
    expect(series.fields).toEqual({
      id: eventSeries.id,
      title: eventSeries.title,
      mergedIntoId: eventSeries.mergedIntoId,
    })
    expect(series.where).toEqual({
      op: 'and',
      args: [
        { op: 'eq', col: eventSeries.userId, val: USER_ID },
        { op: 'eq', col: eventSeries.usesGear, val: true },
      ],
    })
    expect(series.order).toEqual([
      { op: 'sql', text: 'lower(?)', values: [eventSeries.title] },
      { op: 'asc', col: eventSeries.id },
    ])
  })

  it('shows one section per marked series in the order read, each with its own items', async () => {
    const gear = await getMyGear()
    expect(gear.sections).toEqual([
      {
        seriesId: LIFT,
        title: 'Morning lift',
        items: [{ id: 'gear-3', name: 'Belt' }],
        suggestions: [],
      },
      {
        seriesId: WORKOUT,
        title: ' workout ',
        items: [
          { id: 'gear-1', name: 'Pull-Up Bar' },
          { id: 'gear-5', name: 'Kettlebell' },
        ],
        // The title names an old group, so its whole set is offered, owned ones included.
        suggestions: GEAR_SUGGESTIONS.workout,
      },
    ])
  })

  it('puts items under no series, or one not among the marked series, under Other', async () => {
    expect((await getMyGear()).other).toEqual([
      { id: 'gear-2', name: 'Water bottle' },
      { id: 'gear-4', name: 'Kindle' },
    ])
  })

  it('keeps a marked series with nothing in it, and Other empty when every item is filed', async () => {
    reads.rows.set(userGear, [{ id: 'gear-3', name: 'Belt', seriesId: LIFT }])
    const gear = await getMyGear()
    expect(gear.sections.map((section) => [section.seriesId, section.items.length])).toEqual([
      [LIFT, 1],
      [WORKOUT, 0],
    ])
    expect(gear.other).toEqual([])
  })

  it('files a merged-away series under the one it merged into, with no section of its own (cybond-specs#57)', async () => {
    reads.rows.set(eventSeries, [
      { id: LIFT, title: 'Morning lift', mergedIntoId: null },
      { id: 'series-legs', title: 'Legs', mergedIntoId: LIFT },
      { id: 'series-gone', title: 'Swim', mergedIntoId: 'series-unmarked-root' },
    ])
    reads.rows.set(userGear, [
      { id: 'gear-3', name: 'Belt', seriesId: LIFT },
      { id: 'gear-6', name: 'Knee sleeves', seriesId: 'series-legs' },
      { id: 'gear-7', name: 'Goggles', seriesId: 'series-gone' },
    ])
    const gear = await getMyGear()
    expect(gear.sections.map((section) => [section.seriesId, section.items])).toEqual([
      [
        LIFT,
        [
          { id: 'gear-3', name: 'Belt' },
          { id: 'gear-6', name: 'Knee sleeves' },
        ],
      ],
    ])
    // Merged into a series not marked as using gear: its items are under Other.
    expect(gear.other).toEqual([{ id: 'gear-7', name: 'Goggles' }])
  })

  it('with no marked series, every item is under Other', async () => {
    reads.rows.set(eventSeries, [])
    const gear = await getMyGear()
    expect(gear.sections).toEqual([])
    expect(gear.other.map((item) => item.id)).toEqual(GEAR.map((item) => item.id))
  })
})

describe('getMyGearNames', () => {
  it('reads every name the caller lists, under a series or Other, oldest first, in one query', async () => {
    await expect(getMyGearNames()).resolves.toEqual(GEAR.map(({ name }) => name))
    expect(reads.calls).toEqual([
      {
        fields: { name: 'userGear.name' },
        table: userGear,
        where: { op: 'eq', col: 'userGear.userId', val: USER_ID },
        order: [
          { op: 'asc', col: 'userGear.createdAt' },
          { op: 'asc', col: 'userGear.id' },
        ],
      },
    ])
  })

  it('is empty and reads nothing when signed out', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(getMyGearNames()).resolves.toEqual([])
    expect(reads.calls).toEqual([])
  })
})
