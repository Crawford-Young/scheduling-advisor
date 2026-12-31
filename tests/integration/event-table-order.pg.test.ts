import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The Events list's groups and their order (#757, #802) against a real
// Postgres (docs/agents/testing-and-qa.md, "Postgres integration tests").
// Which group a row joins, each group's order and cap, and the per-week
// completion counts are all computed in SQL, so only Postgres can answer
// them: each case reads what `getEventTable` returns, with `now` passed in.
// Only the session (auth()) is mocked.

vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { DEFAULT_EVENTS_VIEW, EVENTS_GROUP_LIMIT, type EventsView } from '@/lib/events-view'
import { zonedWeekKey } from '@/lib/weekly-fit'
import {
  getEventTable,
  type EventTableData,
  type EventTableEntry,
} from '@/server/queries/event-table'
import { getSeriesEvents } from '@/server/queries/series-events'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '7a000000-0000-4000-8000-00000000007a'
const STRANGER = '7b000000-0000-4000-8000-00000000007b'
const CAPPED = '7c000000-0000-4000-8000-00000000007c'
const WEEKLY = '7d000000-0000-4000-8000-00000000007d'
const SWITCHED = '7e000000-0000-4000-8000-00000000007e'
const DECORATED = '7f000000-0000-4000-8000-00000000007f'
const ALL_DAY = '7f000000-0000-4000-8000-000000000080'
// Tuesday 2030-03-12; US clocks sprang forward on Sunday 2030-03-10.
const NOW = new Date('2030-03-12T12:00:00.000Z')
const NY = 'America/New_York'
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const HALF_HOUR_MIN = 30
const NINE_AM_MINUTES = 9 * 60
const TIE_HOURS = 5
const OVER_CAP = 5

function at(offsetMs: number): Date {
  return new Date(NOW.getTime() + offsetMs)
}

function signedInAs(userId: string): void {
  vi.mocked(auth).mockResolvedValue({ user: { id: userId } } as never)
}

async function read(
  userId: string,
  view: Partial<EventsView> = {},
  timeZone = 'UTC',
): Promise<EventTableData> {
  signedInAs(userId)
  return getEventTable({ ...DEFAULT_EVENTS_VIEW, ...view }, NOW, timeZone)
}

function titleOf(entry: EventTableEntry): string {
  return entry.kind === 'series' ? entry.series.title : entry.event.title
}

/** Each group's titles in order, with its count. */
async function groups(
  userId: string,
  view: Partial<EventsView> = {},
): Promise<Record<'upcoming' | 'recurring' | 'past', { titles: string[]; count: number }>> {
  const data = await read(userId, view)
  const shape = (group: EventTableData['past']): { titles: string[]; count: number } => ({
    titles: group.entries.map(titleOf),
    count: group.count,
  })
  return {
    upcoming: shape(data.upcoming),
    recurring: shape(data.recurring),
    past: shape(data.past),
  }
}

async function series(userId: string, title: string, until: Date | null = null): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId,
      title,
      freq: 'daily',
      startMinutes: NINE_AM_MINUTES,
      durationMin: HALF_HOUR_MIN,
      timeZone: 'UTC',
      until,
      generatedThrough: at(DAY_MS),
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

interface EventSeed {
  readonly userId: string
  readonly title: string
  readonly startAt: Date | null
  readonly seriesId?: string
  readonly status?: 'pending' | 'completed'
  /** Half an hour after the start unless given (null: no end). */
  readonly endAt?: Date | null
  readonly allDay?: boolean
  readonly tracked?: boolean
}

function eventValues(seed: EventSeed): typeof events.$inferInsert {
  return {
    userId: seed.userId,
    seriesId: seed.seriesId ?? null,
    title: seed.title,
    startAt: seed.startAt,
    endAt:
      seed.endAt !== undefined || seed.startAt === null
        ? (seed.endAt ?? null)
        : new Date(seed.startAt.getTime() + HALF_HOUR_MIN * MINUTE_MS),
    allDay: seed.allDay ?? false,
    status: seed.status ?? 'pending',
    tracked: seed.tracked ?? false,
  }
}

async function event(seed: EventSeed): Promise<void> {
  await db.insert(events).values(eventValues(seed))
}

// Completed sessions of WEEKLY's series around the spring-forward weekend:
// Saturday 23:30 EST is already Sunday in UTC, and Saturday 23:30 EDT a week
// later is too, so New York and UTC put them in different weeks.
const WEEK_SESSIONS = [
  '2030-03-02T15:00:00.000Z',
  '2030-03-02T20:00:00.000Z',
  '2030-03-10T04:30:00.000Z',
  '2030-03-10T05:30:00.000Z',
  '2030-03-10T07:30:00.000Z',
  '2030-03-11T14:00:00.000Z',
].map((iso) => new Date(iso))
let weeklySeries = ''

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values(
    [OWNER, STRANGER, CAPPED, WEEKLY, SWITCHED, DECORATED, ALL_DAY].map((id, index) => ({
      id,
      email: `pg-event-order-${index}@example.test`,
      name: `User ${index}`,
      username: `pg_eo_${index}`,
    })),
  )

  // Recurring, by next start: a series comes next at its earliest occurrence after now.
  const run = await series(OWNER, 'Run')
  await event({ userId: OWNER, seriesId: run, title: 'Run', startAt: at(-DAY_MS) })
  await event({ userId: OWNER, seriesId: run, title: 'Run', startAt: at(HOUR_MS) })
  await event({ userId: OWNER, seriesId: run, title: 'Run', startAt: at(3 * DAY_MS) })
  const yoga = await series(OWNER, 'Yoga')
  await event({ userId: OWNER, seriesId: yoga, title: 'Yoga', startAt: at(TIE_HOURS * HOUR_MS) })
  // Its end has passed, but an occurrence is still ahead: still recurring.
  const late = await series(OWNER, 'Late end', at(-HOUR_MS))
  await event({ userId: OWNER, seriesId: late, title: 'Late end', startAt: at(2 * HOUR_MS) })
  // No end, nothing ahead: recurring, after those with a next start, by title.
  // Another user's row naming it must not give it one.
  const swim = await series(OWNER, 'Swim')
  await event({ userId: OWNER, seriesId: swim, title: 'Swim', startAt: at(-5 * DAY_MS) })
  await event({ userId: STRANGER, seriesId: swim, title: 'Planted', startAt: at(MINUTE_MS) })
  await series(OWNER, 'empty series')

  // Past series: ended, with nothing of the owner's ahead (a planted row does not count).
  const course = await series(OWNER, 'Course', at(-DAY_MS))
  await event({ userId: OWNER, seriesId: course, title: 'Course', startAt: at(-5 * DAY_MS) })
  await event({ userId: OWNER, seriesId: course, title: 'Course', startAt: at(-2 * DAY_MS) })
  const ended = await series(OWNER, 'Ended', at(-3 * DAY_MS))
  await event({ userId: OWNER, seriesId: ended, title: 'Ended', startAt: at(-4 * DAY_MS) })
  await event({ userId: STRANGER, seriesId: ended, title: 'Planted', startAt: at(MINUTE_MS) })

  // Upcoming one-offs by start, ties by title with case aside, then the timeless.
  // A one-off stays until it ends: today's all-day to-do (stored as the day's
  // 00:00 to 23:59) and a meeting under way both started before now.
  await event({
    userId: OWNER,
    title: 'All day today',
    startAt: new Date('2030-03-12T00:00:00.000Z'),
    endAt: new Date('2030-03-12T23:59:00.000Z'),
    allDay: true,
  })
  await event({ userId: OWNER, title: 'In progress', startAt: at(-HOUR_MS), endAt: at(HOUR_MS) })
  await event({ userId: OWNER, title: 'Dentist', startAt: at(2 * HOUR_MS) })
  await event({ userId: OWNER, title: 'Beta', startAt: at(TIE_HOURS * HOUR_MS) })
  await event({ userId: OWNER, title: 'alpha', startAt: at(TIE_HOURS * HOUR_MS) })
  await event({ userId: OWNER, title: 'No time', startAt: null })

  // Past one-offs, most recent first: done ahead of time, ending right now,
  // over earlier today, one with no end (over at its start), then a to-do done
  // with no time at all.
  await event({
    userId: OWNER,
    title: 'Completed call',
    startAt: at(HALF_HOUR_MIN * MINUTE_MS),
    status: 'completed',
  })
  await event({ userId: OWNER, title: 'Ends now', startAt: at(-HALF_HOUR_MIN * MINUTE_MS) })
  await event({ userId: OWNER, title: 'Past lunch', startAt: at(-HOUR_MS) })
  await event({ userId: OWNER, title: 'No end', startAt: at(-2 * HOUR_MS), endAt: null })
  await event({ userId: OWNER, title: 'Done to-do', startAt: null, status: 'completed' })

  // More upcoming one-offs than one group shows.
  await db.insert(events).values(
    Array.from({ length: EVENTS_GROUP_LIMIT + OVER_CAP }, (_, index) =>
      eventValues({
        userId: CAPPED,
        title: `Item ${String(index).padStart(3, '0')}`,
        startAt: at((index + 1) * HOUR_MS),
      }),
    ),
  )

  // Series whose next occurrence is all-day, timed, with no end, or kept by a merged series.
  const dayEnd = at(2 * DAY_MS - MINUTE_MS)
  const seedNext = async (
    seriesId: string,
    userId: string,
    startAt: Date,
    endAt?: Date | null,
  ): Promise<void> =>
    event({ userId, seriesId, title: 'Next', startAt, endAt, allDay: endAt !== undefined })
  const restDay = await series(ALL_DAY, 'Rest day')
  await seedNext(restDay, ALL_DAY, at(-DAY_MS), at(-MINUTE_MS))
  await seedNext(restDay, STRANGER, at(MINUTE_MS), at(HOUR_MS))
  await seedNext(restDay, ALL_DAY, at(2 * DAY_MS))
  await seedNext(restDay, ALL_DAY, at(DAY_MS), dayEnd)
  const timedFirst = await series(ALL_DAY, 'Timed first')
  await seedNext(timedFirst, ALL_DAY, at(DAY_MS), dayEnd)
  await seedNext(timedFirst, ALL_DAY, at(HOUR_MS))
  await seedNext(await series(ALL_DAY, 'No end'), ALL_DAY, at(DAY_MS), null)
  const target = await series(ALL_DAY, 'Merged')
  const source = await series(ALL_DAY, 'Merged away', at(-DAY_MS))
  await db.update(eventSeries).set({ mergedIntoId: target }).where(eq(eventSeries.id, source))
  await seedNext(target, ALL_DAY, at(2 * DAY_MS))
  await seedNext(source, ALL_DAY, at(DAY_MS), dayEnd)

  weeklySeries = await series(WEEKLY, 'Weekly')
  for (const startAt of WEEK_SESSIONS) {
    await event({
      userId: WEEKLY,
      seriesId: weeklySeries,
      title: 'Weekly',
      startAt,
      status: 'completed',
    })
  }
  // None of these count: pending, no time, or another user's row.
  await event({ userId: WEEKLY, seriesId: weeklySeries, title: 'Weekly', startAt: at(-HOUR_MS) })
  await event({
    userId: WEEKLY,
    seriesId: weeklySeries,
    title: 'Weekly',
    startAt: null,
    status: 'completed',
  })
  await event({
    userId: STRANGER,
    seriesId: weeklySeries,
    title: 'Planted',
    startAt: at(-HOUR_MS),
    status: 'completed',
  })

  // A series tracked part-way through a week: two sessions done while
  // tracked, one done before tracking was switched on (#798).
  const switched = await series(SWITCHED, 'Switched')
  for (const [startAt, tracked] of [
    [at(-DAY_MS), true],
    [at(-2 * HOUR_MS), true],
    [at(-DAY_MS - HOUR_MS), false],
  ] as const) {
    await event({
      userId: SWITCHED,
      seriesId: switched,
      title: 'Switched',
      startAt,
      status: 'completed',
      tracked,
    })
  }

  // Titles led by emoji, punctuation or spaces, in every group (name sort).
  // The warning sign carries a variation selector; two share a name, to be
  // ordered by date.
  const upcomingTitles = [
    '🚲 Bakery run',
    '(draft) Zumba',
    '  "Éclair" tasting',
    '⚠️ Allotment',
    '👨‍👩‍👧 Cousins',
    'Dentist',
    '...Bakery run',
    '🎉',
    'Zoo trip',
    '🇬🇷 Ελλάδα',
  ]
  for (const [index, title] of upcomingTitles.entries()) {
    await event({ userId: DECORATED, title, startAt: at((index + 1) * HOUR_MS) })
  }
  await series(DECORATED, '🧘 Stretch')
  await series(DECORATED, 'Aquafit')
  await event({ userId: DECORATED, title: '~ Yard sale', startAt: at(-DAY_MS) })
  await event({ userId: DECORATED, title: '🎨 Art class', startAt: at(-2 * DAY_MS) })
  await series(DECORATED, '# Museum', at(-DAY_MS))
  await event({ userId: DECORATED, title: '« Émile visit', startAt: at(-3 * DAY_MS) })
})

beforeEach(() => {
  vi.mocked(auth).mockReset()
})

/** The JS week keys of WEEKLY's sessions in `timeZone`, counted. */
function expectedWeeks(timeZone: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const startAt of WEEK_SESSIONS) {
    const key = zonedWeekKey(startAt, timeZone)
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

function weeksOf(data: EventTableData): Record<string, number> {
  return Object.fromEntries(
    data.weekCounts
      .filter((row) => row.seriesId === weeklySeries)
      .map((row) => [row.week, row.count]),
  )
}

describe('the Events list, in groups', () => {
  it('splits every row into Upcoming, Recurring and Past, each in its own order', async () => {
    expect(await groups(OWNER, { past: true })).toEqual({
      upcoming: {
        titles: ['All day today', 'In progress', 'Dentist', 'alpha', 'Beta', 'No time'],
        count: 6,
      },
      recurring: { titles: ['Run', 'Late end', 'Yoga', 'empty series', 'Swim'], count: 5 },
      past: {
        titles: [
          'Completed call',
          'Ends now',
          'Past lunch',
          'No end',
          'Course',
          'Ended',
          'Done to-do',
        ],
        count: 7,
      },
    })
  })

  it('sorted by name: every group A–Z by title, case aside, with the same counts', async () => {
    expect(await groups(OWNER, { sort: 'name', past: true })).toEqual({
      upcoming: {
        titles: ['All day today', 'alpha', 'Beta', 'Dentist', 'In progress', 'No time'],
        count: 6,
      },
      recurring: { titles: ['empty series', 'Late end', 'Run', 'Swim', 'Yoga'], count: 5 },
      past: {
        titles: [
          'Completed call',
          'Course',
          'Done to-do',
          'Ended',
          'Ends now',
          'No end',
          'Past lunch',
        ],
        count: 7,
      },
    })
  })

  it('sorted by name: leading emoji, punctuation and spaces do not count', async () => {
    const sorted = await groups(DECORATED, { sort: 'name', past: true })

    expect(sorted.upcoming.titles).toEqual([
      '🎉',
      '⚠️ Allotment',
      '🚲 Bakery run',
      '...Bakery run',
      '👨‍👩‍👧 Cousins',
      'Dentist',
      '(draft) Zumba',
      '  "Éclair" tasting',
      'Zoo trip',
      '🇬🇷 Ελλάδα',
    ])
    expect(sorted.recurring.titles).toEqual(['Aquafit', '🧘 Stretch'])
    expect(sorted.past.titles).toEqual(['🎨 Art class', '« Émile visit', '# Museum', '~ Yard sale'])
  })

  // An accented initial sorts with its base letter whatever the database's
  // ctype, and a title with no Latin letter keeps its letters (so it is not
  // an empty key, which would lead the list).
  it('sorted by name: accented and non-Latin initials do not depend on the database locale', async () => {
    const { titles } = (await groups(DECORATED, { sort: 'name' })).upcoming
    const place = (title: string): number => titles.indexOf(title)

    expect(place('  "Éclair" tasting')).toBeGreaterThan(place('Dentist'))
    expect(place('  "Éclair" tasting')).toBeLessThan(place('Zoo trip'))
    expect(place('🇬🇷 Ελλάδα')).toBe(titles.length - 1)
  })

  it('Past closed: its count, but none of its rows', async () => {
    const { past } = await groups(OWNER)

    expect(past).toEqual({ titles: [], count: 7 })
  })

  it('reads the next start from SQL, never from another user’s row', async () => {
    const { recurring } = await read(OWNER)
    const nextOf = (title: string): string | null => {
      const entry = recurring.entries.find((row) => row.series.title === title)
      return entry?.nextStart?.toISOString() ?? null
    }

    expect(nextOf('Run')).toBe(at(HOUR_MS).toISOString())
    expect(nextOf('Swim')).toBeNull()
  })

  it('a next occurrence that is all-day comes with its end, a timed one without', async () => {
    const { recurring } = await read(ALL_DAY)
    const next = Object.fromEntries(
      recurring.entries.map((row) => [row.series.title, [row.nextStart, row.nextAllDayEnd]]),
    )

    expect(next).toEqual({
      // The one that comes first decides, and the planted row of another user never does.
      'Rest day': [at(DAY_MS), at(2 * DAY_MS - MINUTE_MS)],
      'Timed first': [at(HOUR_MS), null],
      'No end': [at(DAY_MS), at(DAY_MS)],
      // An occurrence kept by a series merged into it counts as its own.
      Merged: [at(DAY_MS), at(2 * DAY_MS - MINUTE_MS)],
    })
  })

  it('keeps the groups under the type filters', async () => {
    expect(await groups(OWNER, { type: 'repeating', past: true })).toEqual({
      upcoming: { titles: [], count: 0 },
      recurring: { titles: ['Run', 'Late end', 'Yoga', 'empty series', 'Swim'], count: 5 },
      past: { titles: ['Course', 'Ended'], count: 2 },
    })
    expect(await groups(OWNER, { type: 'one-off', past: true })).toEqual({
      upcoming: {
        titles: ['All day today', 'In progress', 'Dentist', 'alpha', 'Beta', 'No time'],
        count: 6,
      },
      recurring: { titles: [], count: 0 },
      past: {
        titles: ['Completed call', 'Ends now', 'Past lunch', 'No end', 'Done to-do'],
        count: 5,
      },
    })
  })

  it('searches across every group', async () => {
    expect(await groups(OWNER, { q: 'e', past: true })).toEqual({
      upcoming: { titles: ['In progress', 'Dentist', 'Beta', 'No time'], count: 4 },
      recurring: { titles: ['Late end', 'empty series'], count: 2 },
      past: {
        titles: ['Completed call', 'Ends now', 'No end', 'Course', 'Ended', 'Done to-do'],
        count: 6,
      },
    })
  })

  it('caps a group at EVENTS_GROUP_LIMIT rows, soonest first, and still counts them all', async () => {
    const { upcoming } = await read(CAPPED)

    expect(upcoming.count).toBe(EVENTS_GROUP_LIMIT + OVER_CAP)
    expect(upcoming.entries).toHaveLength(EVENTS_GROUP_LIMIT)
    expect(titleOf(upcoming.entries[0]!)).toBe('Item 000')
    expect(titleOf(upcoming.entries.at(-1)!)).toBe(`Item ${EVENTS_GROUP_LIMIT - 1}`)
  })

  it("never lists another user's rows", async () => {
    const data = await read(STRANGER, { past: true })

    expect(data.upcoming.count + data.recurring.count + data.past.count).toBe(0)
    expect(data.weekCounts).toEqual([])
  })
})

describe('per-week completions', () => {
  it("keys each week by its Sunday in the viewer's zone, as zonedWeekKey does, across DST", async () => {
    const data = await read(WEEKLY, {}, NY)

    expect(data.weekZone).toBe(NY)
    expect(weeksOf(data)).toEqual(expectedWeeks(NY))
    // The zone decides the week: New York and UTC split these sessions apart.
    expect(expectedWeeks(NY)).not.toEqual(expectedWeeks('UTC'))
  })

  it('counts the same sessions in UTC weeks for a UTC viewer', async () => {
    expect(weeksOf(await read(WEEKLY, {}, 'UTC'))).toEqual(expectedWeeks('UTC'))
  })

  it('counts every completed session for the week, but only those done tracked toward the streak (#798)', async () => {
    const data = await read(SWITCHED, {}, 'UTC')

    expect(data.weekCounts).toEqual([
      {
        seriesId: data.recurring.entries[0]!.series.id,
        week: zonedWeekKey(NOW, 'UTC'),
        count: 3,
        trackedCount: 2,
      },
    ])
  })

  it('keys the weeks in a zone Postgres was built without', async () => {
    const data = await read(WEEKLY, {}, 'Asia/Calcutta')

    expect(data.weekZone).not.toBe('UTC')
    expect(weeksOf(data)).toEqual(expectedWeeks('Asia/Calcutta'))
    // 20:00 UTC on the first Saturday is Sunday there, so a week of its own.
    expect(expectedWeeks('Asia/Calcutta')).not.toEqual(expectedWeeks('UTC'))
  })

  it('a zone nobody knows falls back to UTC weeks instead of failing', async () => {
    const data = await read(WEEKLY, {}, 'Mars/Olympus_Mons')

    expect(data.weekZone).toBe('UTC')
    expect(weeksOf(data)).toEqual(expectedWeeks('UTC'))
    expect(data.recurring.entries.map(titleOf)).toEqual(['Weekly'])
  })
})

describe('getEventTable session counts against Postgres', () => {
  const COUNTED = '8a000000-0000-4000-8000-00000000008a'

  it('counts each series as its expanded list does, merged members included, one user only', async () => {
    await db.insert(users).values({
      id: COUNTED,
      email: 'pg-event-counts@example.test',
      name: 'Counted',
      username: 'pg_eo_counted',
    })
    const merged = await series(COUNTED, 'Merged')
    const middle = await series(COUNTED, 'Middle', at(-DAY_MS))
    const first = await series(COUNTED, 'First', at(-DAY_MS))
    await db.update(eventSeries).set({ mergedIntoId: merged }).where(eq(eventSeries.id, middle))
    await db.update(eventSeries).set({ mergedIntoId: middle }).where(eq(eventSeries.id, first))
    const one = async (seriesId: string, startAt: Date | null): Promise<void> =>
      event({ userId: COUNTED, seriesId, title: 'x', startAt })
    await one(merged, at(DAY_MS))
    await one(merged, at(2 * DAY_MS))
    await one(merged, at(-MINUTE_MS)) // under way: still upcoming
    await one(merged, null)
    await one(middle, at(-DAY_MS))
    await one(first, at(-2 * DAY_MS))
    await one(first, at(-3 * DAY_MS))
    await event({ userId: STRANGER, seriesId: merged, title: 'Planted', startAt: at(DAY_MS) })

    const data = await read(COUNTED)
    const totals = data.sessionCounts.reduce(
      (sum, row) => ({
        seriesIds: sum.seriesIds.add(row.seriesId),
        upcoming: sum.upcoming + row.upcoming,
        past: sum.past + row.past,
      }),
      { seriesIds: new Set<string>(), upcoming: 0, past: 0 },
    )

    expect([...totals.seriesIds]).toEqual([merged])
    expect(totals).toMatchObject({ upcoming: 4, past: 3 })
    const listed = await getSeriesEvents({ seriesId: merged, upcoming: 5, past: 5 }, NOW)
    expect([listed!.upcoming.count, listed!.past.count]).toEqual([totals.upcoming, totals.past])
  })
})
