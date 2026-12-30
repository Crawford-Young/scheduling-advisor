import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// A rule edit that opens the series and leaves its upcoming sessions as they are
// (`upcomingSharing`, src/server/core/series-keep.ts), against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"): every session
// planned for one that stood shares what that one did, and only a new one takes
// the series' sharing. Whole sets of upcoming sessions are compared, by day.
// Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import { updateSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import {
  at,
  dayOf,
  FRIENDS,
  NEW_START_MINUTES,
  note,
  OWNER,
  pinToNoon,
  resetOwner,
  seedSeries,
  sessionOn,
  sessionsOf,
  shares,
  START_HOUR,
  weekdayOf,
} from './series-sharing-fixture'

const HAND = 10
const DAYS_PER_WEEK = 7
const HOUR_MS = 3_600_000
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
/** 07:00, a second time of every day. */
const SECOND = { slot: 1, startMinutes: 420, durationMin: 30 }
/** The series as seeded here: busy, the location off, one block of two shared. */
const CLOSED = {
  visibility: 'busy',
  locationVisible: false,
  details: [note('n1', true), note('n2', false)],
} as const
const SERIES = { ...CLOSED, details: [...CLOSED.details] }
/** One session closed further by hand. */
const BY_HAND = { visibility: 'private', descriptionVisible: false } as const
/** What the save shares: every part more than before. */
const OPEN = {
  visibility: 'friends',
  locationVisible: true,
  details: [note('n1', true), note('n2', true)],
}
const AS_SERIES = 'busy description n1'
const AS_HAND = 'private n1'
const NEW = shares(FRIENDS)

async function save(id: string, change: object): Promise<void> {
  expect(await updateSeriesFor(OWNER, { id, ...OPEN, ...change })).toHaveProperty('data')
}

const upcomingOf = async (seriesId: string): ReturnType<typeof sessionsOf> =>
  (await sessionsOf(seriesId)).filter(({ startAt }) => startAt! > new Date())

/** The days of the upcoming sessions, by what those share. */
async function daysBySharing(seriesId: string): Promise<Record<string, number[]>> {
  const days: Record<string, number[]> = {}
  for (const row of await upcomingOf(seriesId)) {
    ;(days[shares(row)] ??= []).push(dayOf(row.startAt!))
  }
  return days
}

const dayOfRow = ({ startAt }: { readonly startAt: Date | null }): number => dayOf(startAt!)

const upcomingDays = async (seriesId: string): Promise<number[]> =>
  Object.values(await daysBySharing(seriesId))
    .flat()
    .sort((a, b) => a - b)

const seedClosed = (hand: object = BY_HAND, more: object = {}): Promise<string> =>
  seedSeries({ series: SERIES, byHand: { [HAND]: hand }, ...more })

beforeAll(async () => {
  pinToNoon()
  await resetOwner()
})
afterAll(() => {
  vi.useRealTimers()
})

describe('a rule edit that opens the series and keeps its sessions as they are', () => {
  it.each([
    ['a new start time', { startMinutes: NEW_START_MINUTES }],
    ['another length', { durationMin: 90 }],
    [
      'a new start time and block texts',
      {
        startMinutes: NEW_START_MINUTES,
        details: OPEN.details.map((block) => ({ ...block, text: 'Other text' })),
      },
    ],
  ])('%s: every session shares what the one of its day did', async (_name, change) => {
    const seriesId = await seedClosed()
    const before = await daysBySharing(seriesId)
    expect(before).toEqual({
      [AS_SERIES]: (await upcomingDays(seriesId)).filter((day) => day !== HAND),
      [AS_HAND]: [HAND],
    })

    await save(seriesId, change)

    expect(await daysBySharing(seriesId)).toEqual(before)
  })

  it('a weekday taken out: the ones that stay, and the one its private session hands on to', async () => {
    const seriesId = await seedClosed()
    const before = await upcomingDays(seriesId)
    const out = weekdayOf(HAND)

    await save(seriesId, {
      freq: 'weekly',
      weekdays: EVERY_DAY.filter((weekday) => weekday !== out),
    })

    const after = await daysBySharing(seriesId)
    expect(after[AS_SERIES]).toEqual(before.filter((day) => weekdayOf(day) !== out))
    expect(after[NEW]).toBeUndefined()
  })

  it('a weekday added: its sessions are new, the others are as they were', async () => {
    const added = weekdayOf(HAND + 1)
    const seriesId = await seedSeries({ series: SERIES })
    await save(seriesId, {
      ...SERIES,
      freq: 'weekly',
      weekdays: EVERY_DAY.filter((weekday) => weekday !== added),
    })
    await db
      .update(events)
      .set(BY_HAND)
      .where(eq(events.id, (await sessionOn(seriesId, HAND)).id))
    const before = await daysBySharing(seriesId)

    await save(seriesId, { freq: 'weekly', weekdays: EVERY_DAY })

    const { [NEW]: fresh, ...rest } = await daysBySharing(seriesId)
    expect(rest).toEqual(before)
    expect(fresh!.length).toBeGreaterThan(1)
    expect(new Set(fresh!.map(weekdayOf))).toEqual(new Set([added]))
  })

  it('a later end: the sessions past the old one are new', async () => {
    const seriesId = await seedClosed()
    const until = at(HAND + DAYS_PER_WEEK, START_HOUR).toISOString()
    await save(seriesId, { ...SERIES, until })
    const before = await daysBySharing(seriesId)
    const last = Math.max(...(await upcomingDays(seriesId)))
    expect(before[AS_HAND]).toEqual([HAND])

    await save(seriesId, { until: null })
    await generateEvents(OWNER)

    const { [NEW]: fresh, ...rest } = await daysBySharing(seriesId)
    expect(rest).toEqual(before)
    expect(Math.min(...fresh!)).toBe(last + 1)
  })

  /** What the sessions of one time a day share, by day, up to where the series had any. */
  async function byDay(seriesId: string, slot: number, last: number): Promise<unknown> {
    const rows = (await upcomingOf(seriesId)).filter((row) => row.seriesSlot === slot)
    const days = rows.map((row) => [dayOfRow(row), shares(row)] as const)
    return Object.fromEntries(days.filter(([day]) => day > 0 && day <= last))
  }

  it.each([
    // As new, but for the day of a session closed by hand, whose cuts it takes.
    ['its own title', { title: 'Morning walk' }, NEW, 'private location n1 n2'],
    // No session shows a title more than the ones of that title do that day.
    ['the same title', {}, 'busy location description n1 n2', 'private location n1 n2'],
  ])('a second time added under %s: new sessions, the others as they were', async (...given) => {
    const [, title, added, addedByHand] = given
    const seriesId = await seedClosed()
    const days = (await upcomingDays(seriesId)).filter((day) => day > 0)
    const last = Math.max(...days)
    const before = await byDay(seriesId, 0, last)

    await save(seriesId, { expectedSlots: [], slots: [{ ...SECOND, ...title }] })

    expect(await byDay(seriesId, 0, last)).toEqual(before)
    expect(await byDay(seriesId, 1, last)).toEqual(
      Object.fromEntries(days.map((day) => [day, day === HAND ? addedByHand : added])),
    )
  })

  it('an end before the next session: none is left, and the save still ends', async () => {
    const seriesId = await seedClosed()

    await save(seriesId, { until: new Date(Date.now() + 1) })

    expect(await daysBySharing(seriesId)).toEqual({})
  })

  it('a session moved to another day and time keeps what it shared at the day it is of', async () => {
    const start = at(HAND + 1, NEW_START_MINUTES / 60)
    const seriesId = await seedClosed({
      ...BY_HAND,
      startAt: start,
      endAt: new Date(start.getTime() + HOUR_MS),
      movedFromAt: at(HAND, START_HOUR),
    })

    await save(seriesId, { startMinutes: NEW_START_MINUTES + 60 })

    const after = await daysBySharing(seriesId)
    expect(after[AS_HAND]).toContain(HAND)
    expect(after[NEW]).toBeUndefined()
  })

  it.each([
    ['fixed', { fixed: true }, {}, []],
    ['completed', { status: 'completed' }, {}, []],
    ['checked in', {}, { checkedIn: [HAND] }, []],
    // Moved there in Google from the day before, whose session it is.
    ['linked to Google', {}, { linked: [HAND] }, [HAND - 1]],
  ])('a session that is %s stays as it is, and so do the others', async (...given) => {
    const [, set, more, notMade] = given as [string, object, object, number[]]
    const seriesId = await seedClosed({ ...BY_HAND, ...set }, more)
    const before = await daysBySharing(seriesId)
    const { id } = await sessionOn(seriesId, HAND)

    await save(seriesId, { startMinutes: NEW_START_MINUTES })

    const rows = await sessionsOf(seriesId)
    expect(shares(rows.find((row) => row.id === id)!)).toBe(AS_HAND)
    const after = await daysBySharing(seriesId)
    expect(after[NEW]).toBeUndefined()
    expect(after[AS_SERIES]).toEqual(before[AS_SERIES]!.filter((day) => !notMade.includes(day)))
  })

  it('a weekday with its own blocks: its sessions keep what they share of those', async () => {
    const variant = (shared: boolean) => ({
      dayVariants: [{ weekday: weekdayOf(HAND), details: [note('own', shared)] }],
    })
    const seriesId = await seedSeries({ series: SERIES })
    await save(seriesId, { ...SERIES, ...variant(false), startMinutes: NEW_START_MINUTES - 1 })
    const before = await daysBySharing(seriesId)
    expect(before['busy description']).toContain(HAND)

    await save(seriesId, { startMinutes: NEW_START_MINUTES, ...variant(true) })

    expect(await daysBySharing(seriesId)).toEqual(before)
  })

  it.each([
    ['nothing else: they share as the series does', {}, AS_SERIES],
    [
      'a looser level: they share what the ones they stand for did',
      { visibility: 'friends' },
      'busy description',
    ],
  ])('a weekday with its own blocks changed for another, and %s', async (_name, more, expected) => {
    const [left, stays, comes] = [weekdayOf(HAND), weekdayOf(HAND + 3), weekdayOf(HAND + 1)]
    const seriesId = await seedSeries({ series: SERIES })
    await save(seriesId, { ...SERIES, freq: 'weekly', weekdays: [left, stays] })
    await save(seriesId, {
      ...SERIES,
      dayVariants: [{ weekday: left, details: [note('n1', false), note('n2', false)] }],
    })
    expect((await daysBySharing(seriesId))['busy description']).toContain(HAND)

    await save(seriesId, { ...SERIES, weekdays: [comes, stays], ...more })

    expect(shares(await sessionOn(seriesId, HAND + 1))).toBe(expected)
  })

  it('a weekday given a new time and no blocks of its own any more: it shares as the series does', async () => {
    const weekday = weekdayOf(HAND)
    const seriesId = await seedSeries({ series: SERIES })
    const own = [note('n1', false), note('n2', false)]
    await save(seriesId, { ...SERIES, dayVariants: [{ weekday, details: own }] })
    expect((await daysBySharing(seriesId))['busy description']).toContain(HAND)

    await save(seriesId, {
      ...SERIES,
      dayVariants: [{ weekday, startMinutes: NEW_START_MINUTES }],
    })

    expect(shares(await sessionOn(seriesId, HAND))).toBe(AS_SERIES)
  })
})
