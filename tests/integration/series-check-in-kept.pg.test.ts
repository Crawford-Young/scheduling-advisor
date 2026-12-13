import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A series rebuild never deletes an upcoming pending occurrence that carries a
// check-in (#771, docs/agents/series-and-habits.md). Both rebuilds are run here
// against a real Postgres: a rule edit in Cybond (`updateSeriesFor`) and a
// Google import sync that reads a changed master (`syncGoogleCalendar`, whose
// series clear is `seriesClears`). The checked-in row must keep its id, so its
// `check_ins.event_id` still names it, and the rebuild must put no second
// occurrence on its slot. Only the Google read client, `next/cache` and
// `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import {
  countKeptFixedOccurrencesFor,
  createSeriesFor,
  updateSeriesFor,
} from '@/server/core/series'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import page1 from '../fixtures/google/events.first-sync.page-1.json'
import page2 from '../fixtures/google/events.first-sync.page-2.json'
import incremental from '../fixtures/google/events.incremental.json'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '77000000-0000-4000-8000-000000000771'
const CAL = 'person@example.com'
const MINUTES_PER_HOUR = 60
const MS_PER_MINUTE = 60_000
const OLD_START_HOUR = 6
const NEW_START_HOUR = 7
const OLD_DURATION_MIN = 30
/** A longer session at the same time: every slot keeps its instant. */
const NEW_DURATION_MIN = 45
/** The upcoming occurrence the person checked in on: the third one. */
const CHECKED_IN_INDEX = 2

/** The sync's clock: the fixtures' calendar is read on these two instants. */
const NOW = new Date('2027-01-05T12:00:00Z')
const LATER = new Date('2027-01-05T13:00:00Z')
const FIRST = [...page1.items, ...page2.items] as GoogleEvent[]
const INCREMENTAL = incremental.items as GoogleEvent[]
/** A plain Friday occurrence of the fixtures' gym master (07:00 New York), named by no link. */
const GYM_SLOT = new Date('2027-01-08T12:00:00Z')

function listed(items: readonly GoogleEvent[], nextSyncToken: string) {
  return { kind: 'events', events: items, nextSyncToken } as const
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-771@example.test', name: 'Owner', username: 'pg_771' })
})

beforeEach(async () => {
  vi.clearAllMocks()
  read.listGoogleCalendars.mockResolvedValue([])
  read.listGoogleEventsByUid.mockResolvedValue([])
  read.listGoogleInstances.mockResolvedValue([])
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/** One whole-event check-in on `eventId`, as the day check-in writes it. */
async function checkIn(eventId: string, seriesId: string, occurredAt: Date): Promise<void> {
  await db.insert(checkIns).values({ userId: OWNER, eventId, seriesId, occurredAt, results: [] })
}

async function checkInEventIds(): Promise<(string | null)[]> {
  const rows = await db
    .select({ eventId: checkIns.eventId })
    .from(checkIns)
    .where(eq(checkIns.userId, OWNER))
  return rows.map((row) => row.eventId)
}

async function rowsAt(seriesId: string, startAt: Date) {
  return db
    .select({ id: events.id, endAt: events.endAt })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), eq(events.startAt, startAt)))
}

async function upcomingOf(seriesId: string) {
  return db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(
      and(
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
}

/** A daily 06:00 UTC series through the app's own create, its third upcoming occurrence checked in. */
async function seedCheckedIn(title: string) {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: OLD_START_HOUR * MINUTES_PER_HOUR,
    durationMin: OLD_DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const row = (await upcomingOf(id))[CHECKED_IN_INDEX]!
  await checkIn(row.id, id, row.startAt!)
  return { id, checkedIn: row.id, slot: row.startAt! }
}

describe('a rule edit keeps a checked-in upcoming occurrence (#771)', () => {
  it('keeps the row and its check-in, and puts no second occurrence on its slot', async () => {
    const seeded = await seedCheckedIn('Gym, checked in early')

    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    expect(await rowsAt(seeded.id, seeded.slot)).toEqual([
      expect.objectContaining({ id: seeded.checkedIn }),
    ])
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
    // The edit did rebuild the rest: every other upcoming occurrence has the new length.
    const rebuilt = (await upcomingOf(seeded.id)).filter((row) => row.id !== seeded.checkedIn)
    expect(rebuilt.length).toBeGreaterThan(CHECKED_IN_INDEX)
    for (const row of rebuilt) {
      const [stored] = await rowsAt(seeded.id, row.startAt!)
      expect((stored!.endAt!.getTime() - row.startAt!.getTime()) / MS_PER_MINUTE).toBe(
        NEW_DURATION_MIN,
      )
    }
  })

  it('a new time leaves the checked-in row where it was, beside the new slot', async () => {
    const seeded = await seedCheckedIn('Gym, checked in, moved')

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      startMinutes: NEW_START_HOUR * MINUTES_PER_HOUR,
    })

    expect(result).toHaveProperty('data')
    expect(await rowsAt(seeded.id, seeded.slot)).toEqual([
      expect.objectContaining({ id: seeded.checkedIn }),
    ])
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
  })

  it('the edit dialog counts the checked-in row among the occurrences it keeps', async () => {
    const seeded = await seedCheckedIn('Gym, counted')

    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 1 },
    })
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'delete' })).toEqual({
      data: { count: 0 },
    })
  })
})

describe('an import sync’s series rebuild keeps a checked-in upcoming occurrence (#771)', () => {
  it('a changed master keeps the row and its check-in, and puts no second row on its slot', async () => {
    await db.insert(googleImportCalendars).values({
      userId: OWNER,
      calendarId: CAL,
      summary: CAL,
      timeZone: 'America/New_York',
      accessRole: 'owner',
      selected: true,
    })
    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, 'token-1'))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    const [master] = await db
      .select({ seriesId: googleEventLinks.seriesId })
      .from(googleEventLinks)
      .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, 'gym0001')))
    const seriesId = master!.seriesId!
    const [row] = await rowsAt(seriesId, GYM_SLOT)
    await checkIn(row!.id, seriesId, GYM_SLOT)
    // The incremental list ends the gym master's rule (an UNTIL): the series is rebuilt.
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
    expect(series!.until).toEqual(new Date('2027-03-31T03:59:59Z'))
    expect(await rowsAt(seriesId, GYM_SLOT)).toEqual([expect.objectContaining({ id: row!.id })])
    expect(await checkInEventIds()).toEqual([row!.id])
  })
})
