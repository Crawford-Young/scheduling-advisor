import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// When Undo of a series merge closes, against a real Postgres
// (cybond-specs#57, docs/agents/series-and-habits.md): a change of the merged
// series that makes its sessions again replaces those the merge moved, so Undo
// has nothing to hand back, even once the change is changed back. Everything
// that keeps the merge's own sessions leaves Undo open. The Events page's read
// and Undo itself must always agree. Only the clock, `next/cache`,
// `server-only` and the limiter are mocked. Invented fixtures.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, seriesMerges, users } from '@/db/schema'
import { updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { mergeSeriesFor, undoableMergesFor, undoSeriesMergeFor } from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

type EventRow = (typeof events)['$inferSelect']

const OWNER = '57000000-0000-4000-8000-000000000158'
const ZONE = 'UTC'
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const START_MINUTES = 540
const DURATION_MIN = 30
const MS_PER_HOUR = 3_600_000
const MS_PER_WEEK = 7 * 24 * MS_PER_HOUR
/** A Thursday, no session on it. */
const NOW = new Date('2027-03-04T08:00:00Z')
const CLOSED = 'This merge can no longer be undone: the merged series was changed since.'
const REBUILT =
  'This merge can no longer be undone: a change to the merged series replaced its sessions.'

interface Merge {
  readonly seriesId: string
  readonly mergeId: string
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'again@example.com', username: 'again' })
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

afterEach(() => {
  vi.useRealTimers()
})

async function rowsOf(seriesId: string): Promise<EventRow[]> {
  return db
    .select()
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    .orderBy(asc(events.startAt), asc(events.id))
}

/** The row's own times, `ms` later. */
function timesOf(
  { startAt, endAt }: EventRow,
  ms: number,
): { readonly startAt: string; readonly endAt: string } {
  return {
    startAt: new Date(startAt!.getTime() + ms).toISOString(),
    endAt: new Date(endAt!.getTime() + ms).toISOString(),
  }
}

const startsOf = (rows: readonly EventRow[]): number[] => rows.map((row) => row.startAt!.getTime())

/** A weekly series on one weekday, generated as far ahead as any. */
async function seed(title: string, weekday: number): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays: [weekday],
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: ZONE,
    visibility: 'public',
  })
  if (!('data' in created)) throw new Error(JSON.stringify(created))
  return created.data.id
}

/** Takes back what `id` has made past the first `weeks`, its mark with it. */
async function onlyAhead(id: string, weeks: number): Promise<void> {
  const mark = new Date(Date.now() + weeks * MS_PER_WEEK)
  await db.delete(events).where(and(eq(events.seriesId, id), gt(events.startAt, mark)))
  await db.update(eventSeries).set({ generatedThrough: mark }).where(eq(eventSeries.id, id))
}

async function merge(...seriesIds: readonly string[]): Promise<Merge> {
  const result = await mergeSeriesFor(OWNER, { seriesIds, title: 'Gym' })
  if (!('data' in result)) throw new Error(JSON.stringify(result))
  return result.data
}

/** Changes a field of the merged series, then changes it back. */
async function thereAndBack(
  { seriesId }: Merge,
  field: 'startMinutes' | 'durationMin' = 'startMinutes',
): Promise<void> {
  const own = { startMinutes: START_MINUTES, durationMin: DURATION_MIN }[field]
  for (const value of [own + 60, own]) {
    expect(await updateSeriesFor(OWNER, { id: seriesId, [field]: value })).toHaveProperty('data')
  }
}

async function offered({ seriesId }: Merge): Promise<string | undefined> {
  return (await undoableMergesFor(OWNER, [seriesId])).get(seriesId)
}

/** Undo is not offered, refuses with `reason`, and changes no session. */
async function expectClosed(merged: Merge, reason = REBUILT): Promise<void> {
  const before = await rowsOf(merged.seriesId)
  expect(await offered(merged)).toBeUndefined()
  expect(await undoSeriesMergeFor(OWNER, { mergeId: merged.mergeId })).toEqual({ error: reason })
  expect(await rowsOf(merged.seriesId)).toEqual(before)
}

/** Undo is offered, and goes through. */
async function expectOpen(merged: Merge): Promise<void> {
  expect(await offered(merged)).toBe(merged.mergeId)
  expect(await undoSeriesMergeFor(OWNER, { mergeId: merged.mergeId })).toHaveProperty('data')
}

/** Push and Pull merged, each generated `ahead` weeks, or as far as any. */
async function pairOf(ahead?: number): Promise<Merge> {
  const ids = [await seed('Push', MONDAY), await seed('Pull', TUESDAY)]
  if (ahead !== undefined) for (const id of ids) await onlyAhead(id, ahead)
  const merged = await merge(...ids)
  await generateEvents(OWNER)
  return merged
}

describe('Undo of a merge whose series made its sessions again, on Postgres', () => {
  it.each(['startMinutes', 'durationMin'] as const)(
    'is closed after a change of its %s and back, every session still there',
    async (field) => {
      const merged = await merge(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
      const made = await rowsOf(merged.seriesId)
      expect(made.length).toBeGreaterThan(0)

      await thereAndBack(merged, field)

      await expectClosed(merged)
      const now = await rowsOf(merged.seriesId)
      expect(startsOf(now)).toEqual(startsOf(made))
    },
  )

  it('is closed after a change of one weekday and back', async () => {
    const merged = await merge(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const made = await rowsOf(merged.seriesId)
    const [monday] = made
    for (const ms of [MS_PER_HOUR, 0]) {
      expect(
        await updateSeriesDayFor(OWNER, { eventId: monday!.id, ...timesOf(monday!, ms) }),
      ).toHaveProperty('data')
    }

    await expectClosed(merged)
    expect(startsOf(await rowsOf(merged.seriesId))).toEqual(startsOf(made))
  })

  it('stays closed weeks later, the sessions made again partly past or done', async () => {
    const merged = await merge(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    await thereAndBack(merged)
    const [first] = await rowsOf(merged.seriesId)
    expect(await updateEventFor(OWNER, { id: first!.id, status: 'completed' })).toHaveProperty(
      'data',
    )

    vi.setSystemTime(new Date(NOW.getTime() + 3 * MS_PER_WEEK))
    await generateEvents(OWNER)

    await expectClosed(merged)
  })

  it('is closed for a second merge, whose sessions and their sharing stand', async () => {
    const push = await seed('Push', MONDAY)
    const pull = await seed('Pull', TUESDAY)
    await onlyAhead(push, 1)
    await onlyAhead(pull, 1)
    const first = await merge(push, pull)
    await generateEvents(OWNER)
    const second = await merge(first.seriesId, await seed('Legs', WEDNESDAY))
    const [, , , monday] = await rowsOf(second.seriesId)
    expect(await updateEventFor(OWNER, { id: monday!.id, visibility: 'private' })).toHaveProperty(
      'data',
    )

    await thereAndBack(second)

    await expectClosed(second)
    const [same] = (await rowsOf(second.seriesId)).filter(
      (row) => row.startAt!.getTime() === monday!.startAt!.getTime(),
    )
    expect(same).toMatchObject({ visibility: 'private' })
  })

  it('is closed for a first merge that did so before a second one, now undone', async () => {
    const first = await merge(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    await thereAndBack(first)
    const second = await merge(first.seriesId, await seed('Legs', WEDNESDAY))
    await expectOpen(second)

    await expectClosed(first)
  })
})

describe.each<readonly [string, number | undefined]>([
  ['three weeks ahead', 3],
  ['as far ahead as any', undefined],
])(
  'Undo after a change of the length and back, series generated %s, on Postgres',
  (_name, ahead) => {
    it('is closed for one merge, its sessions and a private one standing', async () => {
      const merged = await pairOf(ahead)
      const made = await rowsOf(merged.seriesId)
      const hidden = made.at(-1)!
      expect(await updateEventFor(OWNER, { id: hidden.id, visibility: 'private' })).toHaveProperty(
        'data',
      )

      await thereAndBack(merged, 'durationMin')

      await expectClosed(merged)
      const now = await rowsOf(merged.seriesId)
      expect(startsOf(now)).toEqual(startsOf(made))
      expect(now.at(-1)).toMatchObject({ visibility: 'private' })
    })

    it('is closed for a merge of a merged series, and for that one too', async () => {
      const inner = await pairOf(ahead)
      const legs = await seed('Legs', WEDNESDAY)
      if (ahead !== undefined) await onlyAhead(legs, ahead)
      const outer = await merge(inner.seriesId, legs)
      await generateEvents(OWNER)
      const made = await rowsOf(outer.seriesId)
      const hidden = made.at(-2)!
      expect(await updateEventFor(OWNER, { id: hidden.id, visibility: 'private' })).toHaveProperty(
        'data',
      )

      await thereAndBack(outer, 'durationMin')

      await expectClosed(outer)
      await expectClosed(inner, CLOSED)
      const now = await rowsOf(outer.seriesId)
      expect(startsOf(now)).toEqual(startsOf(made))
      expect(now.at(-2)).toMatchObject({ visibility: 'private' })
    })

    it('is open for both, one after the other, when nothing was changed', async () => {
      const inner = await pairOf(ahead)
      const outer = await merge(inner.seriesId, await seed('Legs', WEDNESDAY))
      const made = await rowsOf(outer.seriesId)
      vi.setSystemTime(new Date(NOW.getTime() + MS_PER_WEEK))
      await generateEvents(OWNER)
      expect((await rowsOf(outer.seriesId)).length).toBeGreaterThan(made.length)

      await expectOpen(outer)
      await expectOpen(inner)
    })
  },
)

describe('Undo of a merge whose own sessions stand, on Postgres', () => {
  const pair = async (): Promise<Merge> =>
    merge(await seed('Push', MONDAY), await seed('Pull', TUESDAY))

  it.each<readonly [string, (merged: Merge) => Promise<unknown>]>([
    ['a rename', ({ seriesId }) => updateSeriesFor(OWNER, { id: seriesId, title: 'Training' })],
    [
      'a session’s own edit',
      async ({ seriesId }) => {
        const [row] = await rowsOf(seriesId)
        return updateEventFor(OWNER, {
          id: row!.id,
          visibility: 'private',
          ...timesOf(row!, MS_PER_HOUR),
        })
      },
    ],
    [
      'a change of its sharing and back',
      async ({ seriesId }) => {
        await updateSeriesFor(OWNER, { id: seriesId, visibility: 'busy' })
        return updateSeriesFor(OWNER, { id: seriesId, visibility: 'public' })
      },
    ],
  ])('is open after %s', async (_name, change) => {
    const merged = await pair()
    expect(await change(merged)).toHaveProperty('data')

    await expectOpen(merged)
  })

  it('is open after its sessions were moved in place, "All in series", and moved back', async () => {
    const merged = await pair()
    const made = await rowsOf(merged.seriesId)
    const [row] = made
    for (const ms of [MS_PER_HOUR, 0]) {
      expect(
        await updateSeriesOccurrencesFor(OWNER, { eventId: row!.id, ...timesOf(row!, ms) }),
      ).toHaveProperty('data')
    }
    expect((await rowsOf(merged.seriesId)).map((each) => each.id)).toEqual(
      made.map((each) => each.id),
    )

    await expectOpen(merged)
  })

  it('is open once later visits made more, a source having been behind the other', async () => {
    const push = await seed('Push', MONDAY)
    await onlyAhead(push, 1)
    const merged = await merge(push, await seed('Pull', TUESDAY))
    const made = await rowsOf(merged.seriesId)
    for (const weeks of [1, 2]) {
      vi.setSystemTime(new Date(NOW.getTime() + weeks * MS_PER_WEEK))
      await generateEvents(OWNER)
    }
    expect((await rowsOf(merged.seriesId)).length).toBeGreaterThan(made.length)

    await expectOpen(merged)
  })

  it('is open for two merges undone in turn, visits between them', async () => {
    const first = await pair()
    vi.setSystemTime(new Date(NOW.getTime() + MS_PER_WEEK))
    await generateEvents(OWNER)
    const second = await merge(first.seriesId, await seed('Legs', WEDNESDAY))
    vi.setSystemTime(new Date(NOW.getTime() + 2 * MS_PER_WEEK))
    await generateEvents(OWNER)

    await expectOpen(second)
    await generateEvents(OWNER)
    await expectOpen(first)
  })

  it('offers each open merge its own, one closed beside it', async () => {
    const open = await pair()
    const closed = await merge(await seed('Run', MONDAY), await seed('Swim', TUESDAY))
    await thereAndBack(closed)

    expect(await undoableMergesFor(OWNER, [open.seriesId, closed.seriesId])).toEqual(
      new Map([[open.seriesId, open.mergeId]]),
    )
  })
})
