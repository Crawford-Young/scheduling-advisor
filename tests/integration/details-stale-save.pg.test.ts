// A form sends its whole list of detail blocks. Saved over a list another tab
// changed since the form opened, the blocks the person did not touch stay as
// stored, on every path that sends a list.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { asc, eq } from 'drizzle-orm'

import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { changedDetails } from '@/lib/changed-sharing'
import { detailsBase } from '@/lib/details-merge'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'

import { resetDatabase } from '../e2e/support/database'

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
