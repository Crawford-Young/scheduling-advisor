import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A stored fallback master the mapper now repeats, against a real Postgres
// (#756, docs/agents/google-import.md): an older mapper could not repeat its
// RDATE, so it imported the master's instances as plain rows. The raised mapper
// version lists the calendar in full once, the master becomes a series, and its
// rows join it in place (same ids, so a check-in stays), a moved one keeping an
// override link. An RDATE row whose stored link had another Google id takes the
// RDATE link under Google's instance id: the old link goes first, since one row
// is named by one link at most (`event_id` is unique). Only `next/cache`,
// `server-only` and the Google read client are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  eventSeries,
  events,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { MAPPER_VERSION } from '@/lib/google-rrule'
import { RDATE_ETAG } from '@/server/google-import/plan'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '75600000-0000-4000-8000-000000000756'
const CALENDAR = 'pg-756@example.test'
const MASTER = 'teamsync756'
const UID = `${MASTER}@example.test`
const OLD_TOKEN = 'token-756-old'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const MS_PER_WEEK = 7 * MS_PER_DAY
const MONDAY = 1
/** Google's rule: Mondays 09:00 UTC. */
const START_MINUTES = 9 * 60
const DURATION_MIN = 30
const DURATION_MS = DURATION_MIN * MS_PER_MINUTE
/** The master began this many weeks before the next Monday slot. */
const MASTER_WEEKS_BACK = 4
/** The fixed row's week, back from the next Monday slot: always at least six days past. */
const PAST_WEEKS = 2
/** The RDATE: the Wednesday after the next Monday slot, same time. */
const RDATE_OFFSET_MS = 2 * MS_PER_DAY
/** Google moved one instance three hours later. */
const MOVE_MS = 3 * MS_PER_HOUR
/** The older run's stamp on every seeded row and link, so none reads as edited since. */
const SEEDED_AGO_MS = MS_PER_DAY
const MASTER_ETAG = '"m1"'
const MOVED_ETAG = '"c1"'

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-756@example.test', name: 'Owner', username: 'pg_756' })
})

afterEach(() => {
  read.listGoogleEvents.mockReset()
  read.listGoogleInstances.mockReset()
})

/** The first Monday 09:00 UTC at least a day from now. */
function nextMondaySlot(): Date {
  const midnight = Math.floor(Date.now() / MS_PER_DAY) * MS_PER_DAY
  let at = midnight + MS_PER_DAY + START_MINUTES * MS_PER_MINUTE
  while (new Date(at).getUTCDay() !== MONDAY) at += MS_PER_DAY
  return new Date(at)
}

function utc(instant: Date): { dateTime: string; timeZone: string } {
  return { dateTime: instant.toISOString(), timeZone: 'UTC' }
}

/** An instant as an iCalendar UTC date-time (`20270101T090000Z`). */
function icalUtc(instant: Date): string {
  return instant
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

function later(at: Date, ms: number): Date {
  return new Date(at.getTime() + ms)
}

const next = nextMondaySlot()
const slots = {
  /** A fixed row, past. */
  past: later(next, -PAST_WEEKS * MS_PER_WEEK),
  /** A plain upcoming row with a check-in. */
  checkedIn: next,
  /** Google moved this one three hours later; its row stands there. */
  moved: later(next, MS_PER_WEEK),
  /** A plain upcoming row. */
  plain: later(next, 2 * MS_PER_WEEK),
  /** The RDATE's row, whose stored link has an id other than Google's instance id. */
  rdate: later(next, RDATE_OFFSET_MS),
}
const movedId = `${MASTER}_${icalUtc(slots.moved)}`
const rdateId = `${MASTER}_${icalUtc(slots.rdate)}`

const master: GoogleEvent = {
  id: MASTER,
  etag: MASTER_ETAG,
  status: 'confirmed',
  summary: 'Team sync',
  start: utc(later(next, -MASTER_WEEKS_BACK * MS_PER_WEEK)),
  end: utc(later(next, -MASTER_WEEKS_BACK * MS_PER_WEEK + DURATION_MS)),
  recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO', `RDATE:${icalUtc(slots.rdate)}`],
  iCalUID: UID,
}
const movedChild: GoogleEvent = {
  id: movedId,
  etag: MOVED_ETAG,
  status: 'confirmed',
  summary: 'Team sync',
  recurringEventId: MASTER,
  originalStartTime: utc(slots.moved),
  start: utc(later(slots.moved, MOVE_MS)),
  end: utc(later(slots.moved, MOVE_MS + DURATION_MS)),
  iCalUID: UID,
}

/** The seeded row ids, by slot. */
type Seeded = Record<keyof typeof slots, string>

/**
 * What the older mapper left: the calendar synced from a token with a summary
 * that names no mapper version, a live `fallback` master, and one `instance`
 * link per expanded instance pointing at its own plain row (no series).
 */
async function seedFallback(): Promise<Seeded> {
  const stamp = new Date(Date.now() - SEEDED_AGO_MS)
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CALENDAR,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
    // A stored colour: no run reads calendarList for it.
    backgroundColor: '#4986e7',
    syncToken: OLD_TOKEN,
    firstSyncedAt: stamp,
    lastSyncedAt: stamp,
    lastSummary: { created: 5, updated: 0, removed: 0, fallbackEvents: 5, fallbackMasters: 1 },
  })
  await db.insert(googleEventLinks).values({
    userId: OWNER,
    calendarId: CALENDAR,
    googleEventId: MASTER,
    kind: 'fallback',
    etag: MASTER_ETAG,
    expandedThrough: later(next, 8 * MS_PER_WEEK),
    icalUid: UID,
    createdAt: stamp,
    updatedAt: stamp,
  })
  const seeded = {} as Record<keyof typeof slots, string>
  for (const name of Object.keys(slots) as (keyof typeof slots)[]) {
    const original = slots[name]
    const start = name === 'moved' ? later(original, MOVE_MS) : original
    const [row] = await db
      .insert(events)
      .values({
        userId: OWNER,
        title: 'Team sync',
        startAt: start,
        endAt: later(start, DURATION_MS),
        fixed: name === 'past',
        createdAt: stamp,
        updatedAt: stamp,
      })
      .returning({ id: events.id })
    seeded[name] = row!.id
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CALENDAR,
      // An id Google's instance id format would not give, so the RDATE link is a new id.
      googleEventId: name === 'rdate' ? `${MASTER}_rdate_legacy` : `${MASTER}_${icalUtc(original)}`,
      kind: 'instance',
      eventId: row!.id,
      recurringEventId: MASTER,
      originalStartAt: original,
      etag: name === 'moved' ? MOVED_ETAG : '"i1"',
      icalUid: UID,
      createdAt: stamp,
      updatedAt: stamp,
    })
  }
  await db.insert(checkIns).values({
    userId: OWNER,
    eventId: seeded.checkedIn,
    occurredAt: slots.checkedIn,
    results: [],
  })
  return seeded
}

async function sync(items: readonly GoogleEvent[], nextSyncToken: string): Promise<void> {
  read.listGoogleEvents.mockResolvedValueOnce({ kind: 'events', events: items, nextSyncToken })
  read.listGoogleInstances.mockResolvedValue([])
  expect(await syncGoogleCalendar(OWNER, CALENDAR, new Date())).toMatchObject({ kind: 'synced' })
}

async function ownRows() {
  return db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      startAt: events.startAt,
      endAt: events.endAt,
      status: events.status,
      fixed: events.fixed,
      updatedAt: events.updatedAt,
    })
    .from(events)
    .where(eq(events.userId, OWNER))
    .orderBy(asc(events.startAt), asc(events.id))
}

async function ownLinks() {
  return db
    .select({
      googleEventId: googleEventLinks.googleEventId,
      kind: googleEventLinks.kind,
      state: googleEventLinks.state,
      eventId: googleEventLinks.eventId,
      seriesId: googleEventLinks.seriesId,
      originalStartAt: googleEventLinks.originalStartAt,
      etag: googleEventLinks.etag,
      icalUid: googleEventLinks.icalUid,
    })
    .from(googleEventLinks)
    .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.calendarId, CALENDAR)))
    .orderBy(asc(googleEventLinks.googleEventId))
}

describe('a fallback master the raised mapper repeats (#756)', () => {
  it('adopts its rows into one series in place, then a second run changes nothing', async () => {
    const seeded = await seedFallback()

    await sync([master, movedChild], 'token-756-full')

    // The raised mapper lists in full once and keeps the prior token.
    expect(read.listGoogleEvents.mock.calls[0]![1]).toMatchObject({ syncToken: null })
    const [calendar] = await db
      .select({
        syncToken: googleImportCalendars.syncToken,
        summary: googleImportCalendars.lastSummary,
      })
      .from(googleImportCalendars)
      .where(eq(googleImportCalendars.userId, OWNER))
    expect(calendar).toMatchObject({
      syncToken: OLD_TOKEN,
      summary: { mapperVersion: MAPPER_VERSION },
    })

    const series = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
    expect(series).toHaveLength(1)
    const seriesId = series[0]!.id
    const rows = await ownRows()
    const byId = new Map(rows.map((row) => [row.id, row]))
    // The same rows, now the series' own, unmoved; the past one still fixed.
    for (const name of Object.keys(slots) as (keyof typeof slots)[]) {
      expect(byId.get(seeded[name]), name).toMatchObject({ seriesId })
    }
    expect(byId.get(seeded.past)).toMatchObject({ fixed: true, startAt: slots.past })
    expect(byId.get(seeded.moved)!.startAt).toEqual(later(slots.moved, MOVE_MS))
    // Every row of the owner is the series' (no loose copy left beside it).
    expect(rows.every((row) => row.seriesId === seriesId)).toBe(true)
    // One row per start: generation filled no adopted slot, nor the moved one's original.
    const starts = rows.map((row) => row.startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
    expect(starts).not.toContain(slots.moved.getTime())
    expect(rows.length).toBeGreaterThan(Object.keys(slots).length)

    const [checkIn] = await db.select().from(checkIns).where(eq(checkIns.userId, OWNER))
    expect(checkIn).toMatchObject({ eventId: seeded.checkedIn })

    const links = await ownLinks()
    const linkOf = new Map(links.map((link) => [link.googleEventId, link]))
    expect(linkOf.get(MASTER)).toMatchObject({ kind: 'series', state: 'active', seriesId })
    expect(linkOf.get(movedId)).toMatchObject({
      kind: 'override',
      state: 'active',
      eventId: seeded.moved,
      originalStartAt: slots.moved,
      etag: MOVED_ETAG,
      icalUid: UID,
    })
    // The RDATE row's old link went before its new one named the same row.
    expect(linkOf.has(`${MASTER}_rdate_legacy`)).toBe(false)
    expect(linkOf.get(rdateId)).toMatchObject({
      kind: 'override',
      state: 'active',
      eventId: seeded.rdate,
      etag: RDATE_ETAG,
    })
    // Plain occurrences keep no instance link, as any series row.
    for (const name of ['past', 'checkedIn', 'plain'] as const) {
      expect(
        links.some((link) => link.eventId === seeded[name]),
        name,
      ).toBe(false)
    }
    expect(links.filter((link) => link.kind === 'instance')).toEqual([])

    // The next run lists from the kept token and finds nothing to change.
    await sync([master, movedChild], 'token-756-next')

    expect(read.listGoogleEvents.mock.calls[1]![1]).toMatchObject({ syncToken: OLD_TOKEN })
    expect(await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))).toHaveLength(1)
    expect(await ownRows()).toEqual(rows)
    expect(await ownLinks()).toEqual(links)
  })
})
