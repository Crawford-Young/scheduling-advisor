import { beforeAll, describe, expect, it, vi } from 'vitest'

// Sharing changes reach a series' sessions, against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"): what the
// signed-in e2e (series-sharing.spec.ts) cannot reach from the dialog. A
// weekday's own blocks, a removed block, an earlier end, and which rows are
// written at all. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events, eventSeries, users } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { wallClockToUtc } from '@/lib/series-generation'
import { updateSeriesFor } from '@/server/core/series'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '5a000000-0000-4000-8000-000000001100'
const OTHER = '5a000000-0000-4000-8000-000000001199'
const ZONE = 'America/New_York'
const MINUTES_PER_HOUR = 60
const HOUR_MS = 3_600_000
// 22:00 in New York is the next day in UTC, so a weekday read there would be wrong.
const START_HOUR = 22
// Months count from 0, as `Date` has them.
const JANUARY = 0
const DAYS_PER_WEEK = 7
const SUNDAY = 0
const MONDAY = 1
const YEARS_AHEAD = 1
const OLD_STAMP = new Date('2026-01-01T00:00:00.000Z')

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-sharing@example.test', name: 'Owner', username: 'pg_sharing' })
})

function note(id: string, shared: boolean): DetailBlock {
  return { id, kind: 'note', text: `Text ${id}`, shared }
}

/** 22:00 in New York on `weekday` of the week that starts on `year`'s first Sunday. */
function sessionStart(year: number, weekday: number): Date {
  const firstOfYear = new Date(Date.UTC(year, JANUARY, 1)).getUTCDay()
  const firstSunday = 1 + ((DAYS_PER_WEEK - firstOfYear) % DAYS_PER_WEEK)
  return wallClockToUtc(ZONE, year, JANUARY, firstSunday + weekday, START_HOUR, 0, 0, 0)
}

const THIS_YEAR = new Date().getUTCFullYear()
/** A Sunday and a Monday evening a year back (one done), and the same a year ahead. */
const ROWS = [
  { name: 'past Sunday', year: THIS_YEAR - YEARS_AHEAD, weekday: SUNDAY },
  { name: 'past Monday, done', year: THIS_YEAR - YEARS_AHEAD, weekday: MONDAY },
  { name: 'next Sunday', year: THIS_YEAR + YEARS_AHEAD, weekday: SUNDAY },
  { name: 'next Monday', year: THIS_YEAR + YEARS_AHEAD, weekday: MONDAY },
] as const
type RowName = (typeof ROWS)[number]['name']

interface Stored {
  readonly details?: readonly DetailBlock[]
  readonly dayVariants?: readonly DayVariant[]
  /** The blocks each row holds: the series' own unless named. */
  readonly rowDetails?: Partial<Record<RowName, readonly DetailBlock[]>>
}

/** A daily series shared with friends in every part, and its four rows, each stamped long ago. */
async function seed({ details = [], dayVariants = [], rowDetails = {} }: Stored): Promise<string> {
  const shared = {
    userId: OWNER,
    title: 'Evening walk',
    visibility: 'friends' as const,
    locationVisible: true,
    descriptionVisible: true,
  }
  const [series] = await db
    .insert(eventSeries)
    .values({
      ...shared,
      details,
      dayVariants,
      freq: 'daily',
      startMinutes: START_HOUR * MINUTES_PER_HOUR,
      durationMin: MINUTES_PER_HOUR,
      timeZone: ZONE,
      generatedThrough: sessionStart(THIS_YEAR + YEARS_AHEAD + 1, SUNDAY),
    })
    .returning({ id: eventSeries.id })
  await db.insert(events).values(
    ROWS.map(({ name, year, weekday }) => ({
      ...shared,
      seriesId: series!.id,
      description: name,
      startAt: sessionStart(year, weekday),
      endAt: new Date(sessionStart(year, weekday).getTime() + HOUR_MS),
      status: name === 'past Monday, done' ? ('completed' as const) : ('pending' as const),
      details: rowDetails[name] ?? details,
      sharingByHand: false,
      updatedAt: OLD_STAMP,
    })),
  )
  return series!.id
}

async function rowsOf(seriesId: string) {
  return db.select().from(events).where(eq(events.seriesId, seriesId)).orderBy(asc(events.startAt))
}

/** Each row's blocks as `id` or `id shared`, and whether the save wrote the row. */
async function blocksOf(seriesId: string): Promise<Record<string, readonly unknown[]>> {
  const rows = await rowsOf(seriesId)
  return Object.fromEntries(
    rows.map((row) => [
      row.description,
      [
        ...row.details.map((block) => (block.shared ? `${block.id} shared` : block.id)),
        row.updatedAt.getTime() === OLD_STAMP.getTime() ? 'not written' : 'written',
      ],
    ]),
  )
}

async function save(id: string, change: Record<string, unknown>): Promise<void> {
  expect(await updateSeriesFor(OWNER, { id, ...change })).toHaveProperty('data')
}

const SUNDAYS_LEFT = {
  'past Sunday': ['n1 shared', 'not written'],
  'next Sunday': ['n1 shared', 'not written'],
}

describe('a block switched off reaches the rows that weekday’s sessions are made from', () => {
  it('a weekday’s own block: that weekday’s rows alone, past and done ones too, in the series’ zone', async () => {
    const id = await seed({
      details: [note('n1', true)],
      dayVariants: [{ weekday: MONDAY, details: [note('n1', true), note('n2', true)] }],
      rowDetails: {
        'past Monday, done': [note('n2', true), note('n1', true)],
        'next Monday': [note('n1', true), note('n2', true)],
      },
    })

    await save(id, {
      dayVariants: [{ weekday: MONDAY, details: [note('n1', false), note('n2', true)] }],
    })

    expect(await blocksOf(id)).toEqual({
      ...SUNDAYS_LEFT,
      'past Monday, done': ['n2 shared', 'n1', 'written'],
      'next Monday': ['n1', 'n2 shared', 'written'],
    })
  })

  it('the series’ own block leaves a weekday that has its own blocks', async () => {
    const id = await seed({
      details: [note('n1', true)],
      dayVariants: [{ weekday: SUNDAY, details: [note('n1', true)] }],
    })

    await save(id, { details: [note('n1', false)] })

    expect(await blocksOf(id)).toEqual({
      ...SUNDAYS_LEFT,
      'past Monday, done': ['n1', 'written'],
      'next Monday': ['n1', 'written'],
    })
  })

  it.each([
    ['has no such block', []],
    ['has it unshared', [note('n1', false)]],
  ])(
    'the series’ own block reaches a session given it where the weekday’s list %s',
    async (_, details) => {
      const id = await seed({
        details: [note('n1', true)],
        dayVariants: [{ weekday: MONDAY, details }],
        rowDetails: { 'past Monday, done': [note('n2', true)] },
      })

      await save(id, { details: [note('n1', false)] })

      expect(await blocksOf(id)).toEqual({
        'past Sunday': ['n1', 'written'],
        'past Monday, done': ['n2 shared', 'not written'],
        'next Sunday': ['n1', 'written'],
        'next Monday': ['n1', 'written'],
      })
    },
  )

  it('the series’ own block switched on opens no session where the weekday’s list has none', async () => {
    const id = await seed({
      details: [note('n1', false)],
      dayVariants: [{ weekday: MONDAY, details: [] }],
    })

    await save(id, { details: [note('n1', true)], upcomingSharing: 'share' })

    expect(await blocksOf(id)).toMatchObject({
      'next Sunday': ['n1 shared', 'written'],
      'next Monday': ['n1', 'not written'],
    })
  })

  it('a weekday given its own blocks, one of them no longer shared', async () => {
    const id = await seed({ details: [note('n1', true)] })

    await save(id, { dayVariants: [{ weekday: MONDAY, details: [note('n1', false)] }] })

    expect(await blocksOf(id)).toEqual({
      ...SUNDAYS_LEFT,
      'past Monday, done': ['n1', 'written'],
      'next Monday': ['n1', 'written'],
    })
  })

  it('a weekday back on the series’ blocks, where one is not shared', async () => {
    const id = await seed({
      details: [note('n1', false)],
      dayVariants: [{ weekday: MONDAY, details: [note('n1', true)] }],
      // A Sunday opened by hand: the series never shared it there, so nothing was switched off.
      rowDetails: Object.fromEntries(ROWS.map(({ name }) => [name, [note('n1', true)]])),
    })

    await save(id, { dayVariants: [{ weekday: MONDAY }] })

    expect(await blocksOf(id)).toEqual({
      ...SUNDAYS_LEFT,
      'past Monday, done': ['n1', 'written'],
      'next Monday': ['n1', 'written'],
    })
  })

  it('two weekdays each switching off a block of their own, in one save', async () => {
    const both = [note('n1', true), note('n2', true)]
    const id = await seed({
      details: both,
      dayVariants: [
        { weekday: SUNDAY, details: both },
        { weekday: MONDAY, details: both },
      ],
    })

    await save(id, {
      dayVariants: [
        { weekday: SUNDAY, details: [note('n1', false), note('n2', true)] },
        { weekday: MONDAY, details: [note('n1', true), note('n2', false)] },
      ],
    })

    const sunday = ['n1', 'n2 shared', 'written']
    const monday = ['n1 shared', 'n2', 'written']
    expect(await blocksOf(id)).toEqual({
      'past Sunday': sunday,
      'next Sunday': sunday,
      'past Monday, done': monday,
      'next Monday': monday,
    })
  })

  it('writes no row that has no such block, or has it unshared', async () => {
    const id = await seed({
      details: [note('n1', true)],
      rowDetails: {
        'past Sunday': [],
        'past Monday, done': [note('n1', false), note('own', true)],
      },
    })

    await save(id, { details: [note('n1', false)] })

    expect(await blocksOf(id)).toEqual({
      'past Sunday': ['not written'],
      'past Monday, done': ['n1', 'own shared', 'not written'],
      'next Sunday': ['n1', 'written'],
      'next Monday': ['n1', 'written'],
    })
  })

  it('a block removed from the series stays on its rows as it is', async () => {
    const id = await seed({ details: [note('n1', true), note('n2', true)] })

    await save(id, { details: [note('n2', true)] })

    const kept = ['n1 shared', 'n2 shared', 'not written']
    expect(await blocksOf(id)).toEqual(Object.fromEntries(ROWS.map(({ name }) => [name, kept])))
  })
})

type RowChange = Partial<(typeof events)['$inferInsert']>

/** The series with `rows` set by hand on the named ones, each still stamped long ago. */
async function seedByHand(rows: Partial<Record<RowName, RowChange>>, stored: Stored = {}) {
  const id = await seed(stored)
  for (const [name, change] of Object.entries(rows)) {
    await db
      .update(events)
      .set({ ...change, updatedAt: OLD_STAMP })
      .where(and(eq(events.seriesId, id), eq(events.description, name)))
  }
  return id
}

/** Each row's level and the parts it shares, and whether the save wrote the row. */
async function sharingOf(seriesId: string): Promise<Record<string, string>> {
  const rows = await rowsOf(seriesId)
  return Object.fromEntries(
    rows.map((row) => [
      row.description,
      [
        row.visibility,
        ...(row.locationVisible ? ['location'] : []),
        ...(row.descriptionVisible ? ['description'] : []),
        ...row.details.filter((block) => block.shared).map((block) => block.id),
        row.updatedAt.getTime() === OLD_STAMP.getTime() ? '(not written)' : '(written)',
      ].join(' '),
    ]),
  )
}

const onEveryRow = (sharing: string) => Object.fromEntries(ROWS.map(({ name }) => [name, sharing]))

describe('each part a save makes stricter', () => {
  it.each([
    ['the location', { locationVisible: false }, 'friends description (written)'],
    ['the description', { descriptionVisible: false }, 'friends location (written)'],
  ])('%s switched off goes off on every row', async (_, change, expected) => {
    const id = await seed({})

    await save(id, change)

    expect(await sharingOf(id)).toEqual(onEveryRow(expected))
  })

  it('a row that one part of the save reaches keeps what it has stricter in the others', async () => {
    const id = await seedByHand({
      // Reached by the location alone, by the description alone and by the level alone.
      'past Sunday': { visibility: 'private', descriptionVisible: false },
      'past Monday, done': { visibility: 'private', locationVisible: false },
      'next Sunday': { locationVisible: false, descriptionVisible: false },
      'next Monday': {
        visibility: 'private',
        locationVisible: false,
        descriptionVisible: false,
      },
    })

    await save(id, { visibility: 'busy', locationVisible: false, descriptionVisible: false })

    expect(await sharingOf(id)).toEqual({
      'past Sunday': 'private (written)',
      'past Monday, done': 'private (written)',
      'next Sunday': 'busy (written)',
      'next Monday': 'private (not written)',
    })
  })

  it('the location and a block switched off together, on rows that share only one of them', async () => {
    const id = await seedByHand(
      {
        'past Sunday': { details: [note('n1', false)] },
        'next Monday': { locationVisible: false },
      },
      { details: [note('n1', true)] },
    )

    await save(id, { locationVisible: false, details: [note('n1', false)] })

    expect(await sharingOf(id)).toEqual(onEveryRow('friends description (written)'))
  })

  it('leaves another person’s event that names the same series', async () => {
    const id = await seed({})
    await db
      .insert(users)
      .values({ id: OTHER, email: 'pg-other@example.test', name: 'Other', username: 'pg_other' })
    const [theirs] = await db
      .insert(events)
      .values({
        userId: OTHER,
        seriesId: id,
        title: 'Reading',
        visibility: 'friends',
        locationVisible: true,
        startAt: sessionStart(THIS_YEAR + YEARS_AHEAD, MONDAY),
        updatedAt: OLD_STAMP,
      })
      .returning()

    await save(id, { visibility: 'private', locationVisible: false })

    expect(await db.select().from(events).where(eq(events.id, theirs!.id))).toEqual([theirs])
  })
})

describe('a stricter level saved with an earlier end', () => {
  it('reaches the checked-in row the end takes out of the series', async () => {
    const id = await seed({})
    const checkedIn = (await rowsOf(id)).find((row) => row.description === 'next Monday')!
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checkedIn.id,
      seriesId: id,
      occurredAt: checkedIn.startAt!,
      results: [{ itemId: 'warm-up', status: 'done' }],
    })

    await save(id, { visibility: 'busy', until: sessionStart(THIS_YEAR + YEARS_AHEAD, SUNDAY) })

    const [left] = await db.select().from(events).where(eq(events.id, checkedIn.id))
    expect(left).toMatchObject({ seriesId: null, visibility: 'busy', startAt: checkedIn.startAt })
    const rows = await rowsOf(id)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((row) => row.visibility === 'busy')).toBe(true)
  })
})
