// A form sends its whole list of detail blocks. Saved over a list another tab
// changed since the form opened, the blocks the person did not touch stay as
// stored, on every path that sends a list.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { asc, eq, sql } from 'drizzle-orm'

import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { changedDetails } from '@/lib/changed-sharing'
import { detailsBase } from '@/lib/details-merge'
import { SERIES_CHANGED } from '@/lib/refusals'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { SERIES_EDIT_FAILED } from '@/lib/schemas/event-bulk'
import { updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'

import { resetDatabase } from '../e2e/support/database'
import { HOLD_STATEMENT, holdAfter, justBefore, restoreFetch } from './support/race'

const OWNER = '71850000-0000-4000-8000-000000000002'
const DB_TIMEOUT_MS = 120_000
/** A Wednesday. */
const NOW = '2027-03-03T12:00:00Z'

const note = (id: string, text: string, shared = false): DetailBlock => ({
  id,
  kind: 'note',
  text,
  shared,
})

const OPENED = [note('x', 'x one'), note('y', 'y one')]

const eventDetails = async (id: string): Promise<unknown> =>
  (await db.select().from(events).where(eq(events.id, id)))[0]!.details

async function oneEvent(details: readonly DetailBlock[] = OPENED): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({ userId: OWNER, title: 'Block', details: [...details] })
    .returning({ id: events.id })
  return row!.id
}

/** What a form that opened over `opened` sends once the person left it as `typed`. */
const form = (
  typed: readonly DetailBlock[],
  opened: readonly DetailBlock[] = OPENED,
): Record<string, unknown> => ({ ...changedDetails(typed, opened) })

async function save(id: string, values: Record<string, unknown>): Promise<void> {
  expect(await updateEventFor(OWNER, { id, ...values })).not.toHaveProperty('error')
}

async function weekly(details: readonly DetailBlock[] = OPENED): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Weekly',
    freq: 'weekly',
    weekdays: [4],
    startMinutes: 600,
    durationMin: 30,
    timeZone: 'UTC',
    details: [...details],
  })
  if (!('data' in created)) throw new Error(JSON.stringify(created))
  return created.data!.id
}

const sessions = (seriesId: string): Promise<(typeof events.$inferSelect)[]> =>
  db.select().from(events).where(eq(events.seriesId, seriesId)).orderBy(asc(events.startAt))

const seriesRow = async (id: string): Promise<typeof eventSeries.$inferSelect> =>
  (await db.select().from(eventSeries).where(eq(eventSeries.id, id)))[0]!

beforeAll(async () => {
  await resetDatabase()
}, DB_TIMEOUT_MS)

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) })
  await db.delete(users).where(eq(users.id, OWNER))
  await db.insert(users).values({ id: OWNER, email: 'blocks@example.test' })
})

afterEach(() => {
  restoreFetch()
  vi.useRealTimers()
})

describe('a save from a form opened before another one', () => {
  it('keeps the block the other save changed', async () => {
    const id = await oneEvent()

    await save(id, form([note('x', 'x two'), OPENED[1]!]))
    await save(id, form([OPENED[0]!, note('y', 'y two')]))

    expect(await eventDetails(id)).toEqual([note('x', 'x two'), note('y', 'y two')])
  })

  it('keeps a block added elsewhere and leaves one removed elsewhere out', async () => {
    const id = await oneEvent()

    await save(id, form([OPENED[1]!, note('z', 'z new')]))
    await save(id, form([OPENED[0]!, note('y', 'y two')]))

    expect(await eventDetails(id)).toEqual([note('y', 'y two'), note('z', 'z new')])
  })

  it('removes what the person removed, and keeps what they added', async () => {
    const id = await oneEvent()

    await save(id, form([note('x', 'x two'), OPENED[1]!]))
    await save(id, form([OPENED[0]!, note('w', 'w new')]))

    expect(await eventDetails(id)).toEqual([note('x', 'x two'), note('w', 'w new')])
  })

  it('keeps the other change on every session of an "All in series" save', async () => {
    const seriesId = await weekly()
    const [first] = await sessions(seriesId)

    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: first!.id,
        fields: form([note('x', 'x two'), OPENED[1]!]),
      }),
    ).not.toHaveProperty('error')
    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: first!.id,
        fields: form([OPENED[0]!, note('y', 'y two')]),
      }),
    ).not.toHaveProperty('error')

    const both = [note('x', 'x two'), note('y', 'y two')]
    for (const row of await sessions(seriesId)) expect(row.details).toEqual(both)
    expect((await seriesRow(seriesId)).details).toEqual(both)
  })

  it('keeps the other change through the series form', async () => {
    const seriesId = await weekly()

    for (const typed of [
      [note('x', 'x two'), OPENED[1]!],
      [OPENED[0]!, note('y', 'y two')],
    ]) {
      expect(await updateSeriesFor(OWNER, { id: seriesId, ...form(typed) })).not.toHaveProperty(
        'error',
      )
    }

    expect((await seriesRow(seriesId)).details).toEqual([note('x', 'x two'), note('y', 'y two')])
  })

  it('keeps the other change in one weekday\u2019s own blocks', async () => {
    const seriesId = await weekly()
    const variant = (details: DetailBlock[]): Record<string, unknown> => ({
      dayVariants: [{ weekday: 4, details }],
      dayVariantsSharedChanged: [{ weekday: 4, ids: [], base: detailsBase(details, OPENED) }],
    })

    for (const typed of [
      [note('x', 'x two'), OPENED[1]!],
      [OPENED[0]!, note('y', 'y two')],
    ]) {
      expect(await updateSeriesFor(OWNER, { id: seriesId, ...variant(typed) })).not.toHaveProperty(
        'error',
      )
    }

    expect((await seriesRow(seriesId)).dayVariants).toMatchObject([
      { weekday: 4, details: [note('x', 'x two'), note('y', 'y two')] },
    ])
  })

  it('brings a block one session alone has to the others private', async () => {
    const seriesId = await weekly()
    const [first, second] = await sessions(seriesId)
    await save(first!.id, form([...OPENED, note('z', 'only here', true)]))

    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: first!.id,
        fields: form([OPENED[0]!, note('y', 'y two')]),
      }),
    ).not.toHaveProperty('error')

    for (const id of [first!.id, second!.id]) {
      expect(await eventDetails(id)).toEqual([
        note('x', 'x one'),
        note('y', 'y two'),
        note('z', 'only here'),
      ])
    }
  })

  it('leaves the others a block that one session alone has lost', async () => {
    const seriesId = await weekly()
    const [first, second] = await sessions(seriesId)
    await save(first!.id, form([OPENED[1]!]))

    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: first!.id,
        fields: form([OPENED[0]!, note('y', 'y two')]),
      }),
    ).not.toHaveProperty('error')

    expect(await eventDetails(second!.id)).toEqual([note('x', 'x one'), note('y', 'y two')])
  })

  it('refuses a list that has no room for both, writing nothing', async () => {
    const many = Array.from({ length: 19 }, (_, at) => note(`n${String(at)}`, 'kept'))
    const id = await oneEvent(many)

    await save(id, form([...many, note('a', 'one more')], many))
    const refused = await updateEventFor(OWNER, {
      id,
      title: 'Renamed',
      ...form([...many, note('b', 'another')], many),
    })

    expect(refused).toHaveProperty('error')
    const [row] = await db.select().from(events).where(eq(events.id, id))
    expect(row!.title).toBe('Block')
    expect(row!.details).toEqual([...many, note('a', 'one more')])
  })
})

const SERIES_ROW_UPDATE = 'update "event_series"'
/** One try and two more. */
const MERGE_TRIES = 3

const Z = note('z', 'z new')
const TYPED = [note('x', 'x two'), OPENED[1]!]
const BOTH = [note('x', 'x two'), OPENED[1]!, Z]

const setSeriesList = (seriesId: string, details: DetailBlock[]): Promise<unknown> =>
  db.update(eventSeries).set({ details }).where(eq(eventSeries.id, seriesId))

/** A block added to the series row before every write of it; answers how many were. */
function keepAdding(seriesId: string): () => number {
  const added: DetailBlock[] = []
  const next = (): void => {
    justBefore(SERIES_ROW_UPDATE, async () => {
      added.push(note(`z${String(added.length)}`, 'late'))
      await setSeriesList(seriesId, [...OPENED, ...added])
      next()
    })
  }
  next()
  return () => added.length
}

/** Waits until a held transaction is waiting inside Postgres. */
const untilHeld = (): Promise<void> =>
  vi.waitFor(
    async () => {
      const { rows } = await db.execute(
        sql`select 1 from pg_stat_activity where datname = current_database() and ltrim(query) like ${`${HOLD_STATEMENT}%`}`,
      )
      expect(rows.length).toBeGreaterThan(0)
    },
    { interval: 20 },
  )

describe('a list another save changes while this one is in flight', () => {
  it('is merged again by the series form', async () => {
    const seriesId = await weekly()
    const ran = justBefore(SERIES_ROW_UPDATE, () => setSeriesList(seriesId, [...OPENED, Z]))

    expect(await updateSeriesFor(OWNER, { id: seriesId, ...form(TYPED) })).not.toHaveProperty(
      'error',
    )

    expect(ran()).toBe(true)
    expect((await seriesRow(seriesId)).details).toEqual(BOTH)
  })

  it('refuses the series form, writing nothing, once it has moved every time', async () => {
    const seriesId = await weekly()
    const added = keepAdding(seriesId)

    expect(
      await updateSeriesFor(OWNER, { id: seriesId, title: 'Renamed', ...form(TYPED) }),
    ).toEqual({ error: SERIES_CHANGED })

    expect(added()).toBe(MERGE_TRIES)
    const row = await seriesRow(seriesId)
    expect(row.title).toBe('Weekly')
    expect(row.details).toEqual([...OPENED, ...[0, 1, 2].map((n) => note(`z${String(n)}`, 'late'))])
  })

  it('refuses the series form when its sharing was made stricter too', async () => {
    const seriesId = await weekly()
    await db.update(eventSeries).set({ visibility: 'public' }).where(eq(eventSeries.id, seriesId))
    const ran = justBefore(SERIES_ROW_UPDATE, () =>
      db
        .update(eventSeries)
        .set({ visibility: 'private', details: [...OPENED, Z] })
        .where(eq(eventSeries.id, seriesId)),
    )

    expect(
      await updateSeriesFor(OWNER, { id: seriesId, visibility: 'friends', ...form(TYPED) }),
    ).toEqual({ error: SERIES_CHANGED })

    expect(ran()).toBe(true)
    const row = await seriesRow(seriesId)
    expect(row.visibility).toBe('private')
    expect(row.details).toEqual([...OPENED, Z])
  })

  const editAllOf = (eventId: string, values: Record<string, unknown>) =>
    updateSeriesOccurrencesFor(OWNER, { eventId, fields: values })

  it.each([
    ['another "All in series" save', (eventId: string) => editAllOf(eventId, form([...OPENED, Z]))],
    ['a save of the edited event alone', (eventId: string) => save(eventId, form([...OPENED, Z]))],
  ])('is merged again by "All in series" after %s', async (_, other) => {
    const seriesId = await weekly()
    const [first, second] = await sessions(seriesId)
    const ran = justBefore(SERIES_ROW_UPDATE, () => other(first!.id))

    expect(await editAllOf(first!.id, form(TYPED))).not.toHaveProperty('error')

    expect(ran()).toBe(true)
    for (const id of [first!.id, second!.id]) expect(await eventDetails(id)).toEqual(BOTH)
    expect((await seriesRow(seriesId)).details).toEqual(BOTH)
  })

  it('refuses "All in series", writing nothing, once it has moved every time', async () => {
    const seriesId = await weekly()
    const [first] = await sessions(seriesId)
    const added = keepAdding(seriesId)

    expect(await editAllOf(first!.id, { title: 'Renamed', ...form(TYPED) })).toEqual({
      error: SERIES_EDIT_FAILED,
    })

    expect(added()).toBe(MERGE_TRIES)
    for (const row of await sessions(seriesId)) {
      expect(row.title).toBe('Weekly')
      expect(row.details).toEqual(OPENED)
    }
  })

  it('holds the edited row from its check until "All in series" commits', async () => {
    const seriesId = await weekly()
    const [first] = await sessions(seriesId)
    const held = holdAfter(SERIES_ROW_UPDATE, (statement) =>
      statement.startsWith('select 1 / (count(*)'),
    )

    const editing = editAllOf(first!.id, form(TYPED))
    await untilHeld()
    await save(first!.id, form([...OPENED, Z]))

    expect(await editing).not.toHaveProperty('error')
    expect(held.refused).toEqual([])
    expect(await eventDetails(first!.id)).toEqual(BOTH)
  })
})

const LATER = note('later', 'added to the series', true)
const RETYPED = [note('x', 'x two'), OPENED[1]!]

const sessionRows = async (seriesId: string): Promise<unknown[]> =>
  (await sessions(seriesId)).map(({ visibility, details }) => ({ visibility, details }))

// A list edit of every session, from a form that never showed the series' `LATER`.
async function editAllAfterSeriesAdded(fields: Record<string, unknown> = {}): Promise<string> {
  const seriesId = await weekly()
  const [first] = await sessions(seriesId)
  await setSeriesList(seriesId, [...OPENED, LATER])

  expect(
    await updateSeriesOccurrencesFor(OWNER, {
      eventId: first!.id,
      fields: { ...form(RETYPED), ...fields },
    }),
  ).not.toHaveProperty('error')
  return seriesId
}

describe('a block only the series has', () => {
  it('stays on the series through "All in series", and reaches no session', async () => {
    const seriesId = await editAllAfterSeriesAdded()

    expect((await seriesRow(seriesId)).details).toEqual([...RETYPED, LATER])
    for (const row of await sessionRows(seriesId)) {
      expect(row).toEqual({ visibility: 'private', details: RETYPED })
    }
  })

  it('stays unshared under a looser visibility sent', async () => {
    const seriesId = await editAllAfterSeriesAdded({ visibility: 'friends' })

    expect((await seriesRow(seriesId)).details).toEqual([...RETYPED, { ...LATER, shared: false }])
    for (const row of await sessionRows(seriesId)) {
      expect(row).toEqual({ visibility: 'friends', details: RETYPED })
    }
  })

  it('goes once the person removes it from a list that showed it', async () => {
    const seriesId = await weekly([...OPENED, LATER])
    const [first] = await sessions(seriesId)

    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: first!.id,
        fields: form(OPENED, [...OPENED, LATER]),
      }),
    ).not.toHaveProperty('error')
    expect((await seriesRow(seriesId)).details).toEqual(OPENED)
  })

  // A series whose own list is `stored`, its edited session's list replaced by one
  // note, then retyped for "All in series".
  async function editAllOverOneNote(stored: DetailBlock[]): Promise<string> {
    const seriesId = await weekly(stored)
    const [first] = await sessions(seriesId)
    const mine = [note('mine', 'one')]
    await save(first!.id, form(mine, stored))

    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: first!.id,
        fields: form([note('mine', 'two')], mine),
      }),
    ).not.toHaveProperty('error')
    return seriesId
  }

  const numbered = (count: number): DetailBlock[] =>
    Array.from({ length: count }, (_, at) => note(`n${String(at)}`, 'kept'))

  const PLAN: DetailBlock = {
    id: 'ex',
    kind: 'exercise',
    shared: false,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: [{ id: 'a', name: 'A', dose: { kind: 'hold', holds: 3, holdSec: 10 }, cues: [] }],
        },
      ],
    },
  }

  it('is left out when the list would not fit with it', async () => {
    const seriesId = await editAllOverOneNote(numbered(20))

    expect((await seriesRow(seriesId)).details).toEqual([note('mine', 'two')])
  })

  it('is left out of a write that would not fit beside the plan', async () => {
    const seriesId = await editAllOverOneNote([PLAN, ...numbered(19)])

    expect((await seriesRow(seriesId)).details).toEqual([note('mine', 'two'), PLAN])
  })
})
