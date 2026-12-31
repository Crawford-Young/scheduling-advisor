import { beforeAll, describe, expect, it, vi } from 'vitest'

// A save that opens a series up leaves the upcoming sessions as they are unless
// it says to share them too (`upcomingSharing`), against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). Sharing them
// too: series-sharing-open-up.pg.test.ts. Only `next/cache` and `server-only`
// are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Sharing } from '@/lib/sharing-strictness'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  dayOf,
  FRIENDS,
  note,
  OWNER,
  resetOwner,
  seedSeries,
  seriesRow,
  sessionOn,
  sessionsOf,
  shares,
} from './series-sharing-fixture'

const EDITED = 3
const HAND = 10
/** 07:00, the second time of a day. */
const SECOND_MINUTES = 420

type Change = Partial<Omit<Sharing, 'details'>> & { readonly details?: DetailBlock[] }
type Upcoming = 'keep' | 'share' | undefined

const chosen = (upcomingSharing: Upcoming) =>
  upcomingSharing === undefined ? {} : { upcomingSharing }

/** Every way a person, or the guarded callers, change a whole series' sharing. */
const PATHS = [
  {
    name: 'the series form',
    save: async (seriesId: string, change: Change, upcoming: Upcoming): Promise<void> => {
      expect(
        await updateSeriesFor(OWNER, { id: seriesId, ...change, ...chosen(upcoming) }),
      ).toHaveProperty('data')
    },
  },
  ...[{}, { unlessFixed: true }].map((options) => ({
    name: `"All in series" ${JSON.stringify(options)}`,
    save: async (seriesId: string, change: Change, upcoming: Upcoming): Promise<void> => {
      const eventId = (await sessionsOn(seriesId, EDITED))[0]!.id
      expect(
        await updateSeriesOccurrencesFor(
          OWNER,
          { eventId, fields: change, ...chosen(upcoming) },
          options,
        ),
      ).toHaveProperty('data')
    },
  })),
] as const

/** Each part a save can open, closed and opened again. */
const PARTS: readonly { readonly name: string; readonly closed: Change; readonly open: Change }[] =
  [
    { name: 'the level', closed: { visibility: 'private' }, open: { visibility: 'friends' } },
    { name: 'the location', closed: { locationVisible: false }, open: { locationVisible: true } },
    {
      name: 'the description',
      closed: { descriptionVisible: false },
      open: { descriptionVisible: true },
    },
    {
      name: 'a block',
      closed: { details: [note('n1', false), note('n2', true)] },
      open: { details: [note('n1', true), note('n2', true)] },
    },
  ]

/** What every upcoming session shares, by its day. */
async function upcomingShares(seriesId: string): Promise<Record<number, string>> {
  const rows = (await sessionsOf(seriesId)).filter(({ startAt }) => startAt! > new Date())
  return Object.fromEntries(rows.map((row) => [dayOf(row.startAt!), shares(row)]))
}

/** The series with a second time a day, and the sessions of both times. */
async function seedTwice(): Promise<string> {
  const seriesId = await seedSeries()
  expect(
    await updateSeriesFor(OWNER, {
      id: seriesId,
      expectedSlots: [],
      slots: [{ slot: 1, startMinutes: SECOND_MINUTES, durationMin: 30 }],
    }),
  ).toHaveProperty('data')
  return seriesId
}

async function sessionsOn(seriesId: string, day: number): ReturnType<typeof sessionsOf> {
  return (await sessionsOf(seriesId)).filter((row) => dayOf(row.startAt!) === day)
}

/** What every session shares, past ones too, by its id. */
async function sharesById(seriesId: string): Promise<Record<string, string>> {
  return Object.fromEntries((await sessionsOf(seriesId)).map((row) => [row.id, shares(row)]))
}

beforeAll(resetOwner)

describe.each(PATHS)('a series closed and opened again through $name', ({ save }) => {
  describe.each(PARTS)('in $name', ({ closed, open }) => {
    it.each([undefined, 'keep'] as const)(
      'keeps every upcoming session as it was (upcomingSharing: %s)',
      async (upcoming) => {
        const seriesId = await seedSeries()
        const { id } = await sessionOn(seriesId, HAND)
        await db.update(events).set(closed).where(eq(events.id, id))
        await save(seriesId, closed, undefined)
        const before = await upcomingShares(seriesId)
        const opened = shares({ ...FRIENDS, ...open })
        expect(Object.values(before)).not.toContain(opened)

        await save(seriesId, open, upcoming)

        expect(await upcomingShares(seriesId)).toEqual(before)
        expect(shares(await seriesRow(seriesId))).toBe(opened)
      },
    )
  })

  it('keeps one session apart in place, description and note, with a second time a day', async () => {
    const off = {
      locationVisible: false,
      descriptionVisible: false,
      details: [note('n1', false), note('n2', false)],
    }
    const on = {
      locationVisible: true,
      descriptionVisible: true,
      details: [note('n1', true), note('n2', true)],
    }
    const seriesId = await seedTwice()
    const [hand] = await sessionsOn(seriesId, HAND)
    await db.update(events).set(off).where(eq(events.id, hand!.id))
    await save(seriesId, off, undefined)
    const before = await sharesById(seriesId)

    await save(seriesId, on, undefined)

    expect(await sharesById(seriesId)).toEqual(before)
    expect(before[hand!.id]).toBe(shares({ ...FRIENDS, ...off }))
    expect(shares(await seriesRow(seriesId))).toBe(shares(FRIENDS))
  })
})
