import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The reads of the events added to a series (cybond-specs#46,
// docs/agents/series-and-habits.md), on a real Postgres: the Events page's
// lists and counts, the opened series, and what "Add to series" offers, which
// must be what the server takes. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  seriesMerges,
  users,
} from '@/db/schema'
import { DEFAULT_EVENTS_VIEW, SERIES_EVENTS_FIRST } from '@/lib/events-view'
import { addToSeriesFor, takeOutOfSeriesFor } from '@/server/core/series-added'
import { mergeSeriesFor } from '@/server/core/series-merge'
import { getEventTable } from '@/server/queries/event-table'
import { getAddChoices } from '@/server/queries/series-added'
import { getSeriesEvents } from '@/server/queries/series-events'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '46c00000-0000-4000-8000-000000000046'
const OTHER = '46d00000-0000-4000-8000-000000000046'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const TUESDAY = 2
const START_MINUTES = 540
const DURATION_MIN = 30
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const NOW = new Date()
const ALL_GROUPS = { ...DEFAULT_EVENTS_VIEW, past: true }

type NewEvent = Partial<typeof events.$inferInsert>

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-46c@example.test', name: 'Owner', username: 'pg_46c' },
    { id: OTHER, email: 'pg-46d@example.test', name: 'Other', username: 'pg_46d' },
  ])
})

beforeEach(async () => {
  for (const userId of [OWNER, OTHER]) {
    await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, userId))
    await db.delete(seriesMerges).where(eq(seriesMerges.userId, userId))
    await db.delete(events).where(eq(events.userId, userId))
    await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, userId))
    await db.delete(eventSeries).where(eq(eventSeries.userId, userId))
  }
  signIn(OWNER)
})

function signIn(userId: string): void {
  vi.mocked(auth).mockResolvedValue({ user: { id: userId } } as never)
}

/** A weekly series with no session of its own yet. */
async function seedSeries(
  title: string,
  set: Partial<typeof eventSeries.$inferInsert> = {},
  userId = OWNER,
): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId,
      title,
      freq: 'weekly',
      weekdays: [MONDAY],
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: ZONE,
      ...set,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

async function seedEvent(title: string, set: NewEvent = {}, userId = OWNER): Promise<string> {
  const startAt = new Date(NOW.getTime() + 2 * DAY_MS)
  const [row] = await db
    .insert(events)
    .values({ userId, title, startAt, endAt: new Date(startAt.getTime() + HOUR_MS), ...set })
    .returning({ id: events.id })
  return row!.id
}

async function add(seriesId: string, eventId: string, userId = OWNER): Promise<void> {
  expect(await addToSeriesFor(userId, { seriesId, eventIds: [eventId] })).toHaveProperty('data')
}

/** Both of an added event's times moved to yesterday, as the days pass. */
async function letPass(eventId: string): Promise<void> {
  const startAt = new Date(NOW.getTime() - DAY_MS)
  await db
    .update(events)
    .set({ startAt, endAt: new Date(startAt.getTime() + HOUR_MS) })
    .where(eq(events.id, eventId))
}

/** The one-offs the page lists, with both groups' counts. */
async function oneOffs() {
  const { upcoming, past } = await getEventTable(ALL_GROUPS, NOW, ZONE)
  const titles = [...upcoming.entries, ...past.entries].flatMap((entry) =>
    entry.kind === 'event' ? [entry.event.title] : [],
  )
  return { titles, upcoming: upcoming.count, past: past.count }
}

async function opened(seriesId: string) {
  const open = { seriesId, upcoming: SERIES_EVENTS_FIRST, past: SERIES_EVENTS_FIRST }
  const data = await getSeriesEvents(open, NOW)
  if (data === null) return null
  const listed = (['upcoming', 'past'] as const).map((direction) =>
    data[direction].events.map((event) => [event.title, event.added]),
  )
  return { listed, counts: [data.upcoming.count, data.past.count] }
}

describe('the Events page', () => {
  it('lists an added event under its series, and as a one-off again once taken out', async () => {
    const run = await seedSeries('Run')
    const ahead = await seedEvent('Park loop')
    const gone = await seedEvent('Hill loop')
    await seedEvent('Dentist')
    await add(run, ahead)
    await add(run, gone)
    await letPass(gone)

    expect(await oneOffs()).toEqual({ titles: ['Dentist'], upcoming: 1, past: 0 })
    const { sessionCounts, weekCounts } = await getEventTable(ALL_GROUPS, NOW, ZONE)
    expect(sessionCounts).toEqual([{ seriesId: run, upcoming: 1, past: 1 }])
    expect(weekCounts).toEqual([])
    expect(await opened(run)).toEqual({
      listed: [[['Park loop', true]], [['Hill loop', true]]],
      counts: [1, 1],
    })

    await takeOutOfSeriesFor(OWNER, { eventId: ahead })
    expect((await oneOffs()).titles.sort()).toEqual(['Dentist', 'Park loop'])
    expect((await opened(run))?.counts).toEqual([0, 1])
  })

  it('never counts a done added event toward the series’ week', async () => {
    const run = await seedSeries('Run', { tracked: true, weeklyTarget: 1 })
    const event = await seedEvent('Park loop', { tracked: true })
    await add(run, event)
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, event))

    expect((await getEventTable(ALL_GROUPS, NOW, ZONE)).weekCounts).toEqual([])
  })

  it('lists them under the merged series after a merge', async () => {
    const run = await seedSeries('Run')
    const swim = await seedSeries('Swim', { weekdays: [TUESDAY] })
    await add(run, await seedEvent('Park loop'))
    const merged = await mergeSeriesFor(OWNER, { seriesIds: [run, swim], title: 'Train' })
    if (!('data' in merged)) throw new Error('the merge was refused')
    const { seriesId } = merged.data

    expect((await opened(seriesId))?.listed[0]).toContainEqual(['Park loop', true])
    const { sessionCounts } = await getEventTable(ALL_GROUPS, NOW, ZONE)
    expect(new Set(sessionCounts.map((row) => row.seriesId))).toEqual(new Set([seriesId]))
    expect((await oneOffs()).titles).toEqual([])
  })

  it("keeps two people's added events apart", async () => {
    const run = await seedSeries('Run')
    const theirs = await seedSeries('Row', {}, OTHER)
    await add(run, await seedEvent('Park loop'))
    await add(theirs, await seedEvent('River loop', {}, OTHER), OTHER)

    expect(await opened(theirs)).toBeNull()
    expect((await opened(run))?.listed[0]).toEqual([['Park loop', true]])
    signIn(OTHER)
    expect(await opened(run)).toBeNull()
    expect((await opened(theirs))?.listed[0]).toEqual([['River loop', true]])
  })
})

describe('what "Add to series" offers', () => {
  it('is what the server takes: every event offered can be added, and no other', async () => {
    const run = await seedSeries('Run')
    const free = await seedEvent('Park loop')
    const fixed = await seedEvent('Race day', { fixed: true })
    const added = await seedEvent('Hill loop')
    await add(run, added)
    const checked = await seedEvent('Track laps')
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: checked, occurredAt: NOW, results: [] })
    const linked = await seedEvent('Team call')
    const [calendar] = await db
      .insert(googleImportCalendars)
      .values({ userId: OWNER, calendarId: 'team', summary: 'Team', accessRole: 'reader' })
      .returning({ calendarId: googleImportCalendars.calendarId })
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: calendar!.calendarId,
      googleEventId: 'call-1',
      kind: 'event',
      state: 'detached',
      eventId: linked,
      etag: '"1"',
    })
    const refused = [
      added,
      checked,
      linked,
      await seedEvent('Checkup', { status: 'completed' }),
      await seedEvent('Lunch', { startAt: new Date(NOW.getTime() - HOUR_MS) }),
      await seedEvent('Someday', { startAt: null, endAt: null }),
      await seedEvent('Session', { seriesId: run }),
      await seedEvent('River loop', {}, OTHER),
    ]

    const offered = (await getAddChoices(NOW)).events.map((event) => event.id)

    expect(new Set(offered)).toEqual(new Set([free, fixed]))
    for (const id of refused) {
      expect(await addToSeriesFor(OWNER, { seriesId: run, eventIds: [id] })).toHaveProperty('error')
    }
    for (const id of offered) await add(run, id)
  })

  it('names the series still repeating, by title, and which have a weekly target', async () => {
    const swim = await seedSeries('swim', { tracked: true, weeklyTarget: 2 })
    const run = await seedSeries('Run', { weeklyTarget: 2 })
    await seedSeries('Course', { until: new Date(NOW.getTime() - DAY_MS) })
    await seedSeries('Row', {}, OTHER)
    await seedSeries('Old', { mergedIntoId: run })

    expect((await getAddChoices(NOW)).series).toEqual([
      { id: run, title: 'Run', hasTarget: false },
      { id: swim, title: 'swim', hasTarget: true },
    ])
  })
})
