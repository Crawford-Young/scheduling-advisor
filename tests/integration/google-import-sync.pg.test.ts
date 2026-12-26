import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

// The Google import sync against a real Postgres (cybond-specs#44,
// docs/agents/google-import.md "Sync engine (slice 2)"). Only the Google read
// client is mocked: it answers the hand-written fixtures in tests/fixtures/google.
// Every write goes to Neon as the app's own ONE `db.batch`.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)
// The reminder sender's push service and store: fakes, so nothing leaves the machine.
const sendPush = vi.hoisted(() => vi.fn(async () => 'sent'))
vi.mock('@/server/services', async (original) => ({
  ...(await original<object>()),
  getNotificationService: async () => ({ sendPush }),
}))
vi.mock('@/lib/redis', async (original) => ({
  ...(await original<object>()),
  noteReminderActivity: vi.fn(),
  redis: { mget: async (...keys: string[]) => keys.map(() => null), set: vi.fn() },
}))

import { setTimeout as sleep } from 'node:timers/promises'
import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import {
  calendarPrefs,
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  pushSubscriptions,
  users,
} from '@/db/schema'
import {
  DESELECTED_ETAG,
  FIRST_SYNC_PAST_DAYS,
  SETTINGS_MAX_DURATION_S,
  SYNC_LEASE_EXPIRED_ERROR,
  type SyncLifetime,
} from '@/lib/google-import'
import {
  disconnectImport,
  restoreImport,
  setImportCalendarSelected,
} from '@/server/google-import/manage'
import { collapseDuplicates } from '@/server/google-import/collapse'
import { syncIfStale, syncUserCalendars } from '@/server/google-import/runs'
import { logger } from '@/lib/logger'
import { MAPPER_VERSION } from '@/lib/google-rrule'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { deleteSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { sendReminders } from '@/server/cron/send-reminders'
import { generateEvents } from '@/server/generation'
import {
  ADOPT_SETTLE_MS,
  MAX_ADOPTIONS_PER_RUN,
  SYNC_LEASE_MS,
  syncGoogleCalendar,
} from '@/server/google-import/sync'
import {
  writeGuardedGenerations,
  type GuardedGeneration,
  type GuardedGenerationResult,
  type SeriesVersion,
} from '@/server/guarded-generation'
import { justBefore, restoreFetch } from './support/race'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import page1 from '../fixtures/google/events.first-sync.page-1.json'
import page2 from '../fixtures/google/events.first-sync.page-2.json'
import incremental from '../fixtures/google/events.incremental.json'
import { executeRaw, resetDatabase } from '../e2e/support/database'

/** The sweep's guarded write for one series alone. */
async function writeGuardedOne(
  series: SeriesVersion,
  plan: GuardedGeneration,
): Promise<GuardedGenerationResult | undefined> {
  const [result] = await writeGuardedGenerations([{ series, plan }])
  return result
}

const OWNER = '6a000000-0000-4000-8000-00000000006a'
const CAL = 'person@example.com'
const OTHER_CAL = 'team@example.com'
const NOW = new Date('2027-01-05T12:00:00Z')
const LATER = new Date('2027-01-05T13:00:00Z')
const FIRST = [...page1.items, ...page2.items] as GoogleEvent[]
const INCREMENTAL = incremental.items as GoogleEvent[]
const TOKEN_1 = 'token-1'
const TOKEN_2 = 'token-2'
const DENTIST_START = new Date('2027-01-07T20:30:00Z')
const OVERRIDE_ID = 'gym0001_20270113T120000Z'
const TEAM_INSTANCE_ID = 'teamsync0001_20270112T150000Z'
const LEASE_HELD_MS = 60_000
/** The MCP route's `maxDuration`, in seconds: the on-read rounds here are its reads. */
const MCP_MAX_DURATION_S = 30
/** A schedule read whose request started at `started` (the wall clock by default). */
function readAt(started: Date = new Date()): SyncLifetime {
  return { startedMs: started.getTime(), maxDurationS: MCP_MAX_DURATION_S }
}
const HOUR_MS = 60 * 60_000
const REFUSED = 'link write refused by the test trigger'
/** One millisecond: the least step SERIES_STAMP moves a stamp past the one the row held (#473). */
const STAMP_STEP_MS = 1
/** Postgres's clock and the test's are the same machine's, a moment apart. */
const STAMP_TOLERANCE_MS = 30 * 60 * 1000
/** `google_event_links_kind_shape` as migration 0043 creates it, word for word. */
const KIND_SHAPE_0043 = [
  'ALTER TABLE google_event_links ADD CONSTRAINT "google_event_links_kind_shape" CHECK (CASE "google_event_links"."kind"',
  `        WHEN 'event' THEN "google_event_links"."series_id" IS NULL AND "google_event_links"."recurring_event_id" IS NULL AND "google_event_links"."original_start_at" IS NULL`,
  `        WHEN 'series' THEN "google_event_links"."event_id" IS NULL AND "google_event_links"."recurring_event_id" IS NULL AND "google_event_links"."original_start_at" IS NULL`,
  `        WHEN 'cancelled' THEN "google_event_links"."event_id" IS NULL AND "google_event_links"."recurring_event_id" IS NOT NULL AND "google_event_links"."original_start_at" IS NOT NULL`,
  `        WHEN 'fallback' THEN "google_event_links"."event_id" IS NULL AND "google_event_links"."series_id" IS NULL AND "google_event_links"."recurring_event_id" IS NULL AND "google_event_links"."original_start_at" IS NULL`,
  `        ELSE "google_event_links"."series_id" IS NULL AND "google_event_links"."recurring_event_id" IS NOT NULL AND "google_event_links"."original_start_at" IS NOT NULL`,
  '      END)',
].join('\n')

const TEAM_INSTANCES: GoogleEvent[] = [
  {
    id: TEAM_INSTANCE_ID,
    etag: '"i1"',
    status: 'confirmed',
    summary: 'Team sync',
    recurringEventId: 'teamsync0001',
    originalStartTime: { dateTime: '2027-01-12T10:00:00-05:00' },
    start: { dateTime: '2027-01-12T10:00:00-05:00' },
    end: { dateTime: '2027-01-12T10:30:00-05:00' },
  },
]

function listed(items: readonly GoogleEvent[], nextSyncToken: string) {
  return { kind: 'events', events: items, nextSyncToken } as const
}

function gone(): Error {
  return Object.assign(new Error('Gone'), { name: 'GaxiosError' })
}

async function addCalendar(calendarId: string): Promise<void> {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId,
    summary: calendarId,
    timeZone: 'America/New_York',
    accessRole: 'owner',
    selected: true,
  })
}

async function calendarState(calendarId = CAL) {
  const [row] = await db
    .select()
    .from(googleImportCalendars)
    .where(
      and(
        eq(googleImportCalendars.userId, OWNER),
        eq(googleImportCalendars.calendarId, calendarId),
      ),
    )
  return row!
}

async function linkOf(googleEventId: string, calendarId = CAL) {
  const [row] = await db
    .select()
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, OWNER),
        eq(googleEventLinks.calendarId, calendarId),
        eq(googleEventLinks.googleEventId, googleEventId),
      ),
    )
  return row
}

/** The iCalUIDs the run looked up for adoption (#377), in order. */
function lookedUp(): unknown[] {
  return read.listGoogleEventsByUid.mock.calls.map(([, args]) => args.iCalUID)
}

/** The iCalUIDs one calendar's runs looked up for adoption, in order. */
function lookedUpBy(calendarId: string): unknown[] {
  return read.listGoogleEventsByUid.mock.calls
    .filter(([, args]) => args.calendarId === calendarId)
    .map(([, args]) => args.iCalUID)
}

async function eventsOf() {
  return db.select().from(events).where(eq(events.userId, OWNER))
}

async function eventById(id: string | null) {
  const [row] = await db
    .select()
    .from(events)
    .where(eq(events.id, id ?? ''))
  return row
}

async function eventSeriesById(id: string) {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row
}

async function counts() {
  const [linkRows, eventRows, seriesRows] = await Promise.all([
    db.select().from(googleEventLinks).where(eq(googleEventLinks.userId, OWNER)),
    eventsOf(),
    db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER)),
  ])
  return { links: linkRows.length, events: eventRows.length, series: seriesRows.length }
}

/** A first sync of the fixture calendar at NOW, answered with `TOKEN_1`. */
async function firstSync() {
  read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, TOKEN_1))
  return syncGoogleCalendar(OWNER, CAL, NOW)
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-import@example.test', name: 'Owner', username: 'pg_import' })
  await executeRaw(
    `CREATE FUNCTION refuse_link_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${REFUSED}'; END $$`,
  )
})

beforeEach(async () => {
  // Reset, not clear: an answer a failed test left queued never reaches the next.
  vi.resetAllMocks()
  // A planted calendar has no colour, so each run reads calendarList once (#674).
  read.listGoogleCalendars.mockResolvedValue([])
  // No copy of a released meeting in the calendar a run looks it up in (#377 adoption).
  read.listGoogleEventsByUid.mockResolvedValue([])
  read.listGoogleInstances.mockImplementation(async (_userId: string, args: { eventId: string }) =>
    args.eventId === 'teamsync0001' ? TEAM_INSTANCES : [],
  )
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  await addCalendar(CAL)
})

afterEach(async () => {
  restoreFetch()
  await executeRaw('DROP TRIGGER IF EXISTS refuse_link_write ON google_event_links')
})

describe('the calendar colour backfill (#674)', () => {
  it('fills a null colour from calendarList with the run, then never reads it again', async () => {
    read.listGoogleCalendars.mockResolvedValue([
      { id: CAL, accessRole: 'owner', backgroundColor: '#F6BF26' },
    ])
    read.listGoogleEvents.mockResolvedValue(listed([], TOKEN_1))

    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
    expect(await calendarState()).toMatchObject({ backgroundColor: '#f6bf26' })
    expect(read.listGoogleCalendars).toHaveBeenCalledTimes(1)

    read.listGoogleEvents.mockResolvedValue(listed([], TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })
    expect(read.listGoogleCalendars).toHaveBeenCalledTimes(1)
    expect(await calendarState()).toMatchObject({ backgroundColor: '#f6bf26', syncToken: TOKEN_2 })
  })

  it('m4 (#681): a run that loses its lease stores no colour', async () => {
    const OTHER_LEASE = new Date('2027-01-05T12:30:00Z')
    read.listGoogleCalendars.mockResolvedValue([
      { id: CAL, accessRole: 'owner', backgroundColor: '#F6BF26' },
    ])
    read.listGoogleEvents.mockImplementationOnce(async () => {
      // Another run claimed the calendar after this run read its colour.
      await db
        .update(googleImportCalendars)
        .set({ syncLockedUntil: OTHER_LEASE })
        .where(eq(googleImportCalendars.userId, OWNER))
      return listed([], TOKEN_1)
    })

    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toEqual({ kind: 'lost-lease' })
    expect(read.listGoogleCalendars).toHaveBeenCalledTimes(1)
    expect(await calendarState()).toMatchObject({
      backgroundColor: null,
      syncToken: null,
      syncLockedUntil: OTHER_LEASE,
    })
  })

  it("m1 (#681): never overwrites a colour a refresh stored after the run's read", async () => {
    read.listGoogleCalendars.mockResolvedValue([
      { id: CAL, accessRole: 'owner', backgroundColor: '#F6BF26' },
    ])
    read.listGoogleEvents.mockResolvedValue(listed([], TOKEN_1))
    // A refresh lands between the run's calendarList read and its guarded batch.
    const refreshed = justBefore('with "guard"', () =>
      db
        .update(googleImportCalendars)
        .set({ backgroundColor: '#0b8043' })
        .where(eq(googleImportCalendars.userId, OWNER)),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
    expect(refreshed()).toBe(true)
    expect(await calendarState()).toMatchObject({ backgroundColor: '#0b8043', syncToken: TOKEN_1 })
  })

  it('m2 (#681): one round reads calendarList once for all its uncoloured calendars', async () => {
    await addCalendar(OTHER_CAL)
    read.listGoogleCalendars.mockResolvedValue([
      { id: CAL, accessRole: 'owner', backgroundColor: '#F6BF26' },
      { id: OTHER_CAL, accessRole: 'writer', backgroundColor: '#16A765' },
    ])
    read.listGoogleEvents.mockResolvedValue(listed([], TOKEN_1))

    expect(await syncIfStale(OWNER, readAt())).toMatchObject({
      kind: 'ran',
      tally: { synced: 2, failed: 0, skipped: 0, lostLease: 0 },
    })
    expect(read.listGoogleCalendars).toHaveBeenCalledTimes(1)
    expect(await calendarState()).toMatchObject({ backgroundColor: '#f6bf26' })
    expect(await calendarState(OTHER_CAL)).toMatchObject({ backgroundColor: '#16a765' })
  })

  it('leaves the colour null when calendarList fails, and the run still syncs', async () => {
    read.listGoogleCalendars.mockRejectedValue(gone())
    read.listGoogleEvents.mockResolvedValue(listed([], TOKEN_1))

    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
    expect(await calendarState()).toMatchObject({
      backgroundColor: null,
      syncToken: TOKEN_1,
      lastError: null,
    })
  })
})

describe('first sync', () => {
  it('imports the calendar, suppresses a title-and-start match and leaves that event alone', async () => {
    const [mine] = await db
      .insert(events)
      .values({
        userId: OWNER,
        title: 'Dentist',
        startAt: DENTIST_START,
        endAt: new Date('2027-01-07T21:00:00Z'),
      })
      .returning()

    const outcome = await firstSync()

    expect(outcome).toMatchObject({ kind: 'synced' })
    expect(read.listGoogleEvents).toHaveBeenCalledWith(OWNER, {
      calendarId: CAL,
      syncToken: null,
      now: NOW,
    })
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'suppressed',
      suppression: 'match',
      eventId: null,
    })
    expect(await eventById(mine!.id)).toEqual(mine)
    const all = await eventsOf()
    expect(all.filter((e) => e.title === 'Dentist')).toHaveLength(1)

    // The 'none'-marked card insert IS imported; the all-day one-off too.
    expect(await linkOf('cybondinsert0001')).toMatchObject({ kind: 'event', state: 'active' })
    expect(await linkOf('conference0001')).toMatchObject({ kind: 'event', state: 'active' })

    const state = await calendarState()
    expect(state).toMatchObject({
      syncToken: TOKEN_1,
      firstSyncedAt: NOW,
      lastSyncedAt: NOW,
      lastError: null,
      syncLockedUntil: null,
    })
    expect(state.lastSummary).toMatchObject({ fallbackMasters: 2, fallbackEvents: 1 })
  })

  it('makes the supported master a series that skips its EXDATE, cancelled and moved slots', async () => {
    await firstSync()
    const master = await linkOf('gym0001')
    expect(master).toMatchObject({ kind: 'series', exdates: ['2026-12-25T12:00:00.000Z'] })
    const [series] = await db
      .select()
      .from(eventSeries)
      .where(eq(eventSeries.id, master!.seriesId!))
    expect(series).toMatchObject({ title: 'Gym', freq: 'weekly', fixed: false })
    expect(series!.generatedThrough).not.toBeNull()

    const starts = (await eventsOf())
      .filter((e) => e.seriesId === series!.id)
      .map((e) => e.startAt!.toISOString())
    expect(starts).toContain('2027-01-08T12:00:00.000Z')
    expect(starts).not.toContain('2027-01-11T12:00:00.000Z')
    expect(starts).not.toContain('2027-01-13T12:00:00.000Z')

    expect(await linkOf('gym0001_20270111T120000Z')).toMatchObject({
      kind: 'cancelled',
      seriesId: series!.id,
    })
    const override = await linkOf(OVERRIDE_ID)
    expect(await eventById(override!.eventId)).toMatchObject({
      seriesId: series!.id,
      startAt: new Date('2027-01-13T23:00:00Z'),
    })
  })

  it('expands a master Cybond cannot repeat into plain events', async () => {
    await firstSync()
    expect(read.listGoogleInstances).toHaveBeenCalledWith(
      OWNER,
      expect.objectContaining({ calendarId: CAL, eventId: 'teamsync0001' }),
    )
    const master = await linkOf('teamsync0001')
    expect(master).toMatchObject({ kind: 'fallback', eventId: null, seriesId: null })
    expect(master!.expandedThrough).not.toBeNull()
    const instance = await linkOf(TEAM_INSTANCE_ID)
    expect(instance).toMatchObject({ kind: 'instance', recurringEventId: 'teamsync0001' })
    expect(await eventById(instance!.eventId)).toMatchObject({ title: 'Team sync', seriesId: null })
  })

  it('#377: imports a Google item once per person: a second calendar skips its copy', async () => {
    await addCalendar(OTHER_CAL)
    const dentist = FIRST.filter((i) => i.id === 'dentist0001')
    read.listGoogleEvents.mockResolvedValueOnce(listed(dentist, TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    read.listGoogleEvents.mockResolvedValueOnce(listed(dentist, TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)).toMatchObject({ kind: 'synced' })

    expect(await linkOf('dentist0001', CAL)).toMatchObject({ state: 'active' })
    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()
    expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(1)
  })

  it('#377: a whole calendar listed again in a second calendar adds no row, series or link', async () => {
    await firstSync()
    const before = await counts()
    read.listGoogleInstances.mockClear()
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)).toMatchObject({ kind: 'synced' })

    expect(await counts()).toEqual(before)
    // Its fallback masters are copies too: their instances are never fetched again.
    expect(read.listGoogleInstances).not.toHaveBeenCalled()
  })
})

describe('incremental sync', () => {
  // #413: Settings shows the last change, not the last run.
  it('keeps the first run’s counts and instant through a no-change run, moving the check time', async () => {
    await firstSync()
    const first = await calendarState()
    expect(first.lastSummary).toMatchObject({ changedAt: NOW.toISOString() })
    expect(first.lastSummary!.created).toBeGreaterThan(0)
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))

    await syncGoogleCalendar(OWNER, CAL, LATER)

    const second = await calendarState()
    expect(second.syncToken).toBe(TOKEN_2)
    expect(second.lastSyncedAt).toEqual(LATER)
    expect(second.lastSummary).toEqual(first.lastSummary)
    expect(second.lastSummary!.mapperVersion).toBe(MAPPER_VERSION)
  })

  it('applies an edit, a delete, a rule change and a new override with the stored token', async () => {
    await firstSync()
    const conference = await linkOf('conference0001')
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))

    await syncGoogleCalendar(OWNER, CAL, LATER)

    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: CAL,
      syncToken: TOKEN_1,
      now: LATER,
    })
    expect(await eventById(conference!.eventId)).toBeUndefined()
    expect(await linkOf('conference0001')).toMatchObject({ state: 'suppressed', eventId: null })
    const dentist = await linkOf('dentist0001')
    expect(await eventById(dentist!.eventId)).toMatchObject({
      startAt: new Date('2027-01-08T16:00:00Z'),
    })
    const master = await linkOf('gym0001')
    const [series] = await db
      .select()
      .from(eventSeries)
      .where(eq(eventSeries.id, master!.seriesId!))
    expect(series!.until).toEqual(new Date('2027-03-31T03:59:59Z'))
    const moved = await linkOf('gym0001_20270115T120000Z')
    expect(await eventById(moved!.eventId)).toMatchObject({
      seriesId: series!.id,
      startAt: new Date('2027-01-15T12:30:00Z'),
    })
    const starts = (await eventsOf())
      .filter((e) => e.seriesId === series!.id)
      .map((e) => e.startAt!.toISOString())
    expect(starts).not.toContain('2027-01-15T12:00:00.000Z')
    expect(starts.filter((s) => s === '2027-01-08T12:00:00.000Z')).toHaveLength(1)
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_2, firstSyncedAt: NOW })
  })

  // The stamp is "already reminded": as in the app's own moves, only a changed start clears it.
  for (const [why, edit, rearmed] of [
    ['moves the start', {}, true],
    [
      'changes only the title and the end',
      {
        summary: 'Dentist (new room)',
        start: { dateTime: DENTIST_START.toISOString() },
        end: { dateTime: new Date(DENTIST_START.getTime() + HOUR_MS).toISOString() },
      },
      false,
    ],
  ] as const) {
    it(`${rearmed ? 're-arms' : 'keeps'} the reminder of a row when Google ${why}`, async () => {
      await firstSync()
      const { eventId } = (await linkOf('dentist0001'))!
      const sentAt = new Date(NOW.getTime() - HOUR_MS)
      await db.update(events).set({ reminderSentAt: sentAt }).where(eq(events.id, eventId!))
      const before = await eventById(eventId)
      const listedEdit = { ...INCREMENTAL.find((i) => i.id === 'dentist0001')!, ...edit }
      read.listGoogleEvents.mockResolvedValueOnce(listed([listedEdit], TOKEN_2))

      expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

      const after = await eventById(eventId)
      // The update did write the row; only the start decides the stamp.
      expect(after!.endAt).not.toEqual(before!.endAt)
      expect(after!.startAt!.getTime() !== before!.startAt!.getTime()).toBe(rearmed)
      expect(after!.reminderSentAt).toEqual(rearmed ? null : sentAt)
    })
  }

  // A change to a repeating Google event rebuilds the series' upcoming rows. A
  // row whose reminder may have gone out is written over in place, never replaced.
  describe('the rebuild and a row whose reminder is near (cybond-specs#5)', () => {
    const GYM_START = new Date('2027-01-06T12:00:00Z')
    const LEAD = 10
    /** Five minutes before the session: its reminder has opened. */
    const RUN_AT = new Date('2027-01-06T11:55:00Z')
    const LOOKUP =
      'select "id", "series_id", "start_at", "remind_minutes_before", "series_slot", "title" from "events" where'

    /** The first sync's gym series and its row at `GYM_START`, both with a lead. */
    async function gymWithLead() {
      await firstSync()
      const seriesId = (await linkOf('gym0001'))!.seriesId!
      await db
        .update(eventSeries)
        .set({ remindMinutesBefore: LEAD })
        .where(eq(eventSeries.id, seriesId))
      const [row] = await db
        .update(events)
        .set({ remindMinutesBefore: LEAD })
        .where(and(eq(events.seriesId, seriesId), eq(events.startAt, GYM_START)))
        .returning()
      return row!
    }

    /** A run at `at` that lists the series renamed, and `changes` to its sessions. */
    async function renameInGoogle(
      at: Date = RUN_AT,
      changes: readonly GoogleEvent[] = [],
      times: Pick<GoogleEvent, 'start' | 'end'> = {},
    ) {
      const gym = FIRST.find((item) => item.id === 'gym0001')!
      const renamed = { ...gym, ...times, etag: '"renamed"', summary: 'Gym (new room)' }
      read.listGoogleEvents.mockResolvedValueOnce(listed([renamed, ...changes], TOKEN_2))
      expect(await syncGoogleCalendar(OWNER, CAL, at)).toMatchObject({ kind: 'synced' })
    }

    async function rowsAtStart(startAt: Date = GYM_START) {
      return db
        .select()
        .from(events)
        .where(and(eq(events.userId, OWNER), eq(events.startAt, startAt)))
    }

    type GymRow = Awaited<ReturnType<typeof gymWithLead>>
    /** What keeps a row from the clear, each as the person or another run leaves it. */
    const PROTECTIONS: readonly (readonly [string, (row: GymRow) => Promise<unknown>])[] = [
      ['fixed', ({ id }) => db.update(events).set({ fixed: true }).where(eq(events.id, id))],
      [
        'completed',
        ({ id }) => db.update(events).set({ status: 'completed' }).where(eq(events.id, id)),
      ],
      [
        'checked in',
        ({ id, seriesId }) =>
          db.insert(checkIns).values({
            userId: OWNER,
            eventId: id,
            seriesId,
            occurredAt: GYM_START,
            results: [],
          }),
      ],
      [
        'linked',
        ({ id }) =>
          db.insert(googleEventLinks).values({
            userId: OWNER,
            calendarId: CAL,
            googleEventId: 'gym0001_20270106T120000Z',
            kind: 'override',
            recurringEventId: 'gym0001',
            originalStartAt: GYM_START,
            eventId: id,
            etag: '"x"',
          }),
      ],
    ]

    it('does not push a session again when Google changes only its title', async () => {
      await db.insert(calendarPrefs).values({ userId: OWNER, remindersEnabled: true })
      await db
        .insert(pushSubscriptions)
        .values({ userId: OWNER, endpoint: 'https://push.test/phone', p256dh: 'p', auth: 'a' })
      onTestFinished(async () => {
        vi.useRealTimers()
        await db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, OWNER))
        await db.delete(calendarPrefs).where(eq(calendarPrefs.userId, OWNER))
      })
      const before = await gymWithLead()
      vi.useFakeTimers({ toFake: ['Date'], now: RUN_AT })
      expect(await sendReminders()).toMatchObject({ claimed: 1, sent: 1 })

      await renameInGoogle()

      expect((await rowsAtStart()).map((row) => [row.id, row.title])).toEqual([
        [before.id, 'Gym (new room)'],
      ])
      expect(await sendReminders()).toMatchObject({ claimed: 0, sent: 0 })
      expect(sendPush).toHaveBeenCalledTimes(1)
    })

    it.each(PROTECTIONS)('leaves a row already %s as it is, alone', async (_what, protect) => {
      const row = await gymWithLead()
      await protect(row)
      const before = await rowsAtStart()

      await renameInGoogle()

      expect(await rowsAtStart()).toEqual(before)
      expect(before).toHaveLength(1)
    })

    describe.each([
      ['between the plan and the lookup', LOOKUP],
      ['between the lookup and the batch', 'with "guard"'],
    ])('%s', (_when, statement) => {
      it.each(PROTECTIONS)('a row %s stays as it is, alone', async (_what, protect) => {
        const row = await gymWithLead()
        let before: unknown
        const ran = justBefore(statement, async () => {
          await protect(row)
          before = await rowsAtStart()
        })

        await renameInGoogle()

        expect(ran()).toBe(true)
        expect(await rowsAtStart()).toEqual(before)
        expect(before).toHaveLength(1)
      })
    })

    it('a row that starts between the lookup and the batch stays as it is, alone', async () => {
      const LEFT_MS = 200
      await gymWithLead()
      const before = await rowsAtStart()
      const ran = justBefore('with "guard"', () => sleep(2 * LEFT_MS))

      await renameInGoogle(new Date(GYM_START.getTime() - LEFT_MS))

      expect(ran()).toBe(true)
      expect(await rowsAtStart()).toEqual(before)
      expect(before).toHaveLength(1)
    })

    it('a row taken out of the series between the lookup and the batch stays out', async () => {
      const { id } = await gymWithLead()
      const ran = justBefore('with "guard"', () =>
        db.update(events).set({ seriesId: null }).where(eq(events.id, id)),
      )

      await renameInGoogle()

      expect(ran()).toBe(true)
      expect(await eventById(id)).toMatchObject({ seriesId: null, title: 'Gym' })
      expect(await rowsAtStart()).toHaveLength(1)
    })

    // Friday's session, moved in Google onto Wednesday's start: its linked row holds
    // that slot alone. The run that moves or cancels it frees the slot again.
    describe('and a linked row at that start the run itself takes away', () => {
      const FRIDAY_ID = 'gym0001_20270108T120000Z'
      const FRIDAY = new Date('2027-01-08T12:00:00Z')
      const FRIDAY_LATER = new Date('2027-01-08T15:00:00Z')
      const RENAMED = 'Gym (new room)'

      function fridayAt(start: Date, etag: string): GoogleEvent {
        return {
          id: FRIDAY_ID,
          etag,
          status: 'confirmed',
          summary: 'Gym',
          recurringEventId: 'gym0001',
          originalStartTime: { dateTime: FRIDAY.toISOString() },
          start: { dateTime: start.toISOString() },
          end: { dateTime: new Date(start.getTime() + HOUR_MS).toISOString() },
        }
      }
      const MOVES_ON = fridayAt(FRIDAY_LATER, '"friday-2"')
      const CANCELLED: GoogleEvent = {
        id: FRIDAY_ID,
        etag: '"friday-2"',
        status: 'cancelled',
        recurringEventId: 'gym0001',
        originalStartTime: { dateTime: FRIDAY.toISOString() },
      }

      /** Friday's row at `GYM_START`, its lead set by a save of the series, its reminder sent. */
      async function fridayOnWednesday() {
        await firstSync()
        read.listGoogleEvents.mockResolvedValueOnce(
          listed([fridayAt(GYM_START, '"friday-1"')], TOKEN_2),
        )
        vi.useFakeTimers({ toFake: ['Date'], now: LATER })
        onTestFinished(() => void vi.useRealTimers())
        expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })
        const seriesId = (await linkOf('gym0001'))!.seriesId!
        expect(
          await updateSeriesFor(OWNER, { id: seriesId, remindMinutesBefore: LEAD }),
        ).toHaveProperty('data')
        await db
          .update(events)
          .set({ reminderSentAt: RUN_AT })
          .where(and(eq(events.seriesId, seriesId), eq(events.startAt, GYM_START)))
        const rows = await rowsAtStart()
        expect(rows.map((row) => [row.id, row.remindMinutesBefore])).toEqual([
          [(await linkOf(FRIDAY_ID))!.eventId, LEAD],
        ])
        return rows[0]!
      }

      const sessions = async () =>
        (await eventsOf())
          .filter((row) => row.startAt! >= GYM_START && row.startAt! <= FRIDAY_LATER)
          .filter((row) => row.title.startsWith('Gym'))
          .map((row) => [row.startAt!.toISOString(), row.title])
          .toSorted()

      it.each([
        ['moves on', MOVES_ON, [[FRIDAY_LATER.toISOString(), 'Gym']]],
        ['is cancelled', CANCELLED, []],
      ])('fills the start again when it %s', async (_what, change, friday) => {
        await fridayOnWednesday()

        await renameInGoogle(RUN_AT, [change])

        expect(await sessions()).toEqual([[GYM_START.toISOString(), RENAMED], ...friday])
        expect((await rowsAtStart()).map((row) => row.reminderSentAt)).toEqual([null])
      })

      it.each([
        ['moves on', MOVES_ON],
        ['is cancelled', CANCELLED],
      ])('keeps the other row at the start when it %s', async (_what, change) => {
        const { seriesId } = await fridayOnWednesday()
        const [beside] = await db
          .update(events)
          .set({ startAt: GYM_START, endAt: new Date(GYM_START.getTime() + HOUR_MS) })
          .where(
            and(
              eq(events.seriesId, seriesId!),
              eq(events.startAt, new Date('2027-01-18T12:00:00Z')),
            ),
          )
          .returning()

        await renameInGoogle(RUN_AT, [change])

        expect((await rowsAtStart()).map((row) => [row.id, row.title])).toEqual([
          [beside!.id, RENAMED],
        ])
      })

      const [FIXED, COMPLETED, CHECKED_IN] = PROTECTIONS
      const EDITED: (typeof PROTECTIONS)[number] = [
        'edited',
        ({ id }) =>
          db
            .update(events)
            .set({ title: 'Gym, mine', updatedAt: new Date(RUN_AT.getTime() + 1) })
            .where(eq(events.id, id)),
      ]
      it.each([FIXED!, COMPLETED!, EDITED])(
        'leaves it alone at the start when it was %s before the lookup',
        async (_how, protect) => {
          const row = await fridayOnWednesday()
          let before: unknown
          const ran = justBefore(LOOKUP, async () => {
            await protect(row)
            before = await rowsAtStart()
          })

          await renameInGoogle(RUN_AT, [MOVES_ON])

          expect(ran()).toBe(true)
          expect(await rowsAtStart()).toEqual(before)
          expect(before).toHaveLength(1)
        },
      )

      it('leaves it alone at the start when it started before the lookup', async () => {
        const LEFT_MS = 200
        const row = await fridayOnWednesday()
        const ran = justBefore(LOOKUP, () => sleep(2 * LEFT_MS))

        await renameInGoogle(new Date(GYM_START.getTime() - LEFT_MS), [MOVES_ON])

        expect(ran()).toBe(true)
        expect(await rowsAtStart()).toEqual([row])
      })

      // The series was moved an hour on in Cybond, and Google now moves it there too,
      // cancelling the session of the old hour: that session's row stands at a start
      // the new rule fills.
      describe('and an unlinked row the run deletes for its cancelled session', () => {
        const MOVED_START = new Date(GYM_START.getTime() + HOUR_MS)
        const RUN_AT_MOVED = new Date(RUN_AT.getTime() + HOUR_MS)
        const OLD_HOUR: GoogleEvent = {
          id: 'gym0001_20270106T120000Z',
          etag: '"wednesday-2"',
          status: 'cancelled',
          recurringEventId: 'gym0001',
          originalStartTime: { dateTime: GYM_START.toISOString() },
        }

        async function movedAnHourOn() {
          vi.useFakeTimers({ toFake: ['Date'], now: LATER })
          onTestFinished(() => void vi.useRealTimers())
          const row = await gymWithLead()
          const moved = await updateSeriesOccurrencesFor(OWNER, {
            eventId: row.id,
            startAt: MOVED_START.toISOString(),
            endAt: new Date(MOVED_START.getTime() + HOUR_MS).toISOString(),
          })
          expect(moved).toHaveProperty('data')
          return (await eventById(row.id))!
        }

        function moveInGoogle() {
          const start = { dateTime: '2026-11-02T08:00:00-05:00', timeZone: 'America/New_York' }
          const end = { dateTime: '2026-11-02T09:00:00-05:00', timeZone: 'America/New_York' }
          return renameInGoogle(RUN_AT_MOVED, [OLD_HOUR], { start, end })
        }

        it('fills the start again', async () => {
          await movedAnHourOn()

          await moveInGoogle()

          expect((await rowsAtStart(MOVED_START)).map(({ title }) => title)).toEqual([RENAMED])
        })

        const EDITED_LATER: (typeof PROTECTIONS)[number] = [
          'edited',
          ({ id }) =>
            db
              .update(events)
              .set({ location: 'Room 2', updatedAt: new Date(RUN_AT_MOVED.getTime() + 1) })
              .where(eq(events.id, id)),
        ]
        it.each([FIXED!, COMPLETED!, CHECKED_IN!, EDITED_LATER])(
          'leaves the row alone when it was %s before the lookup',
          async (_how, protect) => {
            const { id } = await movedAnHourOn()
            const ran = justBefore(LOOKUP, async () => protect((await eventById(id))!))

            await moveInGoogle()

            expect(ran()).toBe(true)
            expect((await rowsAtStart(MOVED_START)).map((row) => row.id)).toEqual([id])
          },
        )
      })

      it('moves it on though it was checked in before the lookup, and fills the start again', async () => {
        const row = await fridayOnWednesday()
        const [, checkIn] = CHECKED_IN!
        const ran = justBefore(LOOKUP, () => checkIn(row))

        await renameInGoogle(RUN_AT, [MOVES_ON])

        expect(ran()).toBe(true)
        expect((await eventById(row.id))!.startAt).toEqual(FRIDAY_LATER)
        expect((await rowsAtStart()).map(({ title }) => title)).toEqual([RENAMED])
      })
    })
  })

  // #545: a new series takes the columns' UTC default, as every other series
  // insert does, never the run's clock (NOW stands weeks from the real one).
  it('stamps a new series with the database’s clock, not the run’s', async () => {
    await firstSync()
    const master = await linkOf('gym0001')

    const [series] = await db
      .select({ createdAt: eventSeries.createdAt, updatedAt: eventSeries.updatedAt })
      .from(eventSeries)
      .where(eq(eventSeries.id, master!.seriesId!))
    expect(Math.abs(series!.createdAt.getTime() - Date.now())).toBeLessThan(STAMP_TOLERANCE_MS)
    expect(series!.updatedAt).toEqual(series!.createdAt)
  })

  // #473: the sweep's guard compares `updated_at` to the millisecond, so a
  // rule change from Google moves the series' stamp on even when the stamp
  // stands ahead of the run's `now`.
  it('stamps a changed series a step past the stamp it had', async () => {
    await firstSync()
    const master = await linkOf('gym0001')
    const ahead = new Date(LATER.getTime() + LEASE_HELD_MS)
    await db
      .update(eventSeries)
      .set({ updatedAt: ahead })
      .where(eq(eventSeries.id, master!.seriesId!))
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))

    await syncGoogleCalendar(OWNER, CAL, LATER)

    const [series] = await db
      .select({ updatedAt: eventSeries.updatedAt, until: eventSeries.until })
      .from(eventSeries)
      .where(eq(eventSeries.id, master!.seriesId!))
    expect(series!.until).toEqual(new Date('2027-03-31T03:59:59Z'))
    expect(series!.updatedAt).toEqual(new Date(ahead.getTime() + STAMP_STEP_MS))
  })

  it('a cancelled override drops its event and becomes a cancelled slot', async () => {
    await firstSync()
    const override = await linkOf(OVERRIDE_ID)
    read.listGoogleEvents.mockResolvedValueOnce(
      listed(
        [
          {
            id: OVERRIDE_ID,
            etag: '"cancelled"',
            status: 'cancelled',
            recurringEventId: 'gym0001',
            originalStartTime: { dateTime: '2027-01-13T07:00:00-05:00' },
          },
        ],
        TOKEN_2,
      ),
    )
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await eventById(override!.eventId)).toBeUndefined()
    expect(await linkOf(OVERRIDE_ID)).toMatchObject({
      kind: 'cancelled',
      eventId: null,
      seriesId: (await linkOf('gym0001'))!.seriesId,
    })
  })

  it('never writes a suppressed link', async () => {
    await firstSync()
    await db
      .update(googleEventLinks)
      .set({ state: 'suppressed', eventId: null })
      .where(eq(googleEventLinks.googleEventId, 'cybondinsert0001'))
    const before = await linkOf('cybondinsert0001')
    const edited = FIRST.find((i) => i.id === 'cybondinsert0001')!
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ ...edited, etag: '"edited"', summary: 'Edited' }], TOKEN_2),
    )
    const total = (await counts()).events
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await linkOf('cybondinsert0001')).toEqual(before)
    expect((await counts()).events).toBe(total)
  })

  it('never moves or deletes a fixed event: its link is detached instead', async () => {
    await firstSync()
    const conference = await linkOf('conference0001')
    const insert = await linkOf('cybondinsert0001')
    await db.update(events).set({ fixed: true }).where(eq(events.userId, OWNER))
    const fixedConference = await eventById(conference!.eventId)
    const fixedInsert = await eventById(insert!.eventId)
    const edited = FIRST.find((i) => i.id === 'cybondinsert0001')!
    read.listGoogleEvents.mockResolvedValueOnce(
      listed(
        [
          INCREMENTAL.find((i) => i.id === 'conference0001')!,
          { ...edited, etag: '"moved"', start: { dateTime: '2027-01-06T14:00:00Z' } },
        ],
        TOKEN_2,
      ),
    )
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await eventById(conference!.eventId)).toEqual(fixedConference)
    expect(await eventById(insert!.eventId)).toEqual(fixedInsert)
    expect(await linkOf('conference0001')).toMatchObject({
      state: 'detached',
      eventId: conference!.eventId,
    })
    expect(await linkOf('cybondinsert0001')).toMatchObject({ state: 'detached' })
  })

  it('#377: an override or instance whose event the person deleted is suppressed, not re-imported', async () => {
    await firstSync()
    const override = await linkOf(OVERRIDE_ID)
    const instance = await linkOf(TEAM_INSTANCE_ID)
    await db.delete(events).where(eq(events.id, override!.eventId!))
    await db.delete(events).where(eq(events.id, instance!.eventId!))
    const total = (await counts()).events
    read.listGoogleEvents.mockResolvedValueOnce(
      listed(
        [
          { ...FIRST.find((i) => i.id === OVERRIDE_ID)!, etag: '"re-edited"' },
          { ...TEAM_INSTANCES[0]!, etag: '"re-edited"' },
        ],
        TOKEN_2,
      ),
    )
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await linkOf(OVERRIDE_ID)).toMatchObject({ state: 'suppressed', eventId: null })
    expect(await linkOf(TEAM_INSTANCE_ID)).toMatchObject({ state: 'suppressed', eventId: null })
    expect((await counts()).events).toBe(total)
  })

  it('#377: a link of a kind this code does not know is left alone', async () => {
    await firstSync()
    await executeRaw(
      'ALTER TABLE google_event_links DROP CONSTRAINT google_event_links_kind_valid, DROP CONSTRAINT google_event_links_kind_shape',
    )
    try {
      await executeRaw(
        `UPDATE google_event_links SET kind = 'future', event_id = NULL WHERE google_event_id = 'dentist0001'`,
      )
      const before = await linkOf('dentist0001')
      read.listGoogleEvents.mockResolvedValueOnce(
        listed([INCREMENTAL.find((i) => i.id === 'dentist0001')!], TOKEN_2),
      )
      const total = (await counts()).events
      await syncGoogleCalendar(OWNER, CAL, LATER)
      expect(await linkOf('dentist0001')).toEqual(before)
      expect((await counts()).events).toBe(total)
    } finally {
      await executeRaw(`DELETE FROM google_event_links WHERE kind = 'future'`)
      // Both CHECKs back exactly as migration 0043 wrote them, so later cases see the real schema.
      await executeRaw(
        `ALTER TABLE google_event_links ADD CONSTRAINT google_event_links_kind_valid CHECK ("google_event_links"."kind" IN ('event','series','override','instance','cancelled','fallback'))`,
      )
      await executeRaw(KIND_SHAPE_0043)
    }
  })
})

describe('PR #376 review M1: a Google edit never rewrites a past or completed event', () => {
  const EDIT = INCREMENTAL.find((i) => i.id === 'dentist0001')!
  // A run late enough that the fallback master's expansion is due, so the
  // instance read (the hook below) lands between the state read and the batch.
  const DUE = new Date('2027-01-07T12:00:00Z')
  const EARLIER = new Date('2027-01-07T11:00:00Z')
  const EARLIER_END = new Date('2027-01-07T11:30:00Z')

  it('a completed event stays as it is and its link is detached', async () => {
    await firstSync()
    const link = await linkOf('dentist0001')
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, link!.eventId!))
    const kept = await eventById(link!.eventId)
    read.listGoogleEvents.mockResolvedValueOnce(listed([EDIT], TOKEN_2))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(await eventById(link!.eventId)).toEqual(kept)
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'detached',
      eventId: link!.eventId,
      etag: EDIT.etag,
    })
  })

  // #419: the link follows the row. Refused, the row keeps every field and its
  // link is detached with Google's etag, as a row the plan itself finds fixed,
  // past or completed; never active with the new etag over the old fields.
  for (const [why, change] of [
    ['completed', { status: 'completed' }],
    ['moved before now', { startAt: EARLIER, endAt: EARLIER_END }],
    ['fixed', { fixed: true }],
  ] as const) {
    it(`the batch never rewrites a row ${why} after the state read, and detaches its link`, async () => {
      await firstSync()
      const link = await linkOf('dentist0001')
      read.listGoogleInstances.mockClear()
      read.listGoogleEvents.mockResolvedValueOnce(listed([EDIT], TOKEN_2))
      // After the state read: the person changes the event in Cybond.
      read.listGoogleInstances.mockImplementationOnce(async () => {
        await db.update(events).set(change).where(eq(events.id, link!.eventId!))
        return []
      })
      const before = await eventById(link!.eventId)

      expect(await syncGoogleCalendar(OWNER, CAL, DUE)).toMatchObject({ kind: 'synced' })

      expect(read.listGoogleInstances).toHaveBeenCalled()
      expect(await eventById(link!.eventId)).toEqual({ ...before, ...change })
      expect(await linkOf('dentist0001')).toMatchObject({
        state: 'detached',
        eventId: link!.eventId,
        etag: EDIT.etag,
      })
    })
  }

  // The link judges the row as it stood, before the update moves it: an edit
  // Google moved before now is applied, so its link stays active too.
  for (const [where, item, startAt] of [
    ['later', EDIT, new Date('2027-01-08T16:00:00Z')],
    [
      'before now',
      {
        ...EDIT,
        start: { dateTime: '2027-01-07T06:00:00-05:00', timeZone: 'America/New_York' },
        end: { dateTime: '2027-01-07T06:30:00-05:00', timeZone: 'America/New_York' },
      },
      EARLIER,
    ],
  ] as const) {
    it(`a row still changeable at the batch is rewritten ${where} and its link stays active (#419)`, async () => {
      await firstSync()
      const link = await linkOf('dentist0001')
      read.listGoogleInstances.mockClear()
      read.listGoogleEvents.mockResolvedValueOnce(listed([item], TOKEN_2))

      expect(await syncGoogleCalendar(OWNER, CAL, DUE)).toMatchObject({ kind: 'synced' })

      expect(read.listGoogleInstances).toHaveBeenCalled()
      expect(await eventById(link!.eventId)).toMatchObject({ startAt, updatedAt: DUE })
      expect(await linkOf('dentist0001')).toMatchObject({
        state: 'active',
        eventId: link!.eventId,
        etag: EDIT.etag,
      })
    })
  }
})

// #419 review: a Google exception under another id that takes over an RDATE
// link (#756) writes its link as a fresh row, never through the upsert's
// conflict update. A refused rewrite of the row still leaves that link detached.
describe('#419: the link of an RDATE row a Google exception takes over follows the row', () => {
  const MASTER = 'rdate0419'
  const FIRST_AT = new Date('2026-12-22T09:00:00Z')
  const RDATE_AT = new Date('2027-01-08T15:00:00Z')
  const RDATE_ID = `${MASTER}_20270108T150000Z`
  const TAKEOVER_ID = `${MASTER}_other`
  const HALF_HOUR_MS = 30 * 60_000
  const utc = (at: Date) => ({ dateTime: at.toISOString(), timeZone: 'UTC' })
  const RDATE_MASTER: GoogleEvent = {
    id: MASTER,
    iCalUID: `${MASTER}@google.com`,
    etag: '"m1"',
    status: 'confirmed',
    summary: 'Weekly',
    start: utc(FIRST_AT),
    end: utc(new Date(FIRST_AT.getTime() + HALF_HOUR_MS)),
    recurrence: ['RRULE:FREQ=WEEKLY', 'RDATE:20270108T150000Z'],
  }
  const TAKEOVER: GoogleEvent = {
    id: TAKEOVER_ID,
    iCalUID: `${MASTER}@google.com`,
    etag: '"c1"',
    status: 'confirmed',
    summary: 'Weekly (edited)',
    recurringEventId: MASTER,
    originalStartTime: utc(RDATE_AT),
    start: utc(RDATE_AT),
    end: utc(new Date(RDATE_AT.getTime() + HALF_HOUR_MS)),
  }

  for (const [why, change, after] of [
    ['fixed', { fixed: true }, 'detached'],
    ['completed', { status: 'completed' }, 'detached'],
    ['left as it was', {}, 'active'],
  ] as const) {
    it(`a row ${why} after the state read leaves the new link ${after}`, async () => {
      read.listGoogleEvents.mockResolvedValueOnce(listed([RDATE_MASTER], TOKEN_1))
      expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
      const rdate = await linkOf(RDATE_ID)
      expect(rdate).toMatchObject({ kind: 'override', state: 'active' })
      const before = await eventById(rdate!.eventId)
      read.listGoogleEvents.mockResolvedValueOnce(listed([TAKEOVER], TOKEN_2))
      const raced = justBefore('with "guard"', async () => {
        if (Object.keys(change).length > 0) {
          await db.update(events).set(change).where(eq(events.id, rdate!.eventId!))
        }
      })

      expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

      expect(raced()).toBe(true)
      expect(await linkOf(RDATE_ID)).toBeUndefined()
      expect(await linkOf(TAKEOVER_ID)).toMatchObject({
        state: after,
        eventId: rdate!.eventId,
        etag: TAKEOVER.etag,
      })
      expect((await eventById(rdate!.eventId))!.title).toBe(
        after === 'active' ? TAKEOVER.summary : before!.title,
      )
    })
  }
})

// #421: a run's batch lands up to a lease after its `now`. A row that starts in
// between was upcoming when the run planned, but has started by the time the
// batch is written: the guards judge it at that instant, so it stays.
describe('#421: the batch judges a started row at its own instant, not the run’s now', () => {
  const EDIT = INCREMENTAL.find((i) => i.id === 'dentist0001')!
  const CANCEL: GoogleEvent = { id: 'dentist0001', etag: '"cancelled"', status: 'cancelled' }
  /** The run's `now`, this long before the dentist row starts: upcoming when planned. */
  const START_LEAD_MS = 500
  /** How late the batch lands after its run's reads: past the row's start. */
  const LATE_BATCH_MS = 3 * START_LEAD_MS
  const RUN_NOW = new Date(DENTIST_START.getTime() - START_LEAD_MS)

  for (const [why, item] of [
    ['rewrites', EDIT],
    ['deletes', CANCEL],
  ] as const) {
    it(`never ${why} a row that started while the run was in flight`, async () => {
      await firstSync()
      const link = await linkOf('dentist0001')
      const before = await eventById(link!.eventId)
      expect(before!.startAt).toEqual(DENTIST_START)
      read.listGoogleEvents.mockResolvedValueOnce(listed([item], TOKEN_2))
      const late = justBefore(
        'with "guard"',
        () => new Promise((resolve) => setTimeout(resolve, LATE_BATCH_MS)),
      )

      expect(await syncGoogleCalendar(OWNER, CAL, RUN_NOW)).toMatchObject({ kind: 'synced' })

      expect(late()).toBe(true)
      expect(await eventById(link!.eventId)).toEqual(before)
    })
  }

  it('detaches the link of a row it never rewrites for having started (#419)', async () => {
    await firstSync()
    const link = await linkOf('dentist0001')
    read.listGoogleEvents.mockResolvedValueOnce(listed([EDIT], TOKEN_2))
    const late = justBefore(
      'with "guard"',
      () => new Promise((resolve) => setTimeout(resolve, LATE_BATCH_MS)),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, RUN_NOW)).toMatchObject({ kind: 'synced' })

    expect(late()).toBe(true)
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'detached',
      eventId: link!.eventId,
      etag: EDIT.etag,
    })
  })

  it('keeps the link of a row it never deletes for having started: detached, owning it (#399)', async () => {
    await firstSync()
    const link = await linkOf('dentist0001')
    read.listGoogleEvents.mockResolvedValueOnce(listed([CANCEL], TOKEN_2))
    const late = justBefore(
      'with "guard"',
      () => new Promise((resolve) => setTimeout(resolve, LATE_BATCH_MS)),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, RUN_NOW)).toMatchObject({ kind: 'synced' })

    expect(late()).toBe(true)
    expect(await eventById(link!.eventId)).toBeDefined()
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'detached',
      eventId: link!.eventId,
      releasedAt: null,
    })
  })
})

// #399: the batch lands after the run's reads, and the person may change or
// delete a linked row in between. A row deleted then never fails the batch on
// its link's foreign key; a row the batch's delete spares keeps a link that owns it.
describe('#399: a linked row changed or deleted while the run is in flight', () => {
  const EDIT = INCREMENTAL.find((i) => i.id === 'dentist0001')!
  const CANCEL: GoogleEvent = { id: 'dentist0001', etag: '"cancelled"', status: 'cancelled' }

  it('a row deleted mid-run: the edit lands, its link is suppressed and names nothing', async () => {
    await firstSync()
    const link = (await linkOf('dentist0001'))!
    read.listGoogleEvents.mockResolvedValueOnce(listed([EDIT], TOKEN_2))
    const deleted = justBefore('with "guard"', () =>
      db.delete(events).where(eq(events.id, link.eventId!)),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(deleted()).toBe(true)
    expect(await eventById(link.eventId)).toBeUndefined()
    // As the person's delete between runs leaves it: no row, and no re-import.
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'suppressed',
      eventId: null,
      releasedAt: null,
      etag: EDIT.etag,
    })
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_2, lastError: null })

    read.listGoogleEvents.mockResolvedValueOnce(listed([EDIT], 'token-3'))
    await syncGoogleCalendar(OWNER, CAL, new Date(LATER.getTime() + HOUR_MS))
    expect((await eventsOf()).filter((e) => e.title === EDIT.summary)).toEqual([])
  })

  for (const [why, change] of [
    ['fixed', { fixed: true }],
    ['completed', { status: 'completed' }],
    ['edited', { title: 'Kept by the person', updatedAt: new Date(LATER.getTime() + 60_000) }],
  ] as const) {
    it(`a Google delete of a row ${why} mid-run: the row stays, its link detached and owning it`, async () => {
      await firstSync()
      const link = (await linkOf('dentist0001'))!
      const before = await eventById(link.eventId)
      read.listGoogleEvents.mockResolvedValueOnce(listed([CANCEL], TOKEN_2))
      const changed = justBefore('with "guard"', () =>
        db.update(events).set(change).where(eq(events.id, link.eventId!)),
      )

      expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

      expect(changed()).toBe(true)
      expect(await eventById(link.eventId)).toEqual({ ...before, ...change })
      // Never unlinked-yet-imported: the link still names the row, so no later
      // run imports it again, and it is no release another calendar adopts.
      expect(await linkOf('dentist0001')).toMatchObject({
        state: 'detached',
        eventId: link.eventId,
        releasedAt: null,
      })

      read.listGoogleEvents.mockResolvedValueOnce(listed([EDIT], 'token-3'))
      await syncGoogleCalendar(OWNER, CAL, new Date(LATER.getTime() + HOUR_MS))
      expect(await eventById(link.eventId)).toEqual({ ...before, ...change })
      // No second row: the kept one is still the item's.
      expect(
        (await eventsOf()).filter((e) => e.id !== link.eventId && e.title === EDIT.summary),
      ).toEqual([])
    })
  }

  it('a series deleted mid-run: none of its rows lands, and its links are suppressed', async () => {
    await firstSync()
    const master = (await linkOf('gym0001'))!
    const before = new Set((await eventsOf()).map((e) => e.id))
    const GYM = INCREMENTAL.filter((i) => i.id?.startsWith('gym0001'))
    const SKIPPED: GoogleEvent = {
      id: 'gym0001_20270118T120000Z',
      etag: '"3410000000000014"',
      status: 'cancelled',
      recurringEventId: 'gym0001',
      originalStartTime: { dateTime: '2027-01-18T07:00:00-05:00', timeZone: 'America/New_York' },
    }
    read.listGoogleEvents.mockResolvedValueOnce(listed([...GYM, SKIPPED], TOKEN_2))
    const deleted = justBefore('with "guard"', () =>
      db.delete(eventSeries).where(eq(eventSeries.id, master.seriesId!)),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(deleted()).toBe(true)
    expect(await eventSeriesById(master.seriesId!)).toBeUndefined()
    // Nothing of the deleted series comes back: no new row, no row naming it.
    expect((await eventsOf()).filter((e) => !before.has(e.id))).toEqual([])
    // As the person's delete between runs leaves them: suppressed, naming nothing.
    expect(await linkOf('gym0001')).toMatchObject({ state: 'suppressed', seriesId: null })
    expect(await linkOf('gym0001_20270115T120000Z')).toMatchObject({
      state: 'suppressed',
      eventId: null,
    })
    expect(await linkOf('gym0001_20270118T120000Z')).toMatchObject({
      state: 'suppressed',
      seriesId: null,
    })
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_2, lastError: null })

    const after = (await eventsOf()).length
    read.listGoogleEvents.mockResolvedValueOnce(
      listed(
        GYM.map((i) => ({ ...i, etag: `"${i.id}-again"` })),
        'token-3',
      ),
    )
    await syncGoogleCalendar(OWNER, CAL, new Date(LATER.getTime() + HOUR_MS))
    expect((await eventsOf()).length).toBe(after)
    expect((await counts()).series).toBe(0)
  })

  for (const [why, change] of [
    ['fixed', { fixed: true }],
    ['completed', { status: 'completed' }],
  ] as const) {
    it(`a one-off turned recurring, its row ${why} mid-run: the batch rolls back, the next run detaches`, async () => {
      await firstSync()
      const link = (await linkOf('dentist0001'))!
      const before = await eventById(link.eventId)
      const seriesBefore = (await counts()).series
      const RECURRING = { ...EDIT, recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4'] }
      read.listGoogleEvents.mockResolvedValueOnce(listed([RECURRING], TOKEN_2))
      const changed = justBefore('with "guard"', () =>
        db.update(events).set(change).where(eq(events.id, link.eventId!)),
      )

      // The retired row was spared: no new series beside it, and the link not moved off it.
      expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toEqual({ kind: 'lost-lease' })

      expect(changed()).toBe(true)
      expect(await eventById(link.eventId)).toEqual({ ...before, ...change })
      expect(await linkOf('dentist0001')).toEqual(link)
      expect((await counts()).series).toBe(seriesBefore)
      expect(await calendarState()).toMatchObject({ syncToken: TOKEN_1, lastError: null })

      // The next run reads the row as kept: the link stays on it, detached, and
      // the kind change makes no series beside it.
      read.listGoogleEvents.mockResolvedValueOnce(listed([RECURRING], 'token-3'))
      expect(
        await syncGoogleCalendar(OWNER, CAL, new Date(LATER.getTime() + HOUR_MS)),
      ).toMatchObject({ kind: 'synced' })
      expect(await linkOf('dentist0001')).toMatchObject({
        kind: 'event',
        state: 'detached',
        eventId: link.eventId,
        seriesId: null,
      })
      expect(await eventById(link.eventId)).toEqual({ ...before, ...change })
      expect((await counts()).series).toBe(seriesBefore)
      expect(
        (await eventsOf()).filter((e) => e.id !== link.eventId && e.title === EDIT.summary),
      ).toEqual([])
    })
  }
})

// #401 m5: a sweep (or a rule edit) that read a series before a sync changed it
// writes nothing over the sync: the sync stamps the series it changes
// (SERIES_STAMP), and the sweep's write is a compare-and-set on that stamp
// (#386). One that lands first is undone by the sync's own clear in its batch.
describe('#401 m5: a series sweep against a running sync', () => {
  /** A slot past the rule Google's edit ends the gym series at. */
  const STALE_AT = new Date('2027-04-02T12:00:00Z')
  const STALE_THROUGH = new Date('2027-06-30T00:00:00Z')

  async function gymVersion() {
    const master = (await linkOf('gym0001'))!
    const series = (await eventSeriesById(master.seriesId!))!
    return {
      id: series.id,
      updatedAt: series.updatedAt,
      generatedThrough: series.generatedThrough,
    }
  }

  function staleRow(seriesId: string) {
    return {
      userId: OWNER,
      seriesId,
      title: 'Gym',
      startAt: STALE_AT,
      endAt: new Date(STALE_AT.getTime() + HOUR_MS),
    }
  }

  async function staleRows(): Promise<unknown[]> {
    return (await eventsOf()).filter((e) => e.startAt?.getTime() === STALE_AT.getTime())
  }

  it('a sweep that read the series before the sync claims nothing after it', async () => {
    await firstSync()
    const version = await gymVersion()
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(
      await writeGuardedOne(version, {
        rows: [staleRow(version.id)],
        generatedThrough: STALE_THROUGH,
      }),
    ).toEqual({ claimed: false, inserted: 0, failed: false })
    expect(await staleRows()).toEqual([])
    expect((await eventSeriesById(version.id))!.generatedThrough).not.toEqual(STALE_THROUGH)
  })

  it('a sweep that lands mid-run stands until the next run undoes it', async () => {
    await firstSync()
    const version = await gymVersion()
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))
    let swept: unknown
    const sweep = justBefore('with "guard"', async () => {
      swept = await writeGuardedOne(version, {
        rows: [staleRow(version.id)],
        generatedThrough: STALE_THROUGH,
      })
    })

    // The sweep stamps the series, and a rebuild rests on the series as read.
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toEqual({ kind: 'lost-lease' })
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(sweep()).toBe(true)
    expect(swept).toEqual({ claimed: true, inserted: 1, failed: false })
    expect(await staleRows()).toEqual([])
    const after = (await eventSeriesById(version.id))!
    expect(after.until).toEqual(new Date('2027-03-31T03:59:59Z'))
    expect(after.generatedThrough).not.toEqual(STALE_THROUGH)
  })
})

// #401 m5: a series edit in Cybond against a running sync that rewrites the
// series. An edit that read the series before the sync's batch is refused by
// its own compare-and-set on the rule (`ruleAsRead`, #851). One that lands
// after the sync's reads makes the sync's series UPDATE (a compare-and-set on
// the rule as read and `fixed = false`) miss, and the batch rolls back as a
// lost lease: the sync planned its rows from the series as it read it, so they
// would no longer follow the series. The next run reads the edit and rewrites.
describe('#401 m5: a series edit against a running sync', () => {
  const ZONE = 'America/New_York'
  const MONDAY = 1
  /** 18:00 on the series' wall clock: a time Google's gym rule never generates at. */
  const EDIT_MINUTES = 18 * 60
  /** Google's gym rule, 07:00 on the series' wall clock. */
  const GOOGLE_MINUTES = 7 * 60
  const GOOGLE_UNTIL = new Date('2027-03-31T03:59:59Z')
  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const wallClockFormat = new Intl.DateTimeFormat('en-US', {
    timeZone: ZONE,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })

  function wallClock(at: Date): { readonly weekday: number; readonly minutes: number } {
    const part = (type: string): string =>
      wallClockFormat.formatToParts(at).find((p) => p.type === type)!.value
    return {
      weekday: WEEKDAYS.indexOf(part('weekday')),
      minutes: Number(part('hour')) * 60 + Number(part('minute')),
    }
  }

  beforeEach(() => {
    // The edit's own clock (`updateSeriesFor` reads it): the sync's `now`.
    vi.useFakeTimers({ toFake: ['Date'], now: LATER })
    onTestFinished(() => {
      vi.useRealTimers()
    })
  })

  async function gymSeriesId(): Promise<string> {
    await firstSync()
    return (await linkOf('gym0001'))!.seriesId!
  }

  /**
   * The series as stored and its upcoming rows agree: every pending row no link
   * names sits at its weekday's time (a variant's, else the series'), none past
   * the series' end, and no two rows of the series share a start.
   */
  async function expectRowsFollowTheSeries(seriesId: string): Promise<void> {
    const series = (await eventSeriesById(seriesId))!
    const linked = new Set(
      (
        await db
          .select({ eventId: googleEventLinks.eventId })
          .from(googleEventLinks)
          .where(eq(googleEventLinks.userId, OWNER))
      ).map((row) => row.eventId),
    )
    const all = (await eventsOf()).filter((row) => row.seriesId === seriesId)
    const generated = all.filter(
      (row) => row.status === 'pending' && row.startAt! > LATER && !linked.has(row.id),
    )
    expect(generated.length).toBeGreaterThan(0)
    const stale = generated.filter((row) => {
      const { weekday, minutes } = wallClock(row.startAt!)
      const variant = series.dayVariants.find((v) => v.weekday === weekday)
      const past = series.until !== null && row.startAt! > series.until
      return past || minutes !== (variant?.startMinutes ?? series.startMinutes)
    })
    expect(stale.map((row) => row.startAt)).toEqual([])
    const starts = all.map((row) => row.startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
  }

  it('an edit that read the series before the sync landed is refused, and writes nothing', async () => {
    const seriesId = await gymSeriesId()
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))
    let outcome: unknown
    const synced = justBefore('update "event_series"', async () => {
      outcome = await syncGoogleCalendar(OWNER, CAL, LATER)
    })

    const edit = await updateSeriesFor(OWNER, { id: seriesId, startMinutes: EDIT_MINUTES })

    expect(synced()).toBe(true)
    expect(outcome).toMatchObject({ kind: 'synced' })
    expect(edit).toHaveProperty('error')
    expect(await eventSeriesById(seriesId)).toMatchObject({
      startMinutes: GOOGLE_MINUTES,
      until: GOOGLE_UNTIL,
    })
    await expectRowsFollowTheSeries(seriesId)
  })

  it('a rule edit that lands mid-run rolls the sync back; the next run rewrites the edited series', async () => {
    const seriesId = await gymSeriesId()
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))
    const variant = { weekday: MONDAY, startMinutes: EDIT_MINUTES }
    let edit: unknown
    const edited = justBefore('with "guard"', async () => {
      edit = await updateSeriesFor(OWNER, { id: seriesId, dayVariants: [variant] })
    })

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toEqual({ kind: 'lost-lease' })

    expect(edited()).toBe(true)
    expect(edit).toHaveProperty('data')
    expect(await eventSeriesById(seriesId)).toMatchObject({ dayVariants: [variant], until: null })
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_1, lastError: null })
    await expectRowsFollowTheSeries(seriesId)

    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })
    expect(await eventSeriesById(seriesId)).toMatchObject({
      dayVariants: [variant],
      startMinutes: GOOGLE_MINUTES,
      until: GOOGLE_UNTIL,
    })
    await expectRowsFollowTheSeries(seriesId)
  })

  it('a save that fixes the series mid-run rolls the sync back; the next run detaches it', async () => {
    const seriesId = await gymSeriesId()
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))
    const fixed = justBefore('with "guard"', () =>
      updateSeriesFor(OWNER, { id: seriesId, fixed: true }),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toEqual({ kind: 'lost-lease' })

    expect(fixed()).toBe(true)
    expect(await eventSeriesById(seriesId)).toMatchObject({ fixed: true, until: null })
    await expectRowsFollowTheSeries(seriesId)

    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })
    expect(await linkOf('gym0001')).toMatchObject({ state: 'detached', seriesId })
    expect(await eventSeriesById(seriesId)).toMatchObject({ fixed: true, until: null })
    await expectRowsFollowTheSeries(seriesId)
  })
})

describe('the 410 resync', () => {
  it('runs one full list and imports nothing twice', async () => {
    await firstSync()
    const before = await counts()
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed(FIRST, TOKEN_2))

    await syncGoogleCalendar(OWNER, CAL, LATER)

    expect(read.listGoogleEvents).toHaveBeenCalledTimes(3)
    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: CAL,
      syncToken: null,
      now: LATER,
    })
    expect(await counts()).toEqual(before)
    expect(await calendarState()).toMatchObject({
      syncToken: TOKEN_2,
      firstSyncedAt: NOW,
      lastError: null,
    })
  })

  it('records the error and stops when the full list fails too: no loop, old token kept', async () => {
    await firstSync()
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockRejectedValue(gone())

    const outcome = await syncGoogleCalendar(OWNER, CAL, LATER)

    expect(outcome).toEqual({ kind: 'failed', error: 'resync:GaxiosError' })
    expect(read.listGoogleEvents).toHaveBeenCalledTimes(3)
    expect(await calendarState()).toMatchObject({
      syncToken: TOKEN_1,
      lastError: 'resync:GaxiosError',
      lastErrorAt: LATER,
      syncLockedUntil: null,
    })
  })
})

// #798: the person turns tracking on for an imported series. The save reaches
// the series' pending rows and rewrites no rule, and the next sync keeps it:
// the import never writes `tracked` on a series or a row it already holds, a
// new override or RDATE row takes the series' value, and a Google rule change
// rebuilds from the stored series, flag included. No row is duplicated.
describe('tracking an imported series (#798)', () => {
  async function trackGym(): Promise<string> {
    await firstSync()
    const seriesId = (await linkOf('gym0001'))!.seriesId!
    const saved = await updateSeriesFor(OWNER, { id: seriesId, tracked: true })
    expect(saved).toHaveProperty('data')
    return seriesId
  }

  async function rowsOf(seriesId: string) {
    return (await eventsOf()).filter((row) => row.seriesId === seriesId)
  }

  function expectTrackedAndUnique(rows: Awaited<ReturnType<typeof rowsOf>>): void {
    const pending = rows.filter((row) => row.status === 'pending')
    expect(pending.length).toBeGreaterThan(0)
    expect(pending.every((row) => row.tracked)).toBe(true)
    const starts = rows.map((row) => row.startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
  }

  it('the save tracks every pending row of it and rebuilds none', async () => {
    await firstSync()
    const seriesId = (await linkOf('gym0001'))!.seriesId!
    const before = (await rowsOf(seriesId)).map((row) => row.id).sort()

    await updateSeriesFor(OWNER, { id: seriesId, tracked: true })

    const rows = await rowsOf(seriesId)
    expect(rows.map((row) => row.id).sort()).toEqual(before)
    expectTrackedAndUnique(rows)
  })

  it('stays tracked through a 410 full re-list, on the same rows, with no duplicate', async () => {
    const seriesId = await trackGym()
    const before = (await rowsOf(seriesId)).map((row) => row.id).sort()
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed(FIRST, TOKEN_2))

    await syncGoogleCalendar(OWNER, CAL, LATER)

    expect(await eventSeriesById(seriesId)).toMatchObject({ tracked: true })
    expect(await linkOf('gym0001')).toMatchObject({ state: 'active', seriesId })
    const rows = await rowsOf(seriesId)
    expect(rows.map((row) => row.id).sort()).toEqual(before)
    expectTrackedAndUnique(rows)
  })

  it('stays tracked through an incremental sync: its rebuilt rows and new override too', async () => {
    const seriesId = await trackGym()
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))

    await syncGoogleCalendar(OWNER, CAL, LATER)

    expect(await eventSeriesById(seriesId)).toMatchObject({ tracked: true })
    expect(await linkOf('gym0001')).toMatchObject({ state: 'active', seriesId })
    const moved = await linkOf('gym0001_20270115T120000Z')
    expect(await eventById(moved!.eventId)).toMatchObject({ seriesId, tracked: true })
    expectTrackedAndUnique(await rowsOf(seriesId))
  })

  it('an untracked imported series gives its new override no tracking', async () => {
    await firstSync()
    const seriesId = (await linkOf('gym0001'))!.seriesId!
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, TOKEN_2))

    await syncGoogleCalendar(OWNER, CAL, LATER)

    const moved = await linkOf('gym0001_20270115T120000Z')
    expect(await eventById(moved!.eventId)).toMatchObject({ seriesId, tracked: false })
  })

  // The real round, "Sync now" (`syncUserCalendars`): it syncs each selected
  // calendar, then plans the collapse of the person's stored duplicates
  // (`collapseDuplicates`, log mode), which a lone `syncGoogleCalendar` never
  // runs. The same master was imported into two calendars before "import once":
  // the person tracks the later copy, and the round's own uid fill makes the
  // pair a duplicate. `fillEdited` reads `tracked`, so the plan keeps that copy
  // and retires the untouched one; read as untouched, the tracked copy would be
  // the one retired (the first imported is the default keeper).
  it('the next round’s collapse keeps a tracked copy of a series held in two calendars', async () => {
    await addCalendar(OTHER_CAL)
    const copy: GoogleEvent = { ...FIRST.find((item) => item.id === 'gym0001')!, id: 'gym-b' }
    read.listGoogleEvents.mockResolvedValueOnce(listed([copy], TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
    // Stored before #377: no iCalUID yet, so this calendar imports its own copy.
    await db
      .update(googleEventLinks)
      .set({ icalUid: null })
      .where(eq(googleEventLinks.calendarId, OTHER_CAL))
    const seriesId = await trackGym()
    const untracked = (await linkOf('gym-b', OTHER_CAL))!
    expect(untracked.seriesId).not.toBe(seriesId)

    const info = vi.spyOn(logger, 'info')
    onTestFinished(() => info.mockRestore())
    // Both last synced at NOW, so by id: this calendar's delta is empty; the other lists its copy.
    read.listGoogleEvents
      .mockResolvedValueOnce(listed([], TOKEN_2))
      .mockResolvedValueOnce(listed([copy], TOKEN_2))
    const sync = { startedMs: LATER.getTime(), maxDurationS: SETTINGS_MAX_DURATION_S }
    expect(await syncUserCalendars(OWNER, sync, () => LATER)).toMatchObject({
      synced: 2,
      failed: 0,
    })

    expect(await linkOf('gym-b', OTHER_CAL)).toMatchObject({ icalUid: copy.iCalUID })
    const planned = info.mock.calls.find(
      ([, message]) => message === 'Google import duplicates planned (log only)',
    )
    expect(planned?.[0]).toMatchObject({
      groups: 1,
      keep: 1,
      retire: 1,
      detach: 0,
      retireIds: [{ linkId: untracked.id, eventId: null, seriesId: untracked.seriesId }],
      detachIds: [],
    })
    expect(await eventSeriesById(seriesId)).toMatchObject({ tracked: true })
    expect(await linkOf('gym0001')).toMatchObject({ state: 'active', seriesId })
    expectTrackedAndUnique(await rowsOf(seriesId))
  })
})

describe('the lease and the one batch', () => {
  it('skips a calendar whose lease another run holds', async () => {
    const held = new Date(NOW.getTime() + LEASE_HELD_MS)
    await db
      .update(googleImportCalendars)
      .set({ syncLockedUntil: held })
      .where(eq(googleImportCalendars.userId, OWNER))

    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toEqual({ kind: 'skipped' })
    expect(read.listGoogleEvents).not.toHaveBeenCalled()
    expect((await calendarState()).syncLockedUntil).toEqual(held)
  })

  it('skips a calendar that is not selected', async () => {
    await db
      .update(googleImportCalendars)
      .set({ selected: false })
      .where(eq(googleImportCalendars.userId, OWNER))
    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toEqual({ kind: 'skipped' })
    expect(read.listGoogleEvents).not.toHaveBeenCalled()
  })

  it('a failure mid-batch writes nothing and keeps the old token', async () => {
    await executeRaw(
      'CREATE TRIGGER refuse_link_write BEFORE INSERT ON google_event_links FOR EACH ROW EXECUTE FUNCTION refuse_link_write()',
    )
    const outcome = await firstSync()

    expect(outcome).toMatchObject({ kind: 'failed' })
    expect((outcome as { error: string }).error).toMatch(/^write:/)
    expect(await counts()).toEqual({ links: 0, events: 0, series: 0 })
    expect(await calendarState()).toMatchObject({
      syncToken: null,
      firstSyncedAt: null,
      lastSyncedAt: null,
      syncLockedUntil: null,
    })
    expect((await calendarState()).lastError).toMatch(/^write:/)
  })

  it('a run whose lease ran out, unreclaimed, rolls its batch back (#745)', async () => {
    // Every lease this run claims has already run out: nothing reclaimed it, but
    // its batch lands past it, which bounds how late a release can land. The lease
    // is still this run's, so the rollback is recorded as write:LeaseExpired (#407).
    await executeRaw(
      `CREATE FUNCTION outlive_lease() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.sync_locked_until := date_trunc('milliseconds', now() - interval '1 second'); RETURN NEW; END $$`,
    )
    await executeRaw(
      'CREATE TRIGGER outlive_lease BEFORE UPDATE ON google_import_calendars FOR EACH ROW WHEN (NEW.sync_locked_until > now()) EXECUTE FUNCTION outlive_lease()',
    )
    onTestFinished(async () => {
      await executeRaw('DROP TRIGGER IF EXISTS outlive_lease ON google_import_calendars')
      await executeRaw('DROP FUNCTION IF EXISTS outlive_lease()')
    })

    expect(await firstSync()).toEqual({ kind: 'failed', error: SYNC_LEASE_EXPIRED_ERROR })

    expect(read.listGoogleEvents).toHaveBeenCalledOnce()
    expect(await counts()).toEqual({ links: 0, events: 0, series: 0 })
    expect(await calendarState()).toMatchObject({
      syncToken: null,
      firstSyncedAt: null,
      lastError: SYNC_LEASE_EXPIRED_ERROR,
      syncLockedUntil: null,
    })
  })
})

describe('the review fixes (M2, M3, m4, m6)', () => {
  const MS_PER_DAY = 86_400_000
  const TWO_DAYS = new Date('2027-01-07T12:00:00Z')
  const OTHER_LEASE = new Date('2027-01-05T12:30:00Z')
  const CLOCK_SKEW_MS = 5_000

  it('m6: a run that lost its lease rolls its whole batch back and frees nothing', async () => {
    read.listGoogleEvents.mockImplementationOnce(async () => {
      // Another run claimed the calendar after this run's lease ran out.
      await db
        .update(googleImportCalendars)
        .set({ syncLockedUntil: OTHER_LEASE })
        .where(eq(googleImportCalendars.userId, OWNER))
      return listed(FIRST, TOKEN_1)
    })

    const outcome = await syncGoogleCalendar(OWNER, CAL, NOW)

    // Told apart from a failure: the calendar is the newer run's, so no last_error.
    expect(outcome).toEqual({ kind: 'lost-lease' })
    expect(await counts()).toEqual({ links: 0, events: 0, series: 0 })
    expect(await calendarState()).toMatchObject({
      syncToken: null,
      firstSyncedAt: null,
      // The newer run's lease is untouched, and so is its row.
      syncLockedUntil: OTHER_LEASE,
      lastError: null,
    })
  })

  it('M2: a deselect that lands mid-run is never overwritten by the batch', async () => {
    await firstSync()
    const dentist = FIRST.find((item) => item.id === 'dentist0001')!
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ ...dentist, etag: '"edited"', summary: 'Dentist (moved)' }], TOKEN_2),
    )
    // After the state read: the person deselects the calendar ("keep").
    read.listGoogleInstances.mockImplementationOnce(async () => {
      await db
        .update(googleImportCalendars)
        .set({ selected: false })
        .where(eq(googleImportCalendars.userId, OWNER))
      await db
        .update(googleEventLinks)
        .set({ state: 'detached' })
        .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.state, 'active')))
      return []
    })

    const outcome = await syncGoogleCalendar(OWNER, CAL, TWO_DAYS)

    expect(read.listGoogleInstances).toHaveBeenCalled()
    // The guard needs `selected`: a lost lease, with no last_error on a deselected calendar.
    expect(outcome).toEqual({ kind: 'lost-lease' })
    const link = await linkOf('dentist0001')
    expect(link).toMatchObject({ state: 'detached', etag: dentist.etag })
    expect(await eventById(link!.eventId)).toMatchObject({ title: 'Dentist' })
    const links = await db.select().from(googleEventLinks).where(eq(googleEventLinks.userId, OWNER))
    expect(links.filter((row) => row.state === 'active')).toEqual([])
    expect(await calendarState()).toMatchObject({
      selected: false,
      syncToken: TOKEN_1,
      syncLockedUntil: null,
      lastError: null,
    })
  })

  it('a link suppressed mid-run keeps every stored column: the upsert updates active links only', async () => {
    await firstSync()
    const dentist = FIRST.find((item) => item.id === 'dentist0001')!
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ ...dentist, etag: '"edited"', summary: 'Dentist (moved)' }], TOKEN_2),
    )
    // After the state read, the link loses its target and is suppressed.
    read.listGoogleInstances.mockImplementationOnce(async () => {
      await db
        .update(googleEventLinks)
        .set({ state: 'suppressed', eventId: null })
        .where(
          and(
            eq(googleEventLinks.userId, OWNER),
            eq(googleEventLinks.googleEventId, 'dentist0001'),
          ),
        )
      return []
    })

    const outcome = await syncGoogleCalendar(OWNER, CAL, TWO_DAYS)

    expect(read.listGoogleInstances).toHaveBeenCalled()
    expect(outcome).toMatchObject({ kind: 'synced' })
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'suppressed',
      eventId: null,
      etag: dentist.etag,
    })
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_2, lastError: null })
  })

  it('M3: a 410 resync retires what Google deleted while the token was expired', async () => {
    await firstSync()
    const dentistEvent = (await linkOf('dentist0001'))!.eventId
    const teamEvent = (await linkOf(TEAM_INSTANCE_ID))!.eventId
    const gym = await linkOf('gym0001')
    const override = await linkOf(OVERRIDE_ID)
    const expanded = read.listGoogleInstances.mock.calls.length
    const kept = FIRST.filter((item) => item.id !== 'dentist0001' && item.id !== 'teamsync0001')
    // The gym master is missing too, with its override and cancelled instance. It
    // starts before the listed window but has no end, so Google's full list would
    // still hold it: Google deleted it.
    const withoutGym = kept.filter(
      (item) => item.id !== 'gym0001' && item.recurringEventId !== 'gym0001',
    )
    const upcoming = async () =>
      (await eventsOf()).filter(
        (e) => e.seriesId === gym!.seriesId && e.startAt !== null && e.startAt > LATER,
      )
    expect((await upcoming()).map((e) => e.id)).toContain(override!.eventId)
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed(withoutGym, TOKEN_2))

    const outcome = await syncGoogleCalendar(OWNER, CAL, LATER)

    // The one-off, the fallback instance, the series and the override.
    expect(outcome).toMatchObject({ kind: 'synced', summary: { removed: 4 } })
    expect(await eventById(dentistEvent)).toBeUndefined()
    expect(await eventById(teamEvent)).toBeUndefined()
    expect(await linkOf('dentist0001')).toMatchObject({ state: 'suppressed', eventId: null })
    expect(await linkOf('teamsync0001')).toMatchObject({ state: 'suppressed' })
    expect(await linkOf(TEAM_INSTANCE_ID)).toMatchObject({ state: 'suppressed', eventId: null })
    expect(await linkOf('gym0001')).toMatchObject({ state: 'detached', seriesId: gym!.seriesId })
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, gym!.seriesId!))
    expect(series!.until).toEqual(LATER)
    expect(await upcoming()).toEqual([])
    // The series' override goes with it, and no child link stays active.
    expect(await eventById(override!.eventId)).toBeUndefined()
    expect(await linkOf(OVERRIDE_ID)).toMatchObject({ state: 'suppressed', eventId: null })
    expect(await linkOf('gym0001_20270111T120000Z')).toMatchObject({
      state: 'suppressed',
      seriesId: null,
    })
    // The gone fallback master was never expanded again.
    expect(read.listGoogleInstances).toHaveBeenCalledTimes(expanded)
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_2, lastError: null })
  })

  it('M3: a 410 resync leaves a series that ended before the listed window alone', async () => {
    await firstSync()
    const gym = await linkOf('gym0001')
    // Ended before the window: Google's full list never holds it, so missing says nothing.
    const ended = new Date(LATER.getTime() - 2 * FIRST_SYNC_PAST_DAYS * MS_PER_DAY)
    await db.update(eventSeries).set({ until: ended }).where(eq(eventSeries.id, gym!.seriesId!))
    const [before] = await db.select().from(eventSeries).where(eq(eventSeries.id, gym!.seriesId!))
    const total = (await counts()).events
    read.listGoogleEvents.mockResolvedValueOnce({ kind: 'syncTokenExpired' }).mockResolvedValueOnce(
      listed(
        FIRST.filter((item) => item.id !== 'gym0001'),
        TOKEN_2,
      ),
    )

    const outcome = await syncGoogleCalendar(OWNER, CAL, LATER)

    expect(outcome).toMatchObject({ kind: 'synced', summary: { removed: 0 } })
    expect(await linkOf('gym0001')).toEqual(gym)
    const [after] = await db.select().from(eventSeries).where(eq(eventSeries.id, gym!.seriesId!))
    expect(after).toEqual(before)
    expect((await counts()).events).toBe(total)
  })

  it('m4: the lease is set and judged by the database clock, not the caller’s now', async () => {
    // Held for another minute by the database's clock, though long past by the caller's.
    const held = new Date(Date.now() + LEASE_HELD_MS)
    await db
      .update(googleImportCalendars)
      .set({ syncLockedUntil: held })
      .where(eq(googleImportCalendars.userId, OWNER))
    const callerNow = new Date(held.getTime() + LEASE_HELD_MS)

    expect(await syncGoogleCalendar(OWNER, CAL, callerNow)).toEqual({ kind: 'skipped' })

    await db
      .update(googleImportCalendars)
      .set({ syncLockedUntil: null })
      .where(eq(googleImportCalendars.userId, OWNER))
    let claimed: Date | null = null
    read.listGoogleEvents.mockImplementationOnce(async () => {
      claimed = (await calendarState()).syncLockedUntil
      return listed([], TOKEN_1)
    })
    const start = Date.now()
    await syncGoogleCalendar(OWNER, CAL, NOW)

    expect(claimed!.getTime()).toBeGreaterThanOrEqual(start + SYNC_LEASE_MS - CLOCK_SKEW_MS)
    expect(claimed!.getTime()).toBeLessThanOrEqual(Date.now() + SYNC_LEASE_MS + CLOCK_SKEW_MS)
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_1, syncLockedUntil: null })
  })

  it('#407, #411: a round’s shorter lease is claimed for that length, and its batch still lands', async () => {
    const ROUND_LEASE_MS = 30_000
    let claimed: Date | null = null
    read.listGoogleEvents.mockImplementationOnce(async () => {
      claimed = (await calendarState()).syncLockedUntil
      return listed(FIRST, TOKEN_1)
    })
    const start = Date.now()
    const outcome = await syncGoogleCalendar(OWNER, CAL, NOW, undefined, ROUND_LEASE_MS)

    expect(claimed!.getTime()).toBeGreaterThanOrEqual(start + ROUND_LEASE_MS - CLOCK_SKEW_MS)
    expect(claimed!.getTime()).toBeLessThanOrEqual(Date.now() + ROUND_LEASE_MS + CLOCK_SKEW_MS)
    expect(outcome).toMatchObject({ kind: 'synced' })
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_1, syncLockedUntil: null })
    expect((await counts()).events).toBeGreaterThan(0)
  })

  // #407 review: a run that outlives its own lease records why, so Settings shows
  // it and the on-read sync backs off for its hour instead of repeating it at once.
  const SHORT_LEASE_MS = 1
  const OUTRUN_LEASE_MS = 50
  const outrunLease = () => new Promise((resolve) => setTimeout(resolve, OUTRUN_LEASE_MS))

  it('#407: a run that outlives its own lease records write:LeaseExpired and backs off', async () => {
    read.listGoogleEvents.mockImplementationOnce(async () => {
      await outrunLease()
      return listed(FIRST, TOKEN_1)
    })

    const outcome = await syncGoogleCalendar(OWNER, CAL, NOW, undefined, SHORT_LEASE_MS)

    expect(outcome).toEqual({ kind: 'failed', error: SYNC_LEASE_EXPIRED_ERROR })
    expect(await counts()).toEqual({ links: 0, events: 0, series: 0 })
    expect(await calendarState()).toMatchObject({
      syncToken: null,
      firstSyncedAt: null,
      lastError: SYNC_LEASE_EXPIRED_ERROR,
      lastErrorAt: NOW,
      // Its own lease, so its release still frees the calendar.
      syncLockedUntil: null,
    })
    // The recorded failure is the newest run: the on-read sync waits out its hour.
    expect(await syncIfStale(OWNER, readAt(NOW), () => NOW)).toEqual({ kind: 'fresh' })
  })

  it('#407: a run whose lease ran out and another run took over stays silent', async () => {
    read.listGoogleEvents.mockImplementationOnce(async () => {
      await outrunLease()
      await db
        .update(googleImportCalendars)
        .set({ syncLockedUntil: OTHER_LEASE })
        .where(eq(googleImportCalendars.userId, OWNER))
      return listed(FIRST, TOKEN_1)
    })

    const outcome = await syncGoogleCalendar(OWNER, CAL, NOW, undefined, SHORT_LEASE_MS)

    expect(outcome).toEqual({ kind: 'lost-lease' })
    expect(await counts()).toEqual({ links: 0, events: 0, series: 0 })
    expect(await calendarState()).toMatchObject({
      syncLockedUntil: OTHER_LEASE,
      lastError: null,
      lastErrorAt: null,
    })
  })
})

describe('the slice 3a review fixes (M1, Restore)', () => {
  const DENTIST = FIRST.filter((item) => item.id === 'dentist0001')
  const TEAM_MASTER = FIRST.find((item) => item.id === 'teamsync0001')!

  it('M1: an item moved from one calendar to another in Google comes in through the new one', async () => {
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    // Google moves it: it is cancelled in the first calendar and listed in the second.
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ id: 'dentist0001', etag: '"moved"', status: 'cancelled' }], TOKEN_2),
    )
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await linkOf('dentist0001', CAL)).toMatchObject({ state: 'suppressed', eventId: null })

    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)).toMatchObject({ kind: 'synced' })

    const moved = await linkOf('dentist0001', OTHER_CAL)
    expect(moved).toMatchObject({ kind: 'event', state: 'active' })
    expect(await eventById(moved!.eventId)).toMatchObject({ title: 'Dentist' })
    expect((await eventsOf()).filter((event) => event.title === 'Dentist')).toHaveLength(1)
  })

  it('an item deleted in Cybond never comes back from its second calendar on a full list (review 5)', async () => {
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()
    // The person deletes it in Cybond; the first calendar's next run suppresses its link.
    await db.delete(events).where(eq(events.id, (await linkOf('dentist0001', CAL))!.eventId!))
    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_2))
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await linkOf('dentist0001', CAL)).toMatchObject({ state: 'suppressed' })

    // The second calendar's next full list holds it, but the unreleased suppressed
    // link (a Cybond delete) still owns it: the delete sticks.
    await db
      .update(googleImportCalendars)
      .set({ syncToken: null })
      .where(eq(googleImportCalendars.calendarId, OTHER_CAL))
    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_2))
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()
    expect(await eventsOf()).toEqual([])
  })

  it('a deselected calendar’s detached link still owns its item: a second calendar never duplicates it', async () => {
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    // "keep" deselects every calendar and detaches the first one's link; the
    // second is picked again.
    await disconnectImport(OWNER, 'keep', NOW)
    expect(await linkOf('dentist0001', CAL)).toMatchObject({ state: 'detached' })
    await db
      .update(googleImportCalendars)
      .set({ selected: true })
      .where(
        and(
          eq(googleImportCalendars.userId, OWNER),
          eq(googleImportCalendars.calendarId, OTHER_CAL),
        ),
      )

    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()
    expect((await eventsOf()).filter((event) => event.title === 'Dentist')).toHaveLength(1)
  })

  it('a Restore that lands mid-run frees the lease, so that run rolls back and its token is never stored', async () => {
    await firstSync()
    read.listGoogleEvents.mockImplementationOnce(async () => {
      // The run holds the lease while Google answers; Restore lands now.
      expect((await calendarState()).syncLockedUntil).not.toBeNull()
      await restoreImport(OWNER, CAL, LATER)
      return listed([], TOKEN_2)
    })

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toEqual({ kind: 'lost-lease' })
    expect(await calendarState()).toMatchObject({ syncToken: null, syncLockedUntil: null })

    // So the next run is the full list Restore asked for.
    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, TOKEN_2))
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(read.listGoogleEvents.mock.calls.at(-1)![1]).toMatchObject({ syncToken: null })
  })

  it('Restore after a first-sync match never imports a second copy of the person’s event (#406)', async () => {
    await db.insert(events).values({
      userId: OWNER,
      title: 'Dentist',
      startAt: DENTIST_START,
      endAt: new Date('2027-01-07T21:00:00Z'),
    })
    await firstSync()
    expect(await linkOf('dentist0001')).toMatchObject({ suppression: 'match' })
    await restoreImport(OWNER, CAL, LATER)

    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    // The person's own Dentist still stands for it: one, and the match is kept.
    expect((await eventsOf()).filter((event) => event.title === 'Dentist')).toHaveLength(1)
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'suppressed',
      suppression: 'match',
      eventId: null,
    })
  })

  it('Restore after the person deletes an imported event brings it back (#406)', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    await db.delete(events).where(eq(events.id, (await linkOf('dentist0001'))!.eventId!))
    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_2))
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
    })
    expect(await eventsOf()).toEqual([])
    await restoreImport(OWNER, CAL, LATER)

    read.listGoogleEvents.mockResolvedValueOnce(listed(DENTIST, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const back = await linkOf('dentist0001')
    expect(back).toMatchObject({ kind: 'event', state: 'active', suppression: null })
    expect(await eventById(back!.eventId)).toMatchObject({ title: 'Dentist' })
    expect(await eventsOf()).toHaveLength(1)
  })

  it('a restored fallback instance comes back on the first run after Restore', async () => {
    await firstSync()
    const instance = await linkOf(TEAM_INSTANCE_ID)
    await db.delete(events).where(eq(events.id, instance!.eventId!))
    await restoreImport(OWNER, CAL, LATER)

    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const back = await linkOf(TEAM_INSTANCE_ID)
    expect(back).toMatchObject({ kind: 'instance', state: 'active' })
    expect(await eventById(back!.eventId)).toMatchObject({ title: 'Team sync' })
    // The master's etag is Google's again, not Restore's reset.
    expect(await linkOf('teamsync0001')).toMatchObject({ etag: TEAM_MASTER.etag, state: 'active' })
  })
})

describe('first sync: a series or instance the person already keeps (#415)', () => {
  /** The fixture's Gym master (weekly MO, WE, FR at 07:00 New York) as the person keeps it. */
  async function mySeries(fields: Partial<typeof eventSeries.$inferInsert> = {}) {
    const [row] = await db
      .insert(eventSeries)
      .values({
        userId: OWNER,
        title: 'gym ',
        freq: 'weekly',
        weekdays: [1, 3, 5],
        startMinutes: 420,
        durationMin: 60,
        timeZone: 'America/New_York',
        startsAt: new Date('2026-11-02T12:00:00Z'),
        ...fields,
      })
      .returning()
    return row!
  }

  async function myEvent(title: string, startAt: Date) {
    const [row] = await db
      .insert(events)
      .values({ userId: OWNER, title, startAt, endAt: new Date(startAt.getTime() + HOUR_MS) })
      .returning()
    return row!
  }

  const seriesRows = () => db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
  const TEAM_START = new Date('2027-01-12T15:00:00Z')

  it('a matching series is suppressed: no second series, nothing generated, nothing of it imported', async () => {
    const mine = await mySeries()

    expect(await firstSync()).toMatchObject({ kind: 'synced' })

    expect(await linkOf('gym0001')).toMatchObject({
      kind: 'series',
      state: 'suppressed',
      suppression: 'match',
      seriesId: null,
    })
    expect(await seriesRows()).toEqual([mine])
    // Its cancelled slot and its moved instance are not imported either.
    expect(await linkOf('gym0001_20270111T120000Z')).toBeUndefined()
    expect(await linkOf(OVERRIDE_ID)).toBeUndefined()
    expect((await eventsOf()).filter((e) => e.title === 'Gym')).toEqual([])
  })

  // cybond-specs#58: here the 07:00 Gym is the second time of a 05:30 series.
  it('a master that is an extra time of the person’s series is suppressed too', async () => {
    const mine = await mySeries({
      title: 'Swim',
      startMinutes: 330,
      startsAt: new Date('2026-11-02T10:30:00Z'),
      slots: [{ slot: 1, startMinutes: 420, durationMin: 60, title: 'Gym' }],
    })

    expect(await firstSync()).toMatchObject({ kind: 'synced' })

    expect(await linkOf('gym0001')).toMatchObject({ state: 'suppressed', suppression: 'match' })
    expect(await seriesRows()).toEqual([mine])
    expect((await eventsOf()).filter((e) => e.title === 'Gym')).toEqual([])
  })

  it('Restore after a series match imports no second copy', async () => {
    await mySeries()
    await firstSync()
    const before = await counts()
    await restoreImport(OWNER, CAL, LATER)

    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(await counts()).toEqual(before)
    expect(await linkOf('gym0001')).toMatchObject({ state: 'suppressed', suppression: 'match' })
    expect((await eventsOf()).filter((e) => e.title === 'Gym')).toEqual([])
  })

  it.each([
    ['title', { title: 'Swim' }],
    ['first start', { startsAt: new Date('2026-11-04T12:00:00Z') }],
    ['rule', { weekdays: [1, 3] }],
  ] as const)('a series with another %s is imported beside it', async (_name, fields) => {
    await mySeries(fields as Partial<typeof eventSeries.$inferInsert>)

    await firstSync()

    const master = await linkOf('gym0001')
    expect(master).toMatchObject({ kind: 'series', state: 'active', suppression: null })
    expect(await seriesRows()).toHaveLength(2)
    expect(await eventSeriesById(master!.seriesId!)).toMatchObject({ title: 'Gym' })
  })

  it('a series linked by an import is never matched', async () => {
    const theirs = await mySeries()
    await addCalendar(OTHER_CAL)
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: OTHER_CAL,
      googleEventId: 'other-gym',
      kind: 'series',
      seriesId: theirs.id,
      etag: '"x"',
    })

    await firstSync()

    expect(await linkOf('gym0001')).toMatchObject({ kind: 'series', state: 'active' })
    expect(await seriesRows()).toHaveLength(2)
  })

  it('a fallback instance matching the person’s event is suppressed, and Restore keeps it so', async () => {
    const mine = await myEvent('Team sync', TEAM_START)

    await firstSync()

    expect(await linkOf(TEAM_INSTANCE_ID)).toMatchObject({
      kind: 'instance',
      state: 'suppressed',
      suppression: 'match',
      eventId: null,
    })
    expect((await eventsOf()).filter((e) => e.title === 'Team sync')).toEqual([mine])

    await restoreImport(OWNER, CAL, LATER)
    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect((await eventsOf()).filter((e) => e.title === 'Team sync')).toEqual([mine])
    expect(await linkOf(TEAM_INSTANCE_ID)).toMatchObject({ suppression: 'match' })
  })

  it.each([
    ['title', 'Standup', TEAM_START],
    ['start', 'Team sync', new Date(TEAM_START.getTime() + HOUR_MS)],
  ] as const)('a fallback instance with another %s is imported', async (_name, title, startAt) => {
    await myEvent(title, startAt)

    await firstSync()

    const instance = await linkOf(TEAM_INSTANCE_ID)
    expect(instance).toMatchObject({ kind: 'instance', state: 'active' })
    expect(await eventById(instance!.eventId)).toMatchObject({ title: 'Team sync' })
  })
})

describe('remove, then reselect', () => {
  const REMOVE_AT = new Date('2027-01-09T00:00:00Z')
  const RESELECT_AT = new Date('2027-01-09T01:00:00Z')
  const TEAM_LATER_ID = 'teamsync0001_20270126T150000Z'
  const TEAM_BOTH: GoogleEvent[] = [
    ...TEAM_INSTANCES,
    {
      ...TEAM_INSTANCES[0]!,
      id: TEAM_LATER_ID,
      originalStartTime: { dateTime: '2027-01-26T10:00:00-05:00' },
      start: { dateTime: '2027-01-26T10:00:00-05:00' },
      end: { dateTime: '2027-01-26T10:30:00-05:00' },
    },
  ]

  /** Every row of the person's starting at `iso`. */
  async function rowsAt(iso: string) {
    return (await eventsOf()).filter((event) => event.startAt?.toISOString() === iso)
  }

  /** "remove" at REMOVE_AT, the calendar picked again, and its full list at RESELECT_AT. */
  async function removeAndReselect() {
    await disconnectImport(OWNER, 'remove', REMOVE_AT)
    expect(await calendarState()).toMatchObject({ selected: false, syncToken: null })
    await db
      .update(googleImportCalendars)
      .set({ selected: true })
      .where(
        and(eq(googleImportCalendars.userId, OWNER), eq(googleImportCalendars.calendarId, CAL)),
      )
    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, RESELECT_AT)).toMatchObject({ kind: 'synced' })
  }

  it('brings back a weekly series and a fallback master, and duplicates no kept row', async () => {
    read.listGoogleInstances.mockImplementation(
      async (_userId: string, args: { eventId: string }) =>
        args.eventId === 'teamsync0001' ? TEAM_BOTH : [],
    )
    await firstSync()
    const oldSeriesId = (await linkOf('gym0001'))!.seriesId!
    // Kept rows: a fixed override and a fixed fallback instance (both upcoming),
    // a completed and a pending occurrence of the series now past, a past one-off.
    const override = await linkOf(OVERRIDE_ID)
    await db.update(events).set({ fixed: true }).where(eq(events.id, override!.eventId!))
    const keptInstance = await linkOf(TEAM_INSTANCE_ID)
    await db.update(events).set({ fixed: true }).where(eq(events.id, keptInstance!.eventId!))
    const [completed] = await rowsAt('2027-01-08T12:00:00.000Z')
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, completed!.id))
    // The person deletes an imported event in Cybond: "remove" keeps it suppressed.
    await db.delete(events).where(eq(events.id, (await linkOf('cybondinsert0001'))!.eventId!))

    await removeAndReselect()

    // The series is imported afresh; the old one ended at the remove.
    const master = await linkOf('gym0001')
    expect(master).toMatchObject({ kind: 'series', state: 'active' })
    expect(master!.seriesId).not.toBe(oldSeriesId)
    const [oldSeries] = await db.select().from(eventSeries).where(eq(eventSeries.id, oldSeriesId))
    expect(oldSeries!.until).toEqual(REMOVE_AT)
    const upcoming = await rowsAt('2027-01-15T12:00:00.000Z')
    expect(upcoming).toHaveLength(1)
    expect(upcoming[0]!.seriesId).toBe(master!.seriesId)
    expect(await linkOf('gym0001_20270111T120000Z')).toMatchObject({
      kind: 'cancelled',
      state: 'active',
      seriesId: master!.seriesId,
    })
    expect(await rowsAt('2027-01-11T12:00:00.000Z')).toEqual([])
    // The kept fixed override stands for its slot: no new row there or beside it.
    expect(await linkOf(OVERRIDE_ID)).toMatchObject({
      state: 'detached',
      eventId: override!.eventId,
    })
    expect(await rowsAt('2027-01-13T12:00:00.000Z')).toEqual([])
    expect(await rowsAt('2027-01-13T23:00:00.000Z')).toHaveLength(1)
    // Past and completed rows stay single.
    expect(await rowsAt('2027-01-08T12:00:00.000Z')).toMatchObject([{ status: 'completed' }])
    expect(await rowsAt('2027-01-06T12:00:00.000Z')).toHaveLength(1)
    expect((await eventsOf()).filter((event) => event.title === 'Dentist')).toHaveLength(1)

    // The fallback master is expanded afresh: the removed instance returns, the
    // kept fixed one is not imported twice.
    expect(await linkOf('teamsync0001')).toMatchObject({ kind: 'fallback', state: 'active' })
    expect(await linkOf(TEAM_INSTANCE_ID)).toMatchObject({
      state: 'detached',
      eventId: keptInstance!.eventId,
    })
    const later = await linkOf(TEAM_LATER_ID)
    expect(later).toMatchObject({ kind: 'instance', state: 'active' })
    expect((await eventsOf()).filter((event) => event.title === 'Team sync')).toHaveLength(2)

    // A suppression stays one.
    expect(await linkOf('cybondinsert0001')).toMatchObject({ state: 'suppressed', eventId: null })
    expect((await eventsOf()).filter((event) => event.title === 'Write report')).toEqual([])
  })

  it('keeps a series detached while an upcoming row of it is kept with no link of its own', async () => {
    await firstSync()
    const oldSeriesId = (await linkOf('gym0001'))!.seriesId!
    const [fixedRow] = await rowsAt('2027-01-15T12:00:00.000Z')
    await db.update(events).set({ fixed: true }).where(eq(events.id, fixedRow!.id))

    await removeAndReselect()

    // A new series would generate a second row beside the kept one, so the
    // series stays as "keep" leaves it: ended, its links detached.
    expect(await rowsAt('2027-01-15T12:00:00.000Z')).toMatchObject([{ id: fixedRow!.id }])
    expect(await linkOf('gym0001')).toMatchObject({ state: 'detached', seriesId: oldSeriesId })
    expect(await linkOf('gym0001_20270111T120000Z')).toMatchObject({ state: 'detached' })
    expect(await rowsAt('2027-01-22T12:00:00.000Z')).toEqual([])
  })
})

describe('syncIfStale (the on-read sync)', () => {
  const LIST_DELAY_MS = 50

  it('two concurrent reads import the calendar once, and a third finds it fresh', async () => {
    // A slow list, so the second read arrives while the first run holds the lease.
    read.listGoogleEvents.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, LIST_DELAY_MS))
      return listed(FIRST, TOKEN_1)
    })
    const outcomes = await Promise.all([
      syncIfStale(OWNER, readAt(NOW), () => NOW),
      syncIfStale(OWNER, readAt(NOW), () => NOW),
    ])
    expect(read.listGoogleEvents).toHaveBeenCalledTimes(1)
    const synced = outcomes.map((o) => (o.kind === 'ran' ? o.tally.synced : 0))
    expect(synced.reduce((a, b) => a + b)).toBe(1)
    for (const outcome of outcomes) expect(['ran', 'busy']).toContain(outcome.kind)
    const links = await db
      .select({ googleEventId: googleEventLinks.googleEventId })
      .from(googleEventLinks)
      .where(eq(googleEventLinks.userId, OWNER))
    expect(new Set(links.map((l) => l.googleEventId)).size).toBe(links.length)
    expect(await calendarState()).toMatchObject({ lastSyncedAt: NOW, syncLockedUntil: null })

    expect(await syncIfStale(OWNER, readAt(LATER), () => LATER)).toEqual({ kind: 'fresh' })
    expect(read.listGoogleEvents).toHaveBeenCalledTimes(1)
  })
})

describe('deselect and reselect (slice 3b)', () => {
  const NEW_ITEM: GoogleEvent = {
    id: 'newafterreselect0001',
    etag: '"n1"',
    status: 'confirmed',
    summary: 'New after reselect',
    start: { dateTime: '2027-01-09T10:00:00Z' },
    end: { dateTime: '2027-01-09T11:00:00Z' },
  }

  it('keeps every row; a reselect brings back nothing deleted, matched or kept, only what is new', async () => {
    await db.insert(events).values({
      userId: OWNER,
      title: 'Dentist',
      startAt: DENTIST_START,
      endAt: new Date('2027-01-07T21:00:00Z'),
    })
    await firstSync()
    const deleted = await eventById((await linkOf('cybondinsert0001'))!.eventId)
    await db.delete(events).where(eq(events.id, deleted!.id))
    const before = await counts()
    const keptConference = (await linkOf('conference0001'))!

    await setImportCalendarSelected(OWNER, CAL, false, LATER)

    expect(await calendarState()).toMatchObject({ selected: false, syncToken: null })
    expect(await counts()).toEqual(before)
    expect(await linkOf('conference0001')).toMatchObject({
      state: 'detached',
      eventId: keptConference.eventId,
    })
    expect(await linkOf('dentist0001')).toMatchObject({ state: 'suppressed', eventId: null })

    await setImportCalendarSelected(OWNER, CAL, true, LATER)
    expect(await calendarState()).toMatchObject({ selected: true })
    read.listGoogleEvents.mockResolvedValueOnce(listed([...FIRST, NEW_ITEM], TOKEN_2))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    // A full list (the deselect cleared the token): only the new item is imported.
    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: CAL,
      syncToken: null,
      now: LATER,
    })
    const all = await eventsOf()
    expect(all.filter((e) => e.title === deleted!.title)).toEqual([])
    expect(all.filter((e) => e.title === 'Dentist')).toHaveLength(1)
    expect(all.filter((e) => e.title === 'Conference')).toHaveLength(1)
    expect(all.filter((e) => e.title === 'New after reselect')).toHaveLength(1)
    expect(await counts()).toMatchObject({ events: before.events + 1, series: before.series })
    expect(await linkOf('cybondinsert0001')).toMatchObject({ eventId: null })
    expect((await linkOf('cybondinsert0001'))!.state).not.toBe('active')
    expect(await linkOf('conference0001')).toMatchObject({
      state: 'detached',
      eventId: keptConference.eventId,
    })
    expect(await linkOf(NEW_ITEM.id!)).toMatchObject({ kind: 'event', state: 'active' })
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_2, lastError: null })
  })

  it('a deselect mid-run rolls the run back; the next selected run imports normally', async () => {
    await setImportCalendarSelected(OWNER, CAL, false, NOW)
    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'skipped' })
    expect(read.listGoogleEvents).not.toHaveBeenCalled()
    await setImportCalendarSelected(OWNER, CAL, true, NOW)
    expect(await firstSync()).toMatchObject({ kind: 'synced' })
    expect((await counts()).events).toBeGreaterThan(0)
  })

  // PR #376 review m1: the deselect frees the lease, as Restore does, so a run
  // in flight across a deselect and a re-select still ends as lost-lease.
  // A deselect marks the live link released (#377), and the re-select re-owns it
  // with the mark; a "keep" disconnect is not releasable and keeps its etag.
  for (const [how, deselect, etagAfter] of [
    ['a deselect', () => setImportCalendarSelected(OWNER, CAL, false, LATER), DESELECTED_ETAG],
    ['a disconnect', () => disconnectImport(OWNER, 'keep', LATER), null],
  ] as const) {
    it(`${how} and a re-select mid-run: the run ends as lost-lease, the next one lists in full`, async () => {
      await firstSync()
      const dentist = FIRST.find((item) => item.id === 'dentist0001')!
      read.listGoogleEvents.mockImplementationOnce(async () => {
        expect((await calendarState()).syncLockedUntil).not.toBeNull()
        await deselect()
        await setImportCalendarSelected(OWNER, CAL, true, LATER)
        return listed([{ ...dentist, etag: '"stale"', summary: 'Stale edit' }], TOKEN_2)
      })

      expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toEqual({ kind: 'lost-lease' })
      expect(await calendarState()).toMatchObject({
        selected: true,
        syncToken: null,
        syncLockedUntil: null,
      })
      // The stale edit never landed.
      expect(await linkOf('dentist0001')).toMatchObject({
        etag: etagAfter ?? dentist.etag,
        releasedAt: null,
      })

      // The re-select's first sync is the full list the deselect asked for.
      read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
      expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })
      expect(read.listGoogleEvents.mock.calls.at(-1)![1]).toMatchObject({ syncToken: null })
    })
  }
})

describe('#377 import once: one Cybond event per meeting, keyed by iCalUID', () => {
  const DENTIST = FIRST.find((item) => item.id === 'dentist0001')!
  const GYM = FIRST.find((item) => item.id === 'gym0001')!
  const OVERRIDE = FIRST.find((item) => item.id === OVERRIDE_ID)!
  /** The same meeting as shared into another calendar: its own Google id, the same iCalUID. */
  const shared = (item: GoogleEvent, id: string, fields: Partial<GoogleEvent> = {}) => ({
    ...item,
    id,
    ...fields,
  })

  it('imports a meeting listed under two Google ids once: the first calendar to import it owns it', async () => {
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed([shared(DENTIST, 'dentist-b')], TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    // The second calendar to list it (here the fixture's own) adds no row and no link.
    expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({
      state: 'active',
      icalUid: DENTIST.iCalUID,
    })
    expect(await linkOf('dentist0001', CAL)).toBeUndefined()
    expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(1)

    // Its next run (from its token) still skips it.
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_2))
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: CAL,
      syncToken: TOKEN_1,
      now: LATER,
    })
    expect(await linkOf('dentist0001', CAL)).toBeUndefined()
  })

  it('skips a shared series master, and with it every instance of it', async () => {
    await firstSync()
    const before = await counts()
    await addCalendar(OTHER_CAL)
    const copy = FIRST.map((item) =>
      shared(item, `${item.id}-b`, item.recurringEventId ? { recurringEventId: 'gym0001-b' } : {}),
    )
    read.listGoogleEvents.mockResolvedValueOnce(listed(copy, TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)).toMatchObject({ kind: 'synced' })

    expect(await counts()).toEqual(before)
  })

  /** How many of the series' rows start at `iso`. */
  async function rowsAt(seriesId: string | null | undefined, iso: string): Promise<number> {
    const at = new Date(iso).getTime()
    return (await eventsOf()).filter((e) => e.seriesId === seriesId && e.startAt?.getTime() === at)
      .length
  }
  const ORIGINAL_SLOT = '2027-01-13T12:00:00Z'
  const MOVED_SLOT = '2027-01-13T23:00:00Z'

  it('keeps instances of one meeting distinct, and a calendar that links its own copy of the series takes every override of it', async () => {
    await addCalendar(OTHER_CAL)
    // The other calendar holds the master from before #377 (no iCalUID stored yet).
    read.listGoogleEvents.mockResolvedValueOnce(listed([shared(GYM, 'gym-b')], TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
    await db
      .update(googleEventLinks)
      .set({ icalUid: null })
      .where(eq(googleEventLinks.calendarId, OTHER_CAL))
    // This calendar imports the series and its override at 2027-01-13.
    await firstSync()
    expect(await linkOf(OVERRIDE_ID)).toMatchObject({ kind: 'override', icalUid: GYM.iCalUID })

    // The other calendar lists the same override and one at another instant.
    const held = shared(OVERRIDE, 'gym-b_20270113', { recurringEventId: 'gym-b' })
    const free = shared(OVERRIDE, 'gym-b_20270120', {
      recurringEventId: 'gym-b',
      etag: '"free"',
      originalStartTime: { dateTime: '2027-01-20T07:00:00-05:00' },
      start: { dateTime: '2027-01-20T18:00:00-05:00' },
      end: { dateTime: '2027-01-20T19:00:00-05:00' },
    })
    read.listGoogleEvents.mockResolvedValueOnce(listed([shared(GYM, 'gym-b'), held, free], TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)).toMatchObject({ kind: 'synced' })

    // Its own series' occurrence moves too: an override follows its master, never the
    // other calendar's copy of the same instance (review Major 1).
    expect(await linkOf('gym-b_20270113', OTHER_CAL)).toMatchObject({
      kind: 'override',
      state: 'active',
    })
    const otherSeries = (await linkOf('gym-b', OTHER_CAL))!.seriesId
    expect(await rowsAt(otherSeries, ORIGINAL_SLOT)).toBe(0)
    expect(await rowsAt(otherSeries, MOVED_SLOT)).toBe(1)
    expect(await linkOf('gym-b_20270120', OTHER_CAL)).toMatchObject({
      kind: 'override',
      state: 'active',
      icalUid: GYM.iCalUID,
    })
    // The old master link keeps syncing, and now holds its iCalUID.
    expect(await linkOf('gym-b', OTHER_CAL)).toMatchObject({
      state: 'active',
      icalUid: GYM.iCalUID,
    })
  })

  it('moves the occurrence in both copies of a series held under two Google ids (review Major 1)', async () => {
    await addCalendar(OTHER_CAL)
    // Both calendars hold the series from before #377: two copies, one meeting.
    const masterB = shared(GYM, 'gym-b')
    read.listGoogleEvents.mockResolvedValueOnce(listed([masterB], TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
    await db.update(googleEventLinks).set({ icalUid: null })
    read.listGoogleEvents.mockResolvedValueOnce(listed([GYM], TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    const calSeries = (await linkOf('gym0001'))!.seriesId
    const otherSeries = (await linkOf('gym-b', OTHER_CAL))!.seriesId
    expect(await rowsAt(calSeries, ORIGINAL_SLOT)).toBe(1)
    expect(await rowsAt(otherSeries, ORIGINAL_SLOT)).toBe(1)

    // One occurrence moves in Google: each calendar lists its own override of it.
    read.listGoogleEvents.mockResolvedValueOnce(listed([OVERRIDE], TOKEN_2))
    await syncGoogleCalendar(OWNER, CAL, LATER)
    const movedB = shared(OVERRIDE, 'gym-b_20270113', { recurringEventId: 'gym-b' })
    // The other calendar's null-uid master makes its run a backfill full list.
    read.listGoogleEvents.mockResolvedValueOnce(listed([masterB, movedB], TOKEN_2))
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)

    for (const series of [calSeries, otherSeries]) {
      expect(await rowsAt(series, ORIGINAL_SLOT)).toBe(0)
      expect(await rowsAt(series, MOVED_SLOT)).toBe(1)
    }
  })

  it('neither a backfill full list nor a 410 resync brings back an item deleted in Cybond (review Major 2, review 5)', async () => {
    await addCalendar(OTHER_CAL)
    const conference = FIRST.find((item) => item.id === 'conference0001')!
    // The dentist sits in both calendars under one Google id: the first imports it,
    // the second skips its copy. Each calendar holds one other link of its own.
    const listing: Record<string, GoogleEvent[]> = {
      [CAL]: [DENTIST, GYM],
      [OTHER_CAL]: [DENTIST, conference],
    }
    for (const calendarId of [CAL, OTHER_CAL]) {
      read.listGoogleEvents.mockResolvedValueOnce(listed(listing[calendarId]!, TOKEN_1))
      await syncGoogleCalendar(OWNER, calendarId, NOW)
    }
    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()
    // As stood before #377; then the person deletes the dentist in Cybond.
    await db.update(googleEventLinks).set({ icalUid: null })
    await db.delete(events).where(eq(events.id, (await linkOf('dentist0001'))!.eventId!))

    // Google changed nothing: each calendar's next run is its backfill full list.
    read.listGoogleEvents.mockImplementation(
      async (_userId: string, args: { calendarId: string; syncToken: string | null }) =>
        listed(args.syncToken === null ? listing[args.calendarId]! : [], TOKEN_2),
    )
    await syncGoogleCalendar(OWNER, CAL, LATER)
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(read.listGoogleEvents.mock.calls.slice(-2).map(([, args]) => args.syncToken)).toEqual([
      null,
      null,
    ])
    expect(await linkOf('dentist0001')).toMatchObject({ state: 'suppressed' })
    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()
    expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(0)
    expect(await linkOf('conference0001', OTHER_CAL)).toMatchObject({
      icalUid: conference.iCalUID,
    })
    // The backfill kept the prior token; Google changed nothing, so its delta is
    // empty and the next ordinary run brings nothing back either.
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: OTHER_CAL,
      syncToken: TOKEN_1,
      now: LATER,
    })
    expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(0)

    // A 410 resync of the second calendar keeps it gone too: the unreleased
    // suppressed link owns it in every run.
    read.listGoogleEvents
      .mockReset()
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed(listing[OTHER_CAL]!, TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()
    expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(0)
  })

  it('an item moved in Google that lands in a backfill full list comes in once its first calendar releases it', async () => {
    await addCalendar(OTHER_CAL)
    const conference = FIRST.find((item) => item.id === 'conference0001')!
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST, GYM], TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    read.listGoogleEvents.mockResolvedValueOnce(listed([conference], TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
    // The second calendar's links as they stood before #377: its next run is a backfill list.
    await db
      .update(googleEventLinks)
      .set({ icalUid: null })
      .where(eq(googleEventLinks.calendarId, OTHER_CAL))
    // Google moves the dentist to the second calendar: a cancel in the first one's
    // delta. The second's backfill list holds it once; its delta after that never does.
    const moved = { id: 'dentist0001', etag: '"moved"', status: 'cancelled' } as GoogleEvent
    read.listGoogleEvents.mockImplementation(
      async (_userId: string, args: { calendarId: string; syncToken: string | null }) =>
        args.calendarId === CAL
          ? listed([moved], TOKEN_2)
          : listed(args.syncToken === null ? [DENTIST, conference] : [], TOKEN_2),
    )
    read.listGoogleEventsByUid.mockImplementation(
      async (_userId: string, args: { calendarId: string; iCalUID: string }) =>
        args.calendarId === OTHER_CAL && args.iCalUID === DENTIST.iCalUID ? [DENTIST] : [],
    )
    // The second calendar's backfill list runs first: the first's link still owns it.
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()
    expect(await calendarState(OTHER_CAL)).toMatchObject({ syncToken: TOKEN_1 })

    // The first calendar's delta cancels it: suppressed and released. The second
    // calendar's token is never touched.
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await linkOf('dentist0001')).toMatchObject({ state: 'suppressed', releasedAt: LATER })
    expect(await calendarState(OTHER_CAL)).toMatchObject({ syncToken: TOKEN_1 })

    // Released at the instant of its last run, so the next one still adopts it.
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: OTHER_CAL,
      syncToken: TOKEN_1,
      now: LATER,
    })
    expect(read.listGoogleEventsByUid).toHaveBeenCalledWith(OWNER, {
      calendarId: OTHER_CAL,
      iCalUID: DENTIST.iCalUID,
    })
    expect(await linkOf('dentist0001', OTHER_CAL)).toMatchObject({
      state: 'active',
      icalUid: DENTIST.iCalUID,
    })
    expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(1)
    read.listGoogleEvents.mockReset()
    read.listGoogleEventsByUid.mockReset()
  })

  it('lists a calendar holding an item Google sends no iCalUID in full once, so a later move into it is adopted from its token (#736)', async () => {
    await addCalendar(OTHER_CAL)
    const conference = { ...FIRST.find((item) => item.id === 'conference0001')!, iCalUID: null }
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    read.listGoogleEvents.mockResolvedValueOnce(listed([conference], TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
    expect(await linkOf('conference0001', OTHER_CAL)).toMatchObject({
      state: 'active',
      icalUid: null,
    })

    // Its next run is the backfill list: Google still sends the conference no iCalUID.
    read.listGoogleEvents.mockResolvedValueOnce(listed([conference], TOKEN_2))
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: OTHER_CAL,
      syncToken: null,
      now: LATER,
    })
    expect(await linkOf('conference0001', OTHER_CAL)).toMatchObject({ icalUid: null })
    expect(await calendarState(OTHER_CAL)).toMatchObject({ syncToken: TOKEN_1 })

    // Google moves the dentist to the second calendar: a cancel in the first one's delta.
    const moved = { id: 'dentist0001', etag: '"moved"', status: 'cancelled' } as GoogleEvent
    read.listGoogleEvents.mockResolvedValueOnce(listed([moved], TOKEN_2))
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await linkOf('dentist0001')).toMatchObject({ state: 'suppressed', releasedAt: LATER })

    // The backfill ran once: the second calendar reads from its token and adopts the move.
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
    read.listGoogleEventsByUid.mockResolvedValueOnce([DENTIST])
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: OTHER_CAL,
      syncToken: TOKEN_1,
      now: LATER,
    })
    expect(lookedUp()).toEqual([DENTIST.iCalUID])
    expect(await linkOf('dentist0001', OTHER_CAL)).toMatchObject({
      state: 'active',
      icalUid: DENTIST.iCalUID,
    })
    expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(1)
    expect(await calendarState(OTHER_CAL)).toMatchObject({ syncToken: TOKEN_2 })
  })

  it('adopts a meeting whose link was released before its iCalUID was backfilled, by its Google id (#740)', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    // The first calendar's link as it stood before #377.
    await db.update(googleEventLinks).set({ icalUid: null })
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()

    // Google moved the dentist out: the first calendar's backfill list no longer holds
    // it, so it retires the link before any list filled its iCalUID.
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'suppressed',
      releasedAt: LATER,
      icalUid: null,
    })

    // The second calendar looks the release up by its Google id, then lists its meeting whole.
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
    read.getGoogleEvent.mockResolvedValueOnce(DENTIST)
    read.listGoogleEventsByUid.mockResolvedValueOnce([DENTIST])
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(read.getGoogleEvent.mock.calls).toEqual([
      [OWNER, { calendarId: OTHER_CAL, eventId: 'dentist0001' }],
    ])
    expect(lookedUp()).toEqual([DENTIST.iCalUID])
    expect(await linkOf('dentist0001', OTHER_CAL)).toMatchObject({
      state: 'active',
      icalUid: DENTIST.iCalUID,
    })
    expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(1)

    // Taken: no later run looks it up again.
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
    await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
    expect(read.getGoogleEvent).toHaveBeenCalledTimes(1)
  })

  it('backfills the iCalUID of links written before #377 with one full list, then reads from the token', async () => {
    await firstSync()
    // Every link as it stood before #377, and one left detached by a "keep".
    await db.update(googleEventLinks).set({ icalUid: null })
    await db
      .update(googleEventLinks)
      .set({ state: 'detached' })
      .where(eq(googleEventLinks.googleEventId, OVERRIDE_ID))
    const before = await counts()
    const dentistEvent = (await linkOf('dentist0001'))!.eventId

    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, TOKEN_2))
    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: CAL,
      syncToken: null,
      now: LATER,
    })
    expect(await counts()).toEqual(before)
    expect(await linkOf('dentist0001')).toMatchObject({
      eventId: dentistEvent,
      icalUid: DENTIST.iCalUID,
    })
    expect(await linkOf('gym0001')).toMatchObject({ icalUid: GYM.iCalUID })
    expect(await linkOf(OVERRIDE_ID)).toMatchObject({
      state: 'detached',
      icalUid: GYM.iCalUID,
    })
    // Google sends a cancelled slot no iCalUID: it stays null and asks for nothing.
    expect(await linkOf('gym0001_20270111T120000Z')).toMatchObject({ icalUid: null })

    // The forced list kept its prior token: the next run reads from it.
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_1 })
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
      calendarId: CAL,
      syncToken: TOKEN_1,
      now: LATER,
    })
    expect(await calendarState()).toMatchObject({ syncToken: TOKEN_2 })
  })

  it('keeps an old link with no iCalUID working: its edit lands on its row and its Google id still owns it', async () => {
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
    await syncGoogleCalendar(OWNER, CAL, NOW)
    await db.update(googleEventLinks).set({ icalUid: null })
    const eventId = (await linkOf('dentist0001'))!.eventId

    // Another calendar listing the same Google id still skips it: ownership by id holds.
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
    await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
    expect(await linkOf('dentist0001', OTHER_CAL)).toBeUndefined()

    const edited = { ...DENTIST, etag: '"edited"', summary: 'Dentist (moved)' }
    read.listGoogleEvents.mockResolvedValueOnce(listed([edited], TOKEN_2))
    await syncGoogleCalendar(OWNER, CAL, LATER)
    expect(await linkOf('dentist0001')).toMatchObject({ eventId, icalUid: DENTIST.iCalUID })
    expect(await eventById(eventId)).toMatchObject({ title: 'Dentist (moved)' })
    expect((await eventsOf()).filter((e) => e.title.startsWith('Dentist'))).toHaveLength(1)
  })

  describe('a series Google deleted in one calendar no longer owns its meeting (review 2 Major)', () => {
    const LATEST = new Date('2027-01-05T14:00:00Z')
    const cancelledGym = { id: 'gym0001', etag: '"gone"', status: 'cancelled' } as GoogleEvent
    /** The upcoming Gym rows: one per slot, all of `seriesId`. */
    const expectUpcomingGymOf = async (seriesId: string): Promise<void> => {
      const upcoming = (await eventsOf()).filter(
        (e) => e.title === 'Gym' && e.startAt !== null && e.startAt > LATEST,
      )
      expect(upcoming.length).toBeGreaterThan(0)
      expect(upcoming.every((e) => e.seriesId === seriesId)).toBe(true)
      expect(new Set(upcoming.map((e) => e.startAt!.getTime())).size).toBe(upcoming.length)
    }

    for (const [label, otherId] of [
      ['the same meeting under another Google id (P1)', 'gym-b'],
      ['a series moved in Google under the same Google id (P2)', 'gym0001'],
    ] as const) {
      it(`${label} comes in through the other calendar; a relist in the first adds nothing`, async () => {
        await firstSync()
        read.listGoogleEvents.mockResolvedValueOnce(listed([cancelledGym], TOKEN_2))
        await syncGoogleCalendar(OWNER, CAL, LATER)
        // Ended and detached (its past rows stay), and released: it owns nothing now.
        const ended = await linkOf('gym0001')
        expect(ended).toMatchObject({ state: 'detached', releasedAt: LATER })
        expect((await eventSeriesById(ended!.seriesId!))?.until).toEqual(LATER)

        await addCalendar(OTHER_CAL)
        read.listGoogleEvents.mockResolvedValueOnce(listed([shared(GYM, otherId)], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, LATEST)
        const other = await linkOf(otherId, OTHER_CAL)
        expect(other).toMatchObject({ kind: 'series', state: 'active', icalUid: GYM.iCalUID })
        await expectUpcomingGymOf(other!.seriesId!)

        // Google lists it in the first calendar again: its detached link is never
        // written, so the first calendar adds nothing and the release stays.
        read.listGoogleEvents.mockResolvedValueOnce(listed([{ ...GYM, etag: '"back"' }], 'token-3'))
        await syncGoogleCalendar(OWNER, CAL, LATEST)
        expect(await linkOf('gym0001')).toMatchObject({
          state: 'detached',
          seriesId: ended!.seriesId,
          releasedAt: LATER,
        })
        await expectUpcomingGymOf(other!.seriesId!)
      })
    }

    describe('the new series leaves the slots the ended one’s kept rows fill (#735)', () => {
      const FIXED_SLOT = '2027-01-08T12:00:00Z'
      const CHECKED_IN_SLOT = '2027-01-15T12:00:00Z'
      const FREE_SLOT = '2027-01-22T12:00:00Z'
      /** Every row at `iso`, of any title and series. */
      const allAt = async (iso: string) =>
        (await eventsOf()).filter((e) => e.startAt?.getTime() === Date.parse(iso))
      /** The upcoming Gym rows stand one per slot, whichever series holds each. */
      const expectOnePerSlot = async (): Promise<void> => {
        const upcoming = (await eventsOf()).filter(
          (e) => e.title === 'Gym' && e.startAt !== null && e.startAt > LATEST,
        )
        expect(upcoming.length).toBeGreaterThan(0)
        expect(new Set(upcoming.map((e) => e.startAt!.getTime())).size).toBe(upcoming.length)
      }
      /** Google deletes the Gym series here at LATER; the other calendar then lists `copy` at LATEST. */
      const endThenImport = async (copy: readonly GoogleEvent[]): Promise<void> => {
        read.listGoogleEvents.mockResolvedValueOnce(listed([cancelledGym], TOKEN_2))
        await syncGoogleCalendar(OWNER, CAL, LATER)
        await addCalendar(OTHER_CAL)
        read.listGoogleEvents.mockResolvedValueOnce(listed(copy, TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, LATEST)
      }

      for (const [label, otherId] of [
        ['under another Google id (P1)', 'gym-b'],
        ['under the same Google id (P2)', 'gym0001'],
      ] as const) {
        const master = shared(GYM, otherId)

        it(`${label}: a kept fixed and a kept checked-in occurrence each stand alone at their slot`, async () => {
          await firstSync()
          const [fixed] = await allAt(FIXED_SLOT)
          await db.update(events).set({ fixed: true }).where(eq(events.id, fixed!.id))
          const [checkedIn] = await allAt(CHECKED_IN_SLOT)
          await db.insert(checkIns).values({
            userId: OWNER,
            eventId: checkedIn!.id,
            seriesId: checkedIn!.seriesId,
            occurredAt: checkedIn!.startAt!,
            results: [],
          })

          await endThenImport([master])

          const other = await linkOf(otherId, OTHER_CAL)
          expect(other).toMatchObject({ kind: 'series', state: 'active', icalUid: GYM.iCalUID })
          // Both kept rows stay as the end left them, and nothing lands beside them.
          expect(await allAt(FIXED_SLOT)).toEqual([
            expect.objectContaining({ id: fixed!.id, seriesId: fixed!.seriesId, fixed: true }),
          ])
          expect(await allAt(CHECKED_IN_SLOT)).toEqual([
            expect.objectContaining({ id: checkedIn!.id, seriesId: null }),
          ])
          expect(await rowsAt(other!.seriesId, FREE_SLOT)).toBe(1)
          await expectOnePerSlot()
        })

        it(`${label}: a kept fixed row moved within its day stands alone that day, through a rebuild`, async () => {
          await firstSync()
          const [fixed] = await allAt(FIXED_SLOT)
          const moved = '2027-01-08T15:00:00Z'
          await db
            .update(events)
            .set({
              fixed: true,
              startAt: new Date(moved),
              endAt: new Date(Date.parse(moved) + HOUR_MS),
            })
            .where(eq(events.id, fixed!.id))
          const expectAlone = async (): Promise<void> => {
            const day = (await eventsOf()).filter(
              (e) => e.startAt?.toISOString().slice(0, 10) === moved.slice(0, 10),
            )
            expect(day.filter((e) => e.title === fixed!.title).map((e) => e.id)).toEqual([
              fixed!.id,
            ])
          }

          await endThenImport([master])
          await expectAlone()
          const other = await linkOf(otherId, OTHER_CAL)
          expect(await rowsAt(other!.seriesId, FREE_SLOT)).toBe(1)

          // Google changes the length: the series is rebuilt, the day stays the row's.
          const longer = {
            ...master,
            etag: '"longer"',
            end: { ...master.end, dateTime: master.end!.dateTime!.replace(':00:00', ':30:00') },
          }
          read.listGoogleEvents.mockResolvedValueOnce(listed([longer], TOKEN_2))
          const rebuiltAt = new Date(LATEST.getTime() + HOUR_MS)
          expect(await syncGoogleCalendar(OWNER, OTHER_CAL, rebuiltAt)).toMatchObject({
            kind: 'synced',
          })
          const [rebuilt] = await db
            .select()
            .from(eventSeries)
            .where(eq(eventSeries.id, other!.seriesId!))
          expect(rebuilt).toMatchObject({ durationMin: 90 })
          await expectAlone()
        })

        it(`${label}: a kept override holds its original slot and stays the one row at its own, through a rebuild`, async () => {
          await firstSync()
          const override = await linkOf(OVERRIDE_ID)
          await db.update(events).set({ fixed: true }).where(eq(events.id, override!.eventId!))
          const child =
            otherId === 'gym0001'
              ? OVERRIDE
              : shared(OVERRIDE, `${otherId}_20270113T120000Z`, { recurringEventId: otherId })

          await endThenImport([master, child])

          // The kept override's link still owns its slot: detached, never released.
          expect(await linkOf(OVERRIDE_ID)).toMatchObject({
            state: 'detached',
            releasedAt: null,
            eventId: override!.eventId,
          })
          const other = await linkOf(otherId, OTHER_CAL)
          expect(await rowsAt(other!.seriesId, FREE_SLOT)).toBe(1)
          const held = async (): Promise<void> => {
            expect(await allAt(MOVED_SLOT)).toEqual([
              expect.objectContaining({ id: override!.eventId }),
            ])
            expect(await allAt(ORIGINAL_SLOT)).toEqual([])
            await expectOnePerSlot()
          }
          await held()

          // A Google edit of the master rebuilds the new series around them too.
          read.listGoogleEvents.mockResolvedValueOnce(
            listed([{ ...master, etag: '"edited"' }, child], 'token-3'),
          )
          await syncGoogleCalendar(OWNER, OTHER_CAL, LATEST)
          expect(await linkOf(otherId, OTHER_CAL)).toMatchObject({ etag: '"edited"' })
          await held()
        })
      }

      describe('in a later sweep and a rule edit in Cybond (#900)', () => {
        /** Past the new series' generation mark, inside a sweep two weeks on. */
        const BEYOND_FIXED = '2027-03-08T12:00:00Z'
        const BEYOND_CHECKED_IN = '2027-03-10T12:00:00Z'
        const BEYOND_FREE = '2027-03-05T12:00:00Z'
        const SWEPT_AT = new Date('2027-01-19T14:00:00Z')
        const HOURS_3 = 3 * 60 * 60 * 1000
        const MON_TUE_WED_FRI = [1, 2, 3, 5]

        const hoursAfter = (iso: string): string =>
          new Date(Date.parse(iso) + HOURS_3).toISOString()
        const at = async <T>(now: Date, run: () => Promise<T>): Promise<T> => {
          vi.useFakeTimers({ toFake: ['Date'], now })
          try {
            return await run()
          } finally {
            vi.useRealTimers()
          }
        }
        /** Moves the row at `from` to `to`: fixed there, or checked in. */
        const keepAt = async (from: string, to: string, as: 'fixed' | 'checkedIn') => {
          const [row] = await allAt(from)
          const startAt = new Date(to)
          await db
            .update(events)
            .set({ startAt, endAt: new Date(startAt.getTime() + 1), fixed: as === 'fixed' })
            .where(eq(events.id, row!.id))
          if (as === 'checkedIn')
            await db.insert(checkIns).values({
              userId: OWNER,
              eventId: row!.id,
              seriesId: row!.seriesId,
              occurredAt: startAt,
              results: [],
            })
          return row!.id
        }

        it('the sweep past the new mark leaves a kept row alone: a fixed one all day, a checked-in one at its instant', async () => {
          await firstSync()
          const fixed = await keepAt(FIXED_SLOT, hoursAfter(BEYOND_FIXED), 'fixed')
          const checkedIn = await keepAt(CHECKED_IN_SLOT, BEYOND_CHECKED_IN, 'checkedIn')
          await endThenImport([shared(GYM, 'gym-b')])
          const other = (await linkOf('gym-b', OTHER_CAL))!.seriesId
          expect(await rowsAt(other, BEYOND_FREE)).toBe(0)

          await at(SWEPT_AT, () => generateEvents(OWNER))

          expect(await rowsAt(other, BEYOND_FREE)).toBe(1)
          expect(await allAt(BEYOND_FIXED)).toEqual([])
          expect(await allAt(hoursAfter(BEYOND_FIXED))).toEqual([
            expect.objectContaining({ id: fixed }),
          ])
          expect(await allAt(BEYOND_CHECKED_IN)).toEqual([
            expect.objectContaining({ id: checkedIn }),
          ])
        })

        it('a checked-in row moved within its day holds its instant alone: the slot still fills', async () => {
          await firstSync()
          await keepAt(CHECKED_IN_SLOT, hoursAfter(BEYOND_CHECKED_IN), 'checkedIn')
          await endThenImport([shared(GYM, 'gym-b')])
          await at(SWEPT_AT, () => generateEvents(OWNER))
          expect(await allAt(BEYOND_CHECKED_IN)).toHaveLength(1)
        })

        it('a rule edit leaves the kept rows and a kept override’s original slot alone', async () => {
          await firstSync()
          await keepAt(FIXED_SLOT, FIXED_SLOT, 'fixed')
          await keepAt(CHECKED_IN_SLOT, CHECKED_IN_SLOT, 'checkedIn')
          const override = (await linkOf(OVERRIDE_ID))!
          await db.update(events).set({ fixed: true }).where(eq(events.id, override.eventId!))
          await endThenImport([shared(GYM, 'gym-b')])
          const other = (await linkOf('gym-b', OTHER_CAL))!.seriesId!
          const original = override.originalStartAt!.toISOString()
          expect(await linkOf(OVERRIDE_ID)).toMatchObject({ releasedAt: null })
          expect(await rowsAt(other, original)).toBe(0)

          const edited = await at(LATEST, () =>
            updateSeriesFor(OWNER, { id: other, weekdays: MON_TUE_WED_FRI }),
          )

          expect(edited).toHaveProperty('data')
          expect(await rowsAt(other, FREE_SLOT)).toBe(1)
          expect(await rowsAt(other, '2027-01-19T12:00:00Z')).toBe(1)
          expect(await allAt(FIXED_SLOT)).toHaveLength(1)
          expect(await allAt(CHECKED_IN_SLOT)).toHaveLength(1)
          expect(await rowsAt(other, original)).toBe(0)
        })

        /** Every start of `seriesId`'s rows on `day` (UTC, the Gym slots' own date). */
        const startsOn = async (seriesId: string, day: string): Promise<string[]> =>
          (await eventsOf())
            .filter((e) => e.seriesId === seriesId)
            .map((e) => e.startAt!.toISOString())
            .filter((iso) => iso.startsWith(day))
        /** The new series' id, once Google ended the first copy and the other calendar listed its own. */
        const importOther = async (): Promise<string> => {
          await endThenImport([shared(GYM, 'gym-b')])
          return (await linkOf('gym-b', OTHER_CAL))!.seriesId!
        }
        const EIGHT = 8 * 60
        const OVERRIDE_DAY = ORIGINAL_SLOT.slice(0, 10)

        it.each(['deleted in Cybond', 'moved to another day'])(
          'a new time in Cybond leaves the whole day of a kept override %s',
          async (as) => {
            await firstSync()
            const eventId = (await linkOf(OVERRIDE_ID))!.eventId!
            const startAt = new Date('2027-01-14T23:00:00Z')
            const endAt = new Date(startAt.getTime() + HOUR_MS)
            await db
              .update(events)
              .set({ fixed: true, ...(as === 'moved to another day' && { startAt, endAt }) })
              .where(eq(events.id, eventId))
            const other = await importOther()
            if (as === 'deleted in Cybond') await deleteEventFor(OWNER, { id: eventId })
            expect(await linkOf(OVERRIDE_ID)).toMatchObject({ releasedAt: null })

            const edited = await at(LATEST, () =>
              updateSeriesFor(OWNER, { id: other, startMinutes: EIGHT }),
            )

            expect(edited).toHaveProperty('data')
            expect(await startsOn(other, '2027-01-22')).toEqual(['2027-01-22T13:00:00.000Z'])
            expect(await startsOn(other, OVERRIDE_DAY)).toEqual([])
          },
        )

        it('a kept override still holds its slot once the ended series is deleted in Cybond', async () => {
          await firstSync()
          const override = (await linkOf(OVERRIDE_ID))!
          await db.update(events).set({ fixed: true }).where(eq(events.id, override.eventId!))
          const ended = (await linkOf('gym0001'))!.seriesId!
          const other = await importOther()
          expect(await deleteSeriesFor(OWNER, { id: ended, mode: 'keep' })).toHaveProperty('data')
          expect(await linkOf('gym0001')).toMatchObject({ seriesId: null })

          await at(LATEST, () => updateSeriesFor(OWNER, { id: other, weekdays: MON_TUE_WED_FRI }))

          expect(await rowsAt(other, '2027-01-19T12:00:00Z')).toBe(1)
          expect(await startsOn(other, OVERRIDE_DAY)).toEqual([])
        })

        it('a kept fixed row moved to another rule day holds that day, in the import and in the sweep', async () => {
          await firstSync()
          // Friday to the next Monday: one inside the import's window, one past its mark.
          await keepAt(FIXED_SLOT, '2027-01-18T15:00:00Z', 'fixed')
          await keepAt(CHECKED_IN_SLOT, hoursAfter(BEYOND_FIXED), 'fixed')
          const other = await importOther()
          expect(await startsOn(other, '2027-01-18')).toEqual([])
          expect(await startsOn(other, FIXED_SLOT.slice(0, 10))).toHaveLength(1)

          await at(SWEPT_AT, () => generateEvents(OWNER))

          expect(await startsOn(other, '2027-03-08')).toEqual([])
          expect(await startsOn(other, '2027-03-05')).toHaveLength(1)
        })

        it('a kept fixed all-day row holds every day it covers, in the import and in the sweep', async () => {
          await firstSync()
          /** Makes the row at `from` all-day, Sunday to Wednesday, 00:00 to 23:59 in New York. */
          const spanAt = async (from: string, startAt: string, endAt: string) => {
            const [row] = await allAt(from)
            await db
              .update(events)
              .set({
                fixed: true,
                allDay: true,
                startAt: new Date(startAt),
                endAt: new Date(endAt),
              })
              .where(eq(events.id, row!.id))
          }
          await spanAt(FIXED_SLOT, '2027-01-17T05:00:00Z', '2027-01-21T04:59:00Z')
          await spanAt(CHECKED_IN_SLOT, '2027-03-07T05:00:00Z', '2027-03-11T04:59:00Z')
          const other = await importOther()
          expect(await startsOn(other, '2027-01-18')).toEqual([])
          expect(await startsOn(other, '2027-01-20')).toEqual([])
          expect(await startsOn(other, '2027-01-22')).toHaveLength(1)

          await at(SWEPT_AT, () => generateEvents(OWNER))

          expect(await startsOn(other, '2027-03-05')).toHaveLength(1)
          expect(await startsOn(other, '2027-03-08')).toEqual([])
          expect(await startsOn(other, '2027-03-10')).toEqual([])
        })

        // The row's New York day, whatever local day the series' own zone puts its slot on.
        it.each([
          ['Asia/Tokyo', '+09:00', 21, '12'],
          ['Asia/Tokyo', '+09:00', 7, '22'],
          ['Pacific/Kiritimati', '+14:00', 21, '07'],
        ])(
          'an all-day row saved in New York holds its own span of a daily %s meeting (%s, %i:00)',
          async (timeZone, offset, hour, utcHour) => {
            const on = (h: number) => ({
              dateTime: `2026-11-02T${String(h).padStart(2, '0')}:00:00${offset}`,
              timeZone,
            })
            const daily = {
              ...GYM,
              start: on(hour),
              end: on(hour + 1),
              recurrence: ['RRULE:FREQ=DAILY'],
            }
            read.listGoogleEvents.mockResolvedValueOnce(listed([daily], TOKEN_1))
            await syncGoogleCalendar(OWNER, CAL, NOW)
            /** Makes the row at `from` all-day on `day`, New York's 00:00 to 23:59. */
            const allDayOn = async (from: string, day: string) => {
              const startAt = new Date(`${day}T05:00:00Z`)
              const [row] = await allAt(`${from}T${utcHour}:00:00Z`)
              await db
                .update(events)
                .set({
                  fixed: true,
                  allDay: true,
                  startAt,
                  endAt: new Date(startAt.getTime() + 24 * HOUR_MS - 60_000),
                })
                .where(eq(events.id, row!.id))
            }
            await allDayOn('2027-01-20', '2027-01-20')
            await allDayOn('2027-01-26', '2027-03-10')
            await endThenImport([shared(daily, 'gym-b')])
            const other = (await linkOf('gym-b', OTHER_CAL))!.seriesId!
            const around = async (days: readonly string[]) =>
              (await Promise.all(days.map((day) => startsOn(other, day)))).flat()
            const at19to21 = (hh: string) =>
              ['2027-01-19', '2027-01-21'].map((day) => `${day}T${hh}:00:00.000Z`)
            const at9to11 = (hh: string) =>
              ['2027-03-09', '2027-03-11'].map((day) => `${day}T${hh}:00:00.000Z`)
            const JANUARY = ['2027-01-19', '2027-01-20', '2027-01-21']
            const MARCH = ['2027-03-09', '2027-03-10', '2027-03-11']
            expect(await around(JANUARY)).toEqual(at19to21(utcHour))

            await at(SWEPT_AT, () => generateEvents(OWNER))
            expect(await around(MARCH)).toEqual(at9to11(utcHour))

            const later = String(Number(utcHour) + 1).padStart(2, '0')
            const edit = { id: other, startMinutes: (hour + 1) * 60 }
            expect(await at(LATEST, () => updateSeriesFor(OWNER, edit))).toHaveProperty('data')
            await at(SWEPT_AT, () => generateEvents(OWNER))
            expect(await around(JANUARY)).toEqual(at19to21(later))
            expect(await around(MARCH)).toEqual(at9to11(later))
          },
        )

        it('a kept fixed all-day row already under way holds the days left of it', async () => {
          await firstSync()
          const [row] = await allAt(FIXED_SLOT)
          // Tuesday to Friday in New York; the other calendar's copy comes on the Tuesday.
          await db
            .update(events)
            .set({
              fixed: true,
              allDay: true,
              startAt: new Date('2027-01-05T05:00:00Z'),
              endAt: new Date('2027-01-09T04:59:00Z'),
            })
            .where(eq(events.id, row!.id))
          const other = await importOther()
          const week = async () =>
            Promise.all(['2027-01-06', '2027-01-08', '2027-01-11'].map((d) => startsOn(other, d)))
          expect(await week()).toEqual([[], [], ['2027-01-11T12:00:00.000Z']])

          await at(LATEST, () => updateSeriesFor(OWNER, { id: other, startMinutes: EIGHT }))

          expect(await week()).toEqual([[], [], ['2027-01-11T13:00:00.000Z']])
        })
      })
    })

    describe('a Google delete in one calendar lets the other calendars adopt a copy they skipped (review 4 and 6 Major)', () => {
      /** The other calendar's next run: from its own token, plus a lookup of the released meeting. */
      const adopted = async (copy: GoogleEvent): Promise<void> => {
        // Never touched by the first calendar's run: no relist, no full list.
        expect(await calendarState(OTHER_CAL)).toMatchObject({
          syncToken: TOKEN_1,
          syncLockedUntil: null,
        })
        // Its delta never lists the unchanged copy again; the lookup finds it.
        read.listGoogleEvents.mockResolvedValueOnce(listed([], 'token-3'))
        read.listGoogleEventsByUid.mockResolvedValueOnce([copy])
        expect(await syncGoogleCalendar(OWNER, OTHER_CAL, LATEST)).toMatchObject({
          kind: 'synced',
        })
        expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
          calendarId: OTHER_CAL,
          syncToken: TOKEN_1,
          now: LATEST,
        })
        expect(read.listGoogleEventsByUid).toHaveBeenCalledExactlyOnceWith(OWNER, {
          calendarId: OTHER_CAL,
          iCalUID: copy.iCalUID,
        })
        expect(await calendarState(OTHER_CAL)).toMatchObject({
          syncToken: 'token-3',
          lastSyncedAt: LATEST,
        })
      }

      it('a series under another Google id, in a calendar whose token is already past it', async () => {
        await addCalendar(OTHER_CAL)
        await firstSync()
        read.listGoogleEvents.mockResolvedValueOnce(listed([shared(GYM, 'gym-b')], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
        expect(await linkOf('gym-b', OTHER_CAL)).toBeUndefined()
        expect(await calendarState(OTHER_CAL)).toMatchObject({ syncToken: TOKEN_1 })

        read.listGoogleEvents.mockResolvedValueOnce(listed([cancelledGym], TOKEN_2))
        await syncGoogleCalendar(OWNER, CAL, LATER)
        expect(await linkOf('gym0001')).toMatchObject({ state: 'detached', releasedAt: LATER })
        // The run's own calendar keeps the token it was answered.
        expect(await calendarState()).toMatchObject({ syncToken: TOKEN_2 })

        await adopted(shared(GYM, 'gym-b'))
        const other = await linkOf('gym-b', OTHER_CAL)
        expect(other).toMatchObject({ kind: 'series', state: 'active', icalUid: GYM.iCalUID })
        await expectUpcomingGymOf(other!.seriesId!)
      })

      it('a one-off under the same iCalUID', async () => {
        await addCalendar(OTHER_CAL)
        read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
        await syncGoogleCalendar(OWNER, CAL, NOW)
        read.listGoogleEvents.mockResolvedValueOnce(listed([shared(DENTIST, 'dentist-b')], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
        expect(await linkOf('dentist-b', OTHER_CAL)).toBeUndefined()

        const gone = { id: 'dentist0001', etag: '"gone"', status: 'cancelled' } as GoogleEvent
        read.listGoogleEvents.mockResolvedValueOnce(listed([gone], TOKEN_2))
        await syncGoogleCalendar(OWNER, CAL, LATER)
        expect(await linkOf('dentist0001')).toMatchObject({ state: 'suppressed', eventId: null })

        await adopted(shared(DENTIST, 'dentist-b'))
        expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({
          kind: 'event',
          state: 'active',
          icalUid: DENTIST.iCalUID,
        })
        expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(1)

        // Owned by this calendar now: a later run looks nothing up.
        read.listGoogleEvents.mockResolvedValueOnce(listed([], 'token-4'))
        await syncGoogleCalendar(OWNER, OTHER_CAL, new Date(LATEST.getTime() + HOUR_MS))
        expect(read.listGoogleEventsByUid).toHaveBeenCalledTimes(1)
      })

      it('never brings back a meeting the person deleted in Cybond (review 5)', async () => {
        await addCalendar(OTHER_CAL)
        read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST, GYM], TOKEN_1))
        await syncGoogleCalendar(OWNER, CAL, NOW)
        read.listGoogleEvents.mockResolvedValueOnce(listed([shared(DENTIST, 'dentist-b')], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
        expect(await linkOf('dentist-b', OTHER_CAL)).toBeUndefined()
        await db.delete(events).where(eq(events.id, (await linkOf('dentist0001'))!.eventId!))

        // Google still lists the dentist here (its link is marked suppressed) and
        // deletes the gym, which releases the gym alone.
        read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST, cancelledGym], TOKEN_2))
        await syncGoogleCalendar(OWNER, CAL, LATER)
        expect(await linkOf('dentist0001')).toMatchObject({ state: 'suppressed', releasedAt: null })
        expect(await linkOf('gym0001')).toMatchObject({ releasedAt: LATER })

        // Even a copy of the dentist a lookup or the delta answers stays out.
        read.listGoogleEvents.mockResolvedValueOnce(
          listed([shared(DENTIST, 'dentist-b')], 'token-3'),
        )
        read.listGoogleEventsByUid.mockResolvedValue([shared(DENTIST, 'dentist-b')])
        await syncGoogleCalendar(OWNER, OTHER_CAL, LATEST)
        expect(read.listGoogleEventsByUid.mock.calls.map(([, args]) => args.iCalUID)).toEqual([
          GYM.iCalUID,
        ])
        expect(await linkOf('dentist-b', OTHER_CAL)).toBeUndefined()
        expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(0)
      })

      it('applies a cancel pending in its own delta while another calendar deletes something else (review 6 Major)', async () => {
        await addCalendar(OTHER_CAL)
        const conference = FIRST.find((item) => item.id === 'conference0001')!
        read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
        await syncGoogleCalendar(OWNER, CAL, NOW)
        read.listGoogleEvents.mockResolvedValueOnce(listed([conference], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
        const link = (await linkOf('conference0001', OTHER_CAL))!
        // The person edits the imported conference (#733: a full list would keep it).
        await db
          .update(events)
          .set({ title: 'Conference (mine)', updatedAt: LATER })
          .where(eq(events.id, link.eventId!))

        // An unrelated Google delete in the first calendar, in the same round.
        const gone = { id: 'dentist0001', etag: '"gone"', status: 'cancelled' } as GoogleEvent
        read.listGoogleEvents.mockResolvedValueOnce(listed([gone], TOKEN_2))
        await syncGoogleCalendar(OWNER, CAL, LATER)
        expect(await linkOf('dentist0001')).toMatchObject({ releasedAt: LATER })
        expect(await calendarState(OTHER_CAL)).toMatchObject({
          syncToken: TOKEN_1,
          syncLockedUntil: null,
        })

        // Google cancels the conference in the second calendar: its delta holds the stub.
        const cancelled = { id: 'conference0001', etag: '"x"', status: 'cancelled' } as GoogleEvent
        read.listGoogleEvents.mockResolvedValueOnce(listed([cancelled], 'token-3'))
        expect(await syncGoogleCalendar(OWNER, OTHER_CAL, LATEST)).toMatchObject({
          kind: 'synced',
        })
        expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
          calendarId: OTHER_CAL,
          syncToken: TOKEN_1,
          now: LATEST,
        })
        expect(await eventById(link.eventId)).toBeUndefined()
        expect(await linkOf('conference0001', OTHER_CAL)).toMatchObject({
          state: 'suppressed',
          eventId: null,
          releasedAt: LATEST,
        })
        expect(await calendarState(OTHER_CAL)).toMatchObject({ syncToken: 'token-3' })
      })

      it('looks a released meeting up once: a release older than its last run is not read again', async () => {
        await addCalendar(OTHER_CAL)
        read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
        await syncGoogleCalendar(OWNER, CAL, NOW)
        read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
        const gone = { id: 'dentist0001', etag: '"gone"', status: 'cancelled' } as GoogleEvent
        read.listGoogleEvents.mockResolvedValueOnce(listed([gone], TOKEN_2))
        await syncGoogleCalendar(OWNER, CAL, LATER)

        // The second calendar holds no copy: one lookup finds nothing.
        read.listGoogleEvents.mockResolvedValue(listed([], 'token-3'))
        await syncGoogleCalendar(OWNER, OTHER_CAL, LATEST)
        expect(read.listGoogleEventsByUid).toHaveBeenCalledExactlyOnceWith(OWNER, {
          calendarId: OTHER_CAL,
          iCalUID: DENTIST.iCalUID,
        })
        await syncGoogleCalendar(OWNER, OTHER_CAL, new Date(LATEST.getTime() + HOUR_MS))
        expect(read.listGoogleEventsByUid).toHaveBeenCalledTimes(1)
        read.listGoogleEvents.mockReset()
      })

      it('a page that reaches the cap lists in full instead, keeping its token; the cursor passes the page (#377)', async () => {
        await addCalendar(OTHER_CAL)
        read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
        const uids = Array.from(
          { length: MAX_ADOPTIONS_PER_RUN + 1 },
          (_, i) => `released-${String(i).padStart(2, '0')}@example.test`,
        )
        // One run stamps every release it makes with its own `now`.
        await db.insert(googleEventLinks).values(
          uids.map((icalUid, i) => ({
            userId: OWNER,
            calendarId: CAL,
            googleEventId: `released-${i}`,
            kind: 'event' as const,
            state: 'suppressed' as const,
            etag: '"gone"',
            icalUid,
            releasedAt: LATER,
          })),
        )

        // Run once every release has settled, so the page's tie is past the bound
        // a full list raises the cursor to (#745).
        const settled = new Date(LATER.getTime() + ADOPT_SETTLE_MS)
        read.listGoogleEvents.mockResolvedValue(listed([], 'token-3'))
        await syncGoogleCalendar(OWNER, OTHER_CAL, settled)
        expect(lookedUp()).toEqual([])
        expect(read.listGoogleEvents.mock.calls.at(-1)![1]).toMatchObject({ syncToken: null })
        // It keeps its token and "Synced" is the run's own; the cursor passes the
        // whole tie, the last link of the read.
        const state = await calendarState(OTHER_CAL)
        expect(state).toMatchObject({
          syncToken: TOKEN_1,
          lastSyncedAt: settled,
          adoptCursorReleasedAt: LATER,
        })
        // Postgres orders uuids as their hex text: the tie's last link is the greatest id.
        const tie = await db
          .select({ id: googleEventLinks.id })
          .from(googleEventLinks)
          .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.calendarId, CAL)))
        expect(state.adoptCursorLinkId).toBe(
          tie
            .map((row) => row.id)
            .sort()
            .at(-1),
        )

        // The next run reads the delta from the kept token and looks nothing up.
        await syncGoogleCalendar(OWNER, OTHER_CAL, new Date(settled.getTime() + HOUR_MS))
        expect(lookedUp()).toEqual([])
        expect(read.listGoogleEvents.mock.calls.at(-1)![1]).toMatchObject({ syncToken: TOKEN_1 })
        expect(await calendarState(OTHER_CAL)).toMatchObject({ syncToken: 'token-3' })
        read.listGoogleEvents.mockReset()
      })

      it('a full list raises the cursor past every settled release: its next delta looks none of them up (#745)', async () => {
        await addCalendar(OTHER_CAL)
        await firstSync()
        const settledAt = new Date(LATER.getTime() - ADOPT_SETTLE_MS - 60_000)
        await db.insert(googleEventLinks).values({
          userId: OWNER,
          calendarId: OTHER_CAL,
          googleEventId: 'settled',
          kind: 'event',
          state: 'suppressed',
          etag: '"gone"',
          icalUid: 'settled@example.test',
          releasedAt: settledAt,
        })
        // A 410: the full list holds every copy this calendar has of that meeting.
        read.listGoogleEvents
          .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
          .mockResolvedValueOnce(listed(FIRST, TOKEN_2))

        expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

        expect(lookedUp()).toEqual([])
        expect(await calendarState()).toMatchObject({
          adoptCursorReleasedAt: new Date(LATER.getTime() - ADOPT_SETTLE_MS),
          adoptCursorLinkId: '00000000-0000-0000-0000-000000000000',
        })
        read.listGoogleEvents.mockResolvedValueOnce(listed([], 'token-3'))
        await syncGoogleCalendar(OWNER, CAL, new Date(LATER.getTime() + HOUR_MS))
        expect(lookedUp()).toEqual([])
      })

      it('one run releasing more than the cap at one instant: one full list brings a later move in, and nothing is looked up (review 7 Critical, #377)', async () => {
        await addCalendar(OTHER_CAL)
        const count = MAX_ADOPTIONS_PER_RUN + 3
        const day = (i: number) => String((i % 27) + 1).padStart(2, '0')
        const meeting = (i: number, id = `m${i}`): GoogleEvent =>
          ({
            id,
            etag: `"e${i}"`,
            status: 'confirmed',
            summary: `Meeting ${i}`,
            iCalUID: `uid-${String(i).padStart(2, '0')}@example.test`,
            start: { dateTime: `2027-02-${day(i)}T15:00:00Z` },
            end: { dateTime: `2027-02-${day(i)}T16:00:00Z` },
          }) as GoogleEvent
        const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR_MS)
        const all = Array.from({ length: count }, (_, i) => meeting(i))
        const moved = meeting(99)
        const copy = { ...moved, id: 'b99' }
        read.listGoogleEvents.mockResolvedValueOnce(listed([...all, moved], TOKEN_1))
        await syncGoogleCalendar(OWNER, CAL, at(0))
        // The second calendar holds only its copy of the moved meeting, and skips it.
        read.listGoogleEvents.mockResolvedValueOnce(listed([copy], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, at(0.5))
        expect(await linkOf('b99', OTHER_CAL)).toBeUndefined()

        // Google deletes them all from the first calendar in one run: one `now`.
        const gone = (item: GoogleEvent) =>
          ({ id: item.id, etag: '"gone"', status: 'cancelled' }) as GoogleEvent
        read.listGoogleEvents.mockResolvedValueOnce(listed(all.map(gone), TOKEN_2))
        await syncGoogleCalendar(OWNER, CAL, at(1))
        read.listGoogleEvents.mockResolvedValueOnce(listed([gone(moved)], 'token-3'))
        await syncGoogleCalendar(OWNER, CAL, at(1.5))

        read.listGoogleEventsByUid.mockImplementation(
          async (_userId: string, args: { iCalUID: string }) =>
            args.iCalUID === moved.iCalUID ? [copy] : [],
        )
        // A full list of the second calendar holds its copy; its deltas hold nothing.
        read.listGoogleEvents.mockClear()
        read.listGoogleEvents.mockImplementation(
          async (_userId: string, args: { syncToken: string | null }) =>
            args.syncToken === null
              ? listed([copy], 'b-full')
              : listed([], `after-${args.syncToken}`),
        )
        for (let hours = 2; hours <= 4; hours++) {
          expect(await syncGoogleCalendar(OWNER, OTHER_CAL, at(hours))).toMatchObject({
            kind: 'synced',
          })
        }
        expect(lookedUp()).toEqual([])
        // The full page lists in full once and keeps its token; the cursor passed it.
        expect(read.listGoogleEvents.mock.calls.map(([, args]) => args.syncToken)).toEqual([
          null,
          TOKEN_1,
          `after-${TOKEN_1}`,
        ])
        expect(await linkOf('b99', OTHER_CAL)).toMatchObject({ state: 'active' })
        expect(await calendarState(OTHER_CAL)).toMatchObject({ lastSyncedAt: at(4) })
        read.listGoogleEvents.mockReset()
        read.listGoogleEventsByUid.mockReset()
        read.listGoogleEventsByUid.mockResolvedValue([])
      })

      it('adopts a release committed while its previous run was in flight, after its read, and adopts it once (#741)', async () => {
        await addCalendar(OTHER_CAL)
        read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
        await syncGoogleCalendar(OWNER, CAL, NOW)
        read.listGoogleEvents.mockResolvedValueOnce(listed([shared(DENTIST, 'dentist-b')], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)

        // A third calendar's round, begun later, has already committed a release
        // stamped after the dentist's will be.
        const THIRD_CAL = 'family@example.com'
        const recent = new Date(LATER.getTime() - 30_000)
        await addCalendar(THIRD_CAL)
        await db.insert(googleEventLinks).values({
          userId: OWNER,
          calendarId: THIRD_CAL,
          googleEventId: 'recent',
          kind: 'event',
          state: 'suppressed',
          etag: '"gone"',
          icalUid: 'recent@example.test',
          releasedAt: recent,
        })
        // The second calendar's run reads its page, then, before its batch, the first
        // calendar's round (begun a minute earlier) commits its release of the dentist.
        const gone = { id: 'dentist0001', etag: '"gone"', status: 'cancelled' } as GoogleEvent
        const stamped = new Date(LATER.getTime() - 60_000)
        read.listGoogleEvents.mockImplementation(
          async (_userId: string, args: { calendarId: string; syncToken: string | null }) =>
            args.calendarId === CAL
              ? listed([gone], TOKEN_2)
              : listed([], `after-${args.syncToken}`),
        )
        const released = justBefore('with "guard"', () => syncGoogleCalendar(OWNER, CAL, stamped))
        expect(await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)).toMatchObject({
          kind: 'synced',
        })
        expect(released()).toBe(true)
        expect(await linkOf('dentist0001')).toMatchObject({ releasedAt: stamped })
        // Both rounds read the third calendar's release; the second read nothing else.
        expect(lookedUpBy(OTHER_CAL)).toEqual(['recent@example.test'])
        // Its cursor never passes a release stamped inside the margin, the later one included.
        expect(await calendarState(OTHER_CAL)).toMatchObject({ adoptCursorReleasedAt: null })

        // The next run finds it, ahead of the later release.
        read.listGoogleEventsByUid.mockClear()
        read.listGoogleEventsByUid.mockResolvedValueOnce([shared(DENTIST, 'dentist-b')])
        await syncGoogleCalendar(OWNER, OTHER_CAL, LATEST)
        expect(lookedUp()).toEqual([DENTIST.iCalUID, 'recent@example.test'])
        expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({ state: 'active' })
        expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(1)

        // Adopted once: the release is still unsettled, but the meeting has an owner
        // now, so no later run reads it or imports it again.
        read.listGoogleEventsByUid.mockClear()
        await syncGoogleCalendar(OWNER, OTHER_CAL, new Date(LATEST.getTime() + 60_000))
        expect(lookedUp()).toEqual([])
        expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(1)
        read.listGoogleEvents.mockReset()
      })

      it('adopts a release stamped before its run but committed after its read, past a later one already read (overlapping rounds)', async () => {
        const THIRD_CAL = 'family@example.com'
        const released = (calendarId: string, id: string, releasedAt: Date) => ({
          userId: OWNER,
          calendarId,
          googleEventId: id,
          kind: 'event' as const,
          state: 'suppressed' as const,
          etag: '"gone"',
          icalUid: `${id}@example.test`,
          releasedAt,
        })
        await addCalendar(OTHER_CAL)
        await addCalendar(THIRD_CAL)
        read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST], TOKEN_1))
        await syncGoogleCalendar(OWNER, CAL, NOW)
        read.listGoogleEvents.mockResolvedValueOnce(listed([shared(DENTIST, 'dentist-b')], TOKEN_1))
        await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)

        // The first calendar's round begins a minute before the second calendar's
        // run, so its release of the dentist carries that earlier stamp; but its batch
        // lands only after that run's read. Meanwhile a third calendar's round, begun
        // later, has committed a release stamped after it, and one long settled.
        const stamped = new Date(LATER.getTime() - 60_000)
        const early = new Date(NOW.getTime() + 10 * 60_000)
        const recent = new Date(LATER.getTime() - 30_000)
        await db
          .insert(googleEventLinks)
          .values([released(CAL, 'early', early), released(THIRD_CAL, 'recent', recent)])
        read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
        await syncGoogleCalendar(OWNER, OTHER_CAL, LATER)
        expect(lookedUp()).toEqual(['early@example.test', 'recent@example.test'])
        // The cursor passes the settled release, not the one stamped inside the margin.
        expect(await calendarState(OTHER_CAL)).toMatchObject({
          lastSyncedAt: LATER,
          adoptCursorReleasedAt: early,
        })

        const gone = { id: 'dentist0001', etag: '"gone"', status: 'cancelled' } as GoogleEvent
        read.listGoogleEvents.mockResolvedValueOnce(listed([gone], TOKEN_2))
        await syncGoogleCalendar(OWNER, CAL, stamped)
        expect(await linkOf('dentist0001')).toMatchObject({ releasedAt: stamped })

        // The next run reads from the settled cursor, so the late commit lands ahead
        // of it; the later release is looked up again, now settled, and passed.
        read.listGoogleEventsByUid.mockClear()
        read.listGoogleEventsByUid.mockResolvedValueOnce([shared(DENTIST, 'dentist-b')])
        read.listGoogleEvents.mockResolvedValueOnce(listed([], 'token-3'))
        await syncGoogleCalendar(OWNER, OTHER_CAL, LATEST)
        expect(lookedUp()).toEqual([DENTIST.iCalUID, 'recent@example.test'])
        expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({ state: 'active' })
        expect((await eventsOf()).filter((e) => e.title === 'Dentist')).toHaveLength(1)
        expect(await calendarState(OTHER_CAL)).toMatchObject({ adoptCursorReleasedAt: recent })
      })

      it("never reads another person's released links", async () => {
        const STRANGER = '6a000000-0000-4000-8000-0000000000aa'
        await db.insert(users).values({
          id: STRANGER,
          email: 'pg-import-stranger@example.test',
          name: 'Robin Quill',
          username: 'pg_import_stranger',
        })
        try {
          await db.insert(googleImportCalendars).values({
            userId: STRANGER,
            calendarId: OTHER_CAL,
            summary: OTHER_CAL,
            timeZone: 'America/New_York',
            accessRole: 'owner',
            selected: true,
          })
          await db.insert(googleEventLinks).values({
            userId: STRANGER,
            calendarId: OTHER_CAL,
            googleEventId: 'theirs',
            kind: 'event',
            state: 'suppressed',
            etag: '"gone"',
            icalUid: DENTIST.iCalUID,
            releasedAt: LATER,
          })
          read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
          await syncGoogleCalendar(OWNER, CAL, NOW)

          read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
          await syncGoogleCalendar(OWNER, CAL, LATEST)
          expect(read.listGoogleEventsByUid).not.toHaveBeenCalled()
        } finally {
          await db.delete(users).where(eq(users.id, STRANGER))
        }
      })
    })
  })
})

describe('#733: a full list never deletes a row the person moved', () => {
  const MS_PER_DAY = 86_400_000
  /** Long after the dentist: Google's full list, from FIRST_SYNC_PAST_DAYS back, no longer holds it. */
  const LONG_AFTER = new Date(DENTIST_START.getTime() + (FIRST_SYNC_PAST_DAYS + 5) * MS_PER_DAY)
  const MOVED_TO = new Date(LONG_AFTER.getTime() + MS_PER_DAY)
  const withoutDentist = FIRST.filter((item) => item.id !== 'dentist0001')

  for (const [label, prepare] of [
    [
      'the iCalUID backfill’s forced list',
      async () => {
        // Links written before #377: the open-ended gym series asks for the backfill list.
        await db.update(googleEventLinks).set({ icalUid: null })
        read.listGoogleEvents.mockResolvedValueOnce(listed(withoutDentist, TOKEN_2))
      },
    ],
    [
      'a 410 resync',
      async () => {
        read.listGoogleEvents
          .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
          .mockResolvedValueOnce(listed(withoutDentist, TOKEN_2))
      },
    ],
  ] as const) {
    it(`keeps a row moved forward whose Google item is older than the window, across ${label}`, async () => {
      await firstSync()
      const link = (await linkOf('dentist0001'))!
      // The person moves the imported row forward, after the sync wrote it.
      await db
        .update(events)
        .set({
          startAt: MOVED_TO,
          endAt: new Date(MOVED_TO.getTime() + 30 * 60_000),
          updatedAt: LATER,
        })
        .where(eq(events.id, link.eventId!))
      await prepare()

      expect(await syncGoogleCalendar(OWNER, CAL, LONG_AFTER)).toMatchObject({ kind: 'synced' })

      expect(read.listGoogleEvents).toHaveBeenLastCalledWith(OWNER, {
        calendarId: CAL,
        syncToken: null,
        now: LONG_AFTER,
      })
      expect(await eventById(link.eventId)).toMatchObject({ startAt: MOVED_TO })
      expect(await linkOf('dentist0001')).toMatchObject({ state: 'active', eventId: link.eventId })
    })
  }

  it('never deletes a row the person moves while the run is in flight (review 6 m4)', async () => {
    await firstSync()
    const link = (await linkOf('dentist0001'))!
    const movedTo = new Date(DENTIST_START.getTime() + MS_PER_DAY)
    // A 410 resync whose full list no longer holds the dentist: the plan retires it.
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed(withoutDentist, TOKEN_2))
    // After the state read, just before the batch: the person moves the row.
    const moved = justBefore('with "guard"', () =>
      db
        .update(events)
        .set({ startAt: movedTo, updatedAt: new Date(LATER.getTime() + 60_000) })
        .where(eq(events.id, link.eventId!)),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(moved()).toBe(true)
    expect(await eventById(link.eventId)).toMatchObject({ startAt: movedTo })
  })

  it('never rewrites a row the person edits while the run is in flight (#777)', async () => {
    await firstSync()
    const link = (await linkOf('dentist0001'))!
    const movedTo = new Date(DENTIST_START.getTime() + MS_PER_DAY)
    // A delta that changes the dentist in Google: the plan rewrites its row.
    const edited = INCREMENTAL.find((item) => item.id === 'dentist0001')!
    read.listGoogleEvents.mockResolvedValueOnce(listed([edited], TOKEN_2))
    // After the state read, just before the batch: the person moves the row.
    const moved = justBefore('with "guard"', () =>
      db
        .update(events)
        .set({ startAt: movedTo, updatedAt: new Date(LATER.getTime() + 60_000) })
        .where(eq(events.id, link.eventId!)),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(moved()).toBe(true)
    expect(await eventById(link.eventId)).toMatchObject({ startAt: movedTo })
  })
})

describe('#377 deselect moves the link', () => {
  const THIRD_CAL = 'family@example.com'
  const DENTIST = FIRST.find((item) => item.id === 'dentist0001')!
  const GYM_UID = FIRST.find((item) => item.id === 'gym0001')!.iCalUID!
  const TEAM_UID = FIRST.find((item) => item.id === 'teamsync0001')!.iCalUID!
  const CANCEL_ID = 'gym0001_20270111T120000Z'
  /** The fixture as Google lists it with every child carrying its series' iCalUID. */
  const WITH_UIDS: GoogleEvent[] = FIRST.map((item) =>
    item.recurringEventId === 'gym0001' ? { ...item, iCalUID: GYM_UID } : item,
  )
  const TEAM_WITH_UID = TEAM_INSTANCES.map((item) => ({ ...item, iCalUID: TEAM_UID }))
  /** Past the deselect by more than ADOPT_SETTLE_MS: a cursor read passes its release. */
  const MOVE_AT = new Date(LATER.getTime() + HOUR_MS)
  const AFTER = new Date(MOVE_AT.getTime() + HOUR_MS)
  /** The batch's move of a donor link (sync.ts): it opens with its guarded UPDATE. */
  const MOVE = 'with "moved"'
  /** An edit the person makes in Cybond after the first sync and before the deselect. */
  const EDITED_AT = new Date(NOW.getTime() + 60_000)

  /** Answers an iCalUID lookup (#377 adoption) from `items`, as Google's list by iCalUID. */
  const lookups = (items: readonly GoogleEvent[]) =>
    read.listGoogleEventsByUid.mockImplementation(
      async (_userId: string, args: { iCalUID: string }) =>
        items.filter((item) => item.iCalUID === args.iCalUID),
    )

  /** The first calendar's first sync of `items`, then, with `second`, the second's empty one. */
  const setUp = async (items: readonly GoogleEvent[] = WITH_UIDS, second = true) => {
    read.listGoogleInstances.mockImplementation(
      async (_userId: string, args: { eventId: string }) =>
        args.eventId === 'teamsync0001' ? TEAM_WITH_UID : [],
    )
    read.listGoogleEvents.mockResolvedValueOnce(listed(items, TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
    if (!second) return
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)).toMatchObject({ kind: 'synced' })
  }

  /** A delta run of `calendarId` at `at`: its list is empty, its lookups find the copies. */
  const deltaRun = async (calendarId: string, at: Date) => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
    return syncGoogleCalendar(OWNER, calendarId, at)
  }

  const linksIn = async (calendarId: string) =>
    db
      .select()
      .from(googleEventLinks)
      .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.calendarId, calendarId)))

  afterEach(() => {
    read.listGoogleEventsByUid.mockReset()
    read.listGoogleEventsByUid.mockResolvedValue([])
  })

  it('same Google id: the row and the link keep their ids, and the link is now the second calendar’s', async () => {
    await setUp([DENTIST])
    const before = (await linkOf('dentist0001'))!
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    expect(await linkOf('dentist0001')).toMatchObject({
      state: 'detached',
      etag: DESELECTED_ETAG,
      releasedAt: LATER,
    })
    lookups([DENTIST])

    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect(lookedUp()).toEqual([DENTIST.iCalUID])
    expect(await linkOf('dentist0001')).toBeUndefined()
    expect(await linkOf('dentist0001', OTHER_CAL)).toMatchObject({
      id: before.id,
      eventId: before.eventId,
      state: 'active',
      etag: DENTIST.etag,
      releasedAt: null,
    })
    expect(await counts()).toEqual(total)
  })

  it('a different Google id with the same iCalUID moves through the cursor on a delta run, and the row takes its copy', async () => {
    await setUp([DENTIST])
    const before = (await linkOf('dentist0001'))!
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    lookups([{ ...DENTIST, id: 'dentist-b', etag: '"b1"', summary: 'Dentist (moved)' }])

    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({
      id: before.id,
      eventId: before.eventId,
      state: 'active',
    })
    expect(await eventById(before.eventId)).toMatchObject({ title: 'Dentist (moved)' })
    expect(await counts()).toEqual(total)
  })

  it('the second calendar’s first full list moves it through the donor read', async () => {
    await setUp([DENTIST], false)
    const before = (await linkOf('dentist0001'))!
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ ...DENTIST, id: 'dentist-b', etag: '"b1"' }], TOKEN_1),
    )

    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({
      id: before.id,
      eventId: before.eventId,
      state: 'active',
    })
    expect(await counts()).toEqual(total)
  })

  it('a series moves with its override and its cancelled slot', async () => {
    const gym = WITH_UIDS.filter(
      (item) => item.id === 'gym0001' || item.recurringEventId === 'gym0001',
    )
    await setUp(gym)
    const before = await linksIn(CAL)
    expect(before.map((link) => link.kind).sort()).toEqual(['cancelled', 'override', 'series'])
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    lookups(gym)

    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect(await linksIn(CAL)).toEqual([])
    for (const link of before) {
      expect(await linkOf(link.googleEventId, OTHER_CAL)).toMatchObject({
        id: link.id,
        kind: link.kind,
        eventId: link.eventId,
        seriesId: link.seriesId,
        releasedAt: null,
      })
    }
    expect(await linkOf(CANCEL_ID, OTHER_CAL)).toMatchObject({ kind: 'cancelled' })
    expect(await counts()).toEqual(total)
  })

  it('a series Google left unchanged moves whole: its Cybond title and an edited occurrence stay, on later runs too (#909)', async () => {
    const gym = WITH_UIDS.filter(
      (item) => item.id === 'gym0001' || item.recurringEventId === 'gym0001',
    )
    await setUp(gym)
    const seriesId = (await linkOf('gym0001'))!.seriesId!
    // In Cybond: the series renamed, and one loose occurrence edited in place.
    const OCCURRENCE_START = new Date('2027-01-06T12:00:00Z')
    const OCCURRENCE_END = new Date('2027-01-06T13:30:00Z')
    const occurrences = await eventsOf()
    const occurrence = occurrences.find(
      (row) => row.seriesId === seriesId && row.startAt?.getTime() === OCCURRENCE_START.getTime(),
    )!
    await db
      .update(eventSeries)
      .set({ title: 'Gym (mine)', updatedAt: EDITED_AT })
      .where(eq(eventSeries.id, seriesId))
    await db
      .update(events)
      .set({ title: 'Gym (mine)', endAt: OCCURRENCE_END, updatedAt: EDITED_AT })
      .where(eq(events.id, occurrence.id))
    const kept = async () => ({
      series: await eventSeriesById(seriesId),
      occurrence: await eventById(occurrence.id),
      rows: (await eventsOf()).map((row) => row.id).sort(),
    })
    const before = await kept()
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    lookups(gym)

    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect(await linkOf('gym0001', OTHER_CAL)).toMatchObject({
      kind: 'series',
      state: 'active',
      seriesId,
      releasedAt: null,
    })
    expect(await kept()).toEqual(before)
    expect(before.series).toMatchObject({ title: 'Gym (mine)' })
    expect(before.occurrence).toMatchObject({ title: 'Gym (mine)', endAt: OCCURRENCE_END })
    expect(await counts()).toEqual(total)

    // A later run listing the same items changes nothing either.
    read.listGoogleEvents.mockResolvedValueOnce(listed(gym, 'token-3'))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, AFTER)).toMatchObject({ kind: 'synced' })
    expect(await kept()).toEqual(before)
    expect(await counts()).toEqual(total)
  })

  it('a fallback master moves with its instances', async () => {
    const team = WITH_UIDS.filter((item) => item.id === 'teamsync0001')
    await setUp(team)
    const before = await linksIn(CAL)
    expect(before.map((link) => link.kind).sort()).toEqual(['fallback', 'instance'])
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    lookups(team)

    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect(await linksIn(CAL)).toEqual([])
    for (const link of before) {
      expect(await linkOf(link.googleEventId, OTHER_CAL)).toMatchObject({
        id: link.id,
        kind: link.kind,
        eventId: link.eventId,
        state: 'active',
      })
    }
    expect(await counts()).toEqual(total)
  })

  it('a fallback master that maps in the second calendar adopts its rows there, and a reselect adds none (#773)', async () => {
    const team = WITH_UIDS.find((item) => item.id === 'teamsync0001')!
    const MOVED_ID = 'teamsync0001_20270126T150000Z'
    /** An instance the second calendar's rule excludes (an EXDATE). */
    const OFF_RULE_ID = 'teamsync0001_20270209T150000Z'
    const instances: GoogleEvent[] = [
      ...TEAM_WITH_UID,
      {
        ...TEAM_WITH_UID[0]!,
        id: MOVED_ID,
        originalStartTime: { dateTime: '2027-01-26T10:00:00-05:00' },
        start: { dateTime: '2027-01-26T10:00:00-05:00' },
        end: { dateTime: '2027-01-26T10:30:00-05:00' },
      },
      {
        ...TEAM_WITH_UID[0]!,
        id: OFF_RULE_ID,
        originalStartTime: { dateTime: '2027-02-09T10:00:00-05:00' },
        start: { dateTime: '2027-02-09T10:00:00-05:00' },
        end: { dateTime: '2027-02-09T10:30:00-05:00' },
      },
    ]
    read.listGoogleInstances.mockImplementation(
      async (_userId: string, args: { eventId: string }) =>
        args.eventId === 'teamsync0001' ? instances : [],
    )
    read.listGoogleEvents.mockResolvedValueOnce(listed([team], TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)).toMatchObject({ kind: 'synced' })
    expect((await linksIn(CAL)).map((link) => link.kind).sort()).toEqual([
      'fallback',
      'instance',
      'instance',
      'instance',
    ])
    // The person's data: a check-in on one row, the others moved later that day,
    // the off-rule one renamed too.
    const checkedIn = (await eventById((await linkOf(TEAM_INSTANCE_ID))!.eventId))!
    const movedRow = (await eventById((await linkOf(MOVED_ID))!.eventId))!
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checkedIn.id,
      seriesId: null,
      occurredAt: checkedIn.startAt!,
      results: [],
    })
    const MOVED_START = new Date('2027-01-26T17:00:00Z')
    await db
      .update(events)
      .set({
        startAt: MOVED_START,
        endAt: new Date(MOVED_START.getTime() + HOUR_MS / 2),
        updatedAt: EDITED_AT,
      })
      .where(eq(events.id, movedRow.id))
    const offRule = (await eventById((await linkOf(OFF_RULE_ID))!.eventId))!
    const OFF_RULE_START = new Date('2027-02-09T18:00:00Z')
    await db
      .update(events)
      .set({
        title: 'Planning (mine)',
        startAt: OFF_RULE_START,
        endAt: new Date(OFF_RULE_START.getTime() + HOUR_MS / 2),
        updatedAt: EDITED_AT,
      })
      .where(eq(events.id, offRule.id))
    await setImportCalendarSelected(OWNER, CAL, false, LATER)

    // The second calendar holds the meeting under its own id, now weekly, so it maps.
    const weekly: GoogleEvent = {
      ...team,
      id: 'team-b',
      etag: '"b1"',
      recurrence: ['EXDATE;TZID=America/New_York:20270209T100000', 'RRULE:FREQ=WEEKLY;BYDAY=TU'],
    }
    read.listGoogleEvents
      .mockResolvedValueOnce(listed([weekly], TOKEN_2))
      .mockResolvedValueOnce(listed([weekly], 'token-full'))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, MOVE_AT)).toMatchObject({
      kind: 'synced',
    })

    const noDuplicates = async (seriesId: string) => {
      const rows = (await eventsOf()).filter((row) => row.title.startsWith('Team sync'))
      const starts = rows.map((row) => row.startAt!.toISOString())
      expect(new Set(starts).size).toBe(starts.length)
      expect(rows.every((row) => row.seriesId === seriesId)).toBe(true)
      expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([checkedIn.id, movedRow.id]))
    }
    const series = (await linkOf('team-b', OTHER_CAL))!
    expect(series).toMatchObject({ kind: 'series', state: 'active' })
    await noDuplicates(series.seriesId!)
    expect(await eventById(movedRow.id)).toMatchObject({ startAt: MOVED_START })
    // The slot the moved row left stays empty, as Google shows the meeting moved.
    const slot = new Date('2027-01-26T15:00:00Z').getTime()
    expect((await eventsOf()).filter((row) => row.startAt?.getTime() === slot)).toEqual([])
    expect(await db.select().from(checkIns).where(eq(checkIns.eventId, checkedIn.id))).toHaveLength(
      1,
    )
    // Every link moved: the untouched row is a plain occurrence, the moved one an override.
    expect(await linksIn(CAL)).toEqual([])
    expect(await linkOf('team-b_20270112T150000Z', OTHER_CAL)).toBeUndefined()
    expect(await linkOf('team-b_20270126T150000Z', OTHER_CAL)).toMatchObject({
      kind: 'override',
      state: 'active',
      eventId: movedRow.id,
    })
    // The off-rule row the person moved and renamed stays, as theirs: its link
    // detached, the slot Google excludes left empty.
    expect(await eventById(offRule.id)).toMatchObject({
      title: 'Planning (mine)',
      startAt: OFF_RULE_START,
      seriesId: null,
    })
    expect(await linkOf('team-b_20270209T150000Z', OTHER_CAL)).toMatchObject({
      kind: 'instance',
      state: 'detached',
      eventId: offRule.id,
    })
    const excluded = new Date('2027-02-09T15:00:00Z').getTime()
    expect((await eventsOf()).filter((row) => row.startAt?.getTime() === excluded)).toEqual([])

    // A reselect lists the first calendar's copy: the second calendar owns it.
    await setImportCalendarSelected(OWNER, CAL, true, AFTER)
    const total = await counts()
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ ...weekly, id: 'teamsync0001' }], 'token-3'),
    )
    expect(await syncGoogleCalendar(OWNER, CAL, AFTER)).toMatchObject({ kind: 'synced' })
    expect(await counts()).toEqual(total)
    await noDuplicates(series.seriesId!)
    expect(await db.select().from(checkIns).where(eq(checkIns.eventId, checkedIn.id))).toHaveLength(
      1,
    )
    expect(await eventById(offRule.id)).toMatchObject({ title: 'Planning (mine)' })
  })

  it('an off-rule donor row the person moved onto a rule slot gets no twin there (#904)', async () => {
    const team = WITH_UIDS.find((item) => item.id === 'teamsync0001')!
    /** An instance the second calendar's rule excludes (an EXDATE). */
    const OFF_RULE_ID = 'teamsync0001_20270209T150000Z'
    read.listGoogleInstances.mockImplementation(
      async (_userId: string, args: { eventId: string }) =>
        args.eventId === 'teamsync0001'
          ? [
              ...TEAM_WITH_UID,
              {
                ...TEAM_WITH_UID[0]!,
                id: OFF_RULE_ID,
                originalStartTime: { dateTime: '2027-02-09T10:00:00-05:00' },
                start: { dateTime: '2027-02-09T10:00:00-05:00' },
                end: { dateTime: '2027-02-09T10:30:00-05:00' },
              },
            ]
          : [],
    )
    read.listGoogleEvents.mockResolvedValueOnce(listed([team], TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)).toMatchObject({ kind: 'synced' })
    // The person moves the off-rule row a week on, onto a Tuesday the weekly rule holds:
    // an edit, so the move keeps the row (#901).
    const offRule = (await eventById((await linkOf(OFF_RULE_ID))!.eventId))!
    const ON_RULE = new Date('2027-02-16T15:00:00Z')
    await db
      .update(events)
      .set({
        startAt: ON_RULE,
        endAt: new Date(ON_RULE.getTime() + HOUR_MS / 2),
        updatedAt: EDITED_AT,
      })
      .where(eq(events.id, offRule.id))
    await setImportCalendarSelected(OWNER, CAL, false, LATER)

    const weekly: GoogleEvent = {
      ...team,
      id: 'team-b',
      etag: '"b1"',
      recurrence: ['EXDATE;TZID=America/New_York:20270209T100000', 'RRULE:FREQ=WEEKLY;BYDAY=TU'],
    }
    read.listGoogleEvents
      .mockResolvedValueOnce(listed([weekly], TOKEN_2))
      .mockResolvedValueOnce(listed([weekly], 'token-full'))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, MOVE_AT)).toMatchObject({
      kind: 'synced',
    })

    expect(await linkOf('team-b', OTHER_CAL)).toMatchObject({ kind: 'series', state: 'active' })
    expect(await linkOf('team-b_20270209T150000Z', OTHER_CAL)).toMatchObject({
      kind: 'instance',
      state: 'detached',
      eventId: offRule.id,
    })
    const rows = (await eventsOf()).filter((row) => row.title.startsWith('Team sync'))
    expect(rows.filter((row) => row.startAt?.getTime() === ON_RULE.getTime())).toEqual([
      expect.objectContaining({ id: offRule.id, seriesId: null }),
    ])
    const starts = rows.map((row) => row.startAt!.toISOString())
    expect(new Set(starts).size).toBe(starts.length)
  })

  it('keeps the person’s in-place edits to donor rows through deselect, remap and reselect (#901)', async () => {
    const team = WITH_UIDS.find((item) => item.id === 'teamsync0001')!
    const RESIZED_ID = 'teamsync0001_20270119T150000Z'
    const instances: GoogleEvent[] = [
      ...TEAM_WITH_UID,
      {
        ...TEAM_WITH_UID[0]!,
        id: RESIZED_ID,
        originalStartTime: { dateTime: '2027-01-19T10:00:00-05:00' },
        start: { dateTime: '2027-01-19T10:00:00-05:00' },
        end: { dateTime: '2027-01-19T10:30:00-05:00' },
      },
    ]
    read.listGoogleInstances.mockImplementation(
      async (_userId: string, args: { eventId: string }) =>
        args.eventId === 'teamsync0001' ? instances : [],
    )
    read.listGoogleEvents.mockResolvedValueOnce(listed([team, DENTIST], TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)).toMatchObject({ kind: 'synced' })

    // In Cybond, in place: one instance retitled, one made an hour long, and
    // the one-off moved a day later.
    const retitled = (await linkOf(TEAM_INSTANCE_ID))!.eventId!
    const resized = (await linkOf(RESIZED_ID))!.eventId!
    const dentist = (await linkOf('dentist0001'))!.eventId!
    const RESIZED_END = new Date('2027-01-19T16:00:00Z')
    const DENTIST_MOVED = new Date(DENTIST_START.getTime() + 24 * HOUR_MS)
    await db
      .update(events)
      .set({ title: 'Team sync (mine)', updatedAt: EDITED_AT })
      .where(eq(events.id, retitled))
    await db
      .update(events)
      .set({ endAt: RESIZED_END, updatedAt: EDITED_AT })
      .where(eq(events.id, resized))
    await db
      .update(events)
      .set({
        startAt: DENTIST_MOVED,
        endAt: new Date(DENTIST_MOVED.getTime() + HOUR_MS / 2),
        updatedAt: EDITED_AT,
      })
      .where(eq(events.id, dentist))
    const edited = async () => ({
      retitled: await eventById(retitled),
      resized: await eventById(resized),
      dentist: await eventById(dentist),
    })
    const before = await edited()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)

    // The second calendar holds both under its own ids; the meeting is weekly there, so it maps.
    const weekly: GoogleEvent = {
      ...team,
      id: 'team-b',
      etag: '"b1"',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU'],
    }
    const copy: GoogleEvent = { ...DENTIST, id: 'dentist-b', etag: '"b2"' }
    read.listGoogleEvents
      .mockResolvedValueOnce(listed([weekly, copy], TOKEN_2))
      .mockResolvedValueOnce(listed([weekly, copy], 'token-full'))
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, MOVE_AT)).toMatchObject({
      kind: 'synced',
    })

    const series = (await linkOf('team-b', OTHER_CAL))!
    expect(series).toMatchObject({ kind: 'series', state: 'active' })
    const after = await edited()
    expect(after.retitled).toMatchObject({
      title: 'Team sync (mine)',
      startAt: before.retitled!.startAt,
      endAt: before.retitled!.endAt,
      seriesId: series.seriesId,
    })
    expect(after.resized).toMatchObject({
      title: 'Team sync',
      endAt: RESIZED_END,
      seriesId: series.seriesId,
    })
    expect(after.dentist).toMatchObject({ startAt: DENTIST_MOVED, title: before.dentist!.title })
    // The edited instances are the new series' overrides; the moved one-off's
    // link moved here active with this calendar's etag, as an own edited row's
    // is, so neither calendar imports it again.
    for (const [id, eventId] of [
      ['team-b_20270112T150000Z', retitled],
      ['team-b_20270119T150000Z', resized],
    ] as const) {
      expect(await linkOf(id, OTHER_CAL)).toMatchObject({
        kind: 'override',
        state: 'active',
        eventId,
      })
    }
    expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({
      kind: 'event',
      state: 'active',
      etag: '"b2"',
      eventId: dentist,
      releasedAt: null,
    })
    expect(await linksIn(CAL)).toEqual([])

    // A reselect lists the first calendar's copies: the edits survive, nothing is added.
    await setImportCalendarSelected(OWNER, CAL, true, AFTER)
    const total = await counts()
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ ...weekly, id: 'teamsync0001' }, DENTIST], 'token-3'),
    )
    expect(await syncGoogleCalendar(OWNER, CAL, AFTER)).toMatchObject({ kind: 'synced' })
    expect(await counts()).toEqual(total)
    expect(await edited()).toEqual(after)
    expect((await collapseDuplicates(OWNER))!.groups).toEqual([])
  })

  it('an edited donor one-off keeps its edit through the move, then goes with a Google cancel as an own row does (#901)', async () => {
    await setUp([DENTIST])
    const row = (await linkOf('dentist0001'))!.eventId!
    const DENTIST_MOVED = new Date(DENTIST_START.getTime() + 24 * HOUR_MS)
    await db
      .update(events)
      .set({
        startAt: DENTIST_MOVED,
        endAt: new Date(DENTIST_MOVED.getTime() + HOUR_MS / 2),
        updatedAt: EDITED_AT,
      })
      .where(eq(events.id, row))
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    lookups([{ ...DENTIST, id: 'dentist-b', etag: '"b1"', summary: 'Dentist (moved)' }])

    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect(await eventById(row)).toMatchObject({ title: 'Dentist', startAt: DENTIST_MOVED })
    expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({
      kind: 'event',
      state: 'active',
      etag: '"b1"',
      eventId: row,
      releasedAt: null,
    })

    // Google cancels it: the row goes, as this calendar's own edited row would.
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ id: 'dentist-b', etag: '"b2"', status: 'cancelled' }], 'token-3'),
    )
    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, AFTER)).toMatchObject({ kind: 'synced' })
    expect(await eventById(row)).toBeUndefined()
    expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({
      state: 'suppressed',
      eventId: null,
    })
  })

  describe('an edited row’s mark outlives the move (#908)', () => {
    /** The start the person gave the row in Cybond, a day after Google's. */
    const DENTIST_MOVED = new Date(DENTIST_START.getTime() + 24 * HOUR_MS)
    const COPY: GoogleEvent = { ...DENTIST, id: 'dentist-b', etag: '"b1"' }

    /** The dentist, moved in Cybond when `edit`, then moved to the second calendar. */
    const moveDentist = async ({ edit = true, legacy = false } = {}) => {
      await setUp([DENTIST])
      const row = (await linkOf('dentist0001'))!.eventId!
      if (edit) {
        await db
          .update(events)
          .set({
            startAt: DENTIST_MOVED,
            endAt: new Date(DENTIST_MOVED.getTime() + HOUR_MS / 2),
            updatedAt: EDITED_AT,
          })
          .where(eq(events.id, row))
      }
      await setImportCalendarSelected(OWNER, CAL, false, LATER)
      // As a deselect before #901 stamped it: `updated_at` with `released_at`.
      if (legacy) await db.update(googleEventLinks).set({ updatedAt: LATER })
      lookups([COPY])
      expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })
      expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({ state: 'active', eventId: row })
      return row
    }

    /** The second calendar's 410 resync, whose full list does not hold the dentist. */
    const resyncWithout = async () => {
      read.listGoogleEvents
        .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
        .mockResolvedValueOnce(listed([], 'token-full'))
      expect(await syncGoogleCalendar(OWNER, OTHER_CAL, AFTER)).toMatchObject({ kind: 'synced' })
    }

    for (const legacy of [false, true]) {
      it(`a full list without its item keeps the row${legacy ? ', a legacy release’s too' : ''}`, async () => {
        const row = await moveDentist({ legacy })
        await resyncWithout()
        expect(await eventById(row)).toMatchObject({ startAt: DENTIST_MOVED })
        expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({
          state: 'active',
          eventId: row,
        })
      })
    }

    it('a full list without the item of an unedited moved row deletes it', async () => {
      const row = await moveDentist({ edit: false })
      await resyncWithout()
      expect(await eventById(row)).toBeUndefined()
    })

    it('a second deselect and move leave the row as the person has it', async () => {
      const row = await moveDentist()
      await setImportCalendarSelected(OWNER, OTHER_CAL, false, AFTER)
      await addCalendar(THIRD_CAL)
      read.listGoogleEvents.mockResolvedValueOnce(listed([{ ...COPY, id: 'dentist-c' }], TOKEN_1))
      const third = new Date(AFTER.getTime() + HOUR_MS)
      expect(await syncGoogleCalendar(OWNER, THIRD_CAL, third)).toMatchObject({ kind: 'synced' })
      expect(await linkOf('dentist-c', THIRD_CAL)).toMatchObject({ state: 'active', eventId: row })
      expect(await eventById(row)).toMatchObject({ startAt: DENTIST_MOVED })
    })

    it('a row deleted in Cybond while the move is in flight fails nothing', async () => {
      await setUp([DENTIST])
      const row = (await linkOf('dentist0001'))!.eventId!
      await db.update(events).set({ updatedAt: EDITED_AT }).where(eq(events.id, row))
      await setImportCalendarSelected(OWNER, CAL, false, LATER)
      lookups([COPY])
      const deleted = justBefore('with "guard"', () => db.delete(events).where(eq(events.id, row)))
      expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })
      expect(deleted()).toBe(true)
      expect(await linkOf('dentist-b', OTHER_CAL)).toMatchObject({
        state: 'suppressed',
        eventId: null,
      })
    })
  })

  describe('an off-rule donor instance when its fallback master maps in the second calendar', () => {
    /** An instance the second calendar's rule excludes (an EXDATE). */
    const OFF_RULE_ID = 'teamsync0001_20270209T150000Z'
    const OFF_RULE_HERE = 'team-b_20270209T150000Z'

    /**
     * The first calendar imports the fallback master with the off-rule
     * instance, `edit` runs, the calendar is deselected, and the second
     * calendar lists the meeting weekly with that date excluded, so it maps.
     * `legacy`: the release is stamped as a deselect before #901 stamped it,
     * `updated_at` set with `released_at`. The off-rule row's id.
     */
    const moveOffRule = async (edit: (id: string) => Promise<void>, legacy = false) => {
      const team = WITH_UIDS.find((item) => item.id === 'teamsync0001')!
      const instances: GoogleEvent[] = [
        ...TEAM_WITH_UID,
        {
          ...TEAM_WITH_UID[0]!,
          id: OFF_RULE_ID,
          originalStartTime: { dateTime: '2027-02-09T10:00:00-05:00' },
          start: { dateTime: '2027-02-09T10:00:00-05:00' },
          end: { dateTime: '2027-02-09T10:30:00-05:00' },
        },
      ]
      read.listGoogleInstances.mockImplementation(
        async (_userId: string, args: { eventId: string }) =>
          args.eventId === 'teamsync0001' ? instances : [],
      )
      read.listGoogleEvents.mockResolvedValueOnce(listed([team], TOKEN_1))
      expect(await syncGoogleCalendar(OWNER, CAL, NOW)).toMatchObject({ kind: 'synced' })
      await addCalendar(OTHER_CAL)
      read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
      expect(await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)).toMatchObject({ kind: 'synced' })
      const offRule = (await linkOf(OFF_RULE_ID))!.eventId!
      await edit(offRule)
      await setImportCalendarSelected(OWNER, CAL, false, LATER)
      if (legacy) {
        await db
          .update(googleEventLinks)
          .set({ updatedAt: LATER })
          .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.calendarId, CAL)))
      }
      const weekly: GoogleEvent = {
        ...team,
        id: 'team-b',
        etag: '"b1"',
        recurrence: ['EXDATE;TZID=America/New_York:20270209T100000', 'RRULE:FREQ=WEEKLY;BYDAY=TU'],
      }
      read.listGoogleEvents
        .mockResolvedValueOnce(listed([weekly], TOKEN_2))
        .mockResolvedValueOnce(listed([weekly], 'token-full'))
      expect(await syncGoogleCalendar(OWNER, OTHER_CAL, MOVE_AT)).toMatchObject({
        kind: 'synced',
      })
      expect(await linkOf('team-b', OTHER_CAL)).toMatchObject({ kind: 'series', state: 'active' })
      return offRule
    }

    it('deletes one the person left, as an own off-rule row goes (the #900 stopgap is gone)', async () => {
      const offRule = await moveOffRule(async () => {})

      expect(await eventById(offRule)).toBeUndefined()
      expect(await linkOf(OFF_RULE_HERE, OTHER_CAL)).toMatchObject({
        kind: 'instance',
        state: 'suppressed',
        eventId: null,
      })
      expect((await linkOf(OFF_RULE_HERE, OTHER_CAL))!.releasedAt).toEqual(MOVE_AT)
      const excluded = new Date('2027-02-09T15:00:00Z').getTime()
      expect((await eventsOf()).filter((row) => row.startAt?.getTime() === excluded)).toEqual([])
    })

    it('keeps one whose link a deselect before #901 released: its edit can no longer be told', async () => {
      // Retitled in Cybond before the deselect; the old release then stamped
      // the link's `updated_at` past the row's.
      const offRule = await moveOffRule(async (id) => {
        await db
          .update(events)
          .set({ title: 'Planning (mine)', updatedAt: EDITED_AT })
          .where(eq(events.id, id))
      }, true)

      expect(await eventById(offRule)).toMatchObject({ title: 'Planning (mine)', seriesId: null })
      expect(await linkOf(OFF_RULE_HERE, OTHER_CAL)).toMatchObject({
        kind: 'instance',
        state: 'detached',
        eventId: offRule,
      })
    })
  })

  it('never rewrites a fixed or a completed row: its link moves and is detached, owning it', async () => {
    const report = WITH_UIDS.find((item) => item.id === 'cybondinsert0001')!
    await setUp([DENTIST, report])
    const dentist = (await linkOf('dentist0001'))!
    const insert = (await linkOf('cybondinsert0001'))!
    await db.update(events).set({ fixed: true }).where(eq(events.id, dentist.eventId!))
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, insert.eventId!))
    const kept = [await eventById(dentist.eventId), await eventById(insert.eventId)]
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    const later = { dateTime: '2027-01-08T20:30:00Z' }
    lookups([
      { ...DENTIST, etag: '"b1"', summary: 'Moved dentist', start: later, end: later },
      { ...report, etag: '"b2"', summary: 'Moved report' },
    ])

    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect([await eventById(dentist.eventId), await eventById(insert.eventId)]).toEqual(kept)
    for (const link of [dentist, insert]) {
      expect(await linkOf(link.googleEventId, OTHER_CAL)).toMatchObject({
        id: link.id,
        eventId: link.eventId,
        state: 'detached',
        releasedAt: null,
      })
    }
    expect(await counts()).toEqual(total)
  })

  it('never takes over a meeting deleted in Cybond in the deselected calendar', async () => {
    await setUp([DENTIST], false)
    const link = (await linkOf('dentist0001'))!
    await db.delete(events).where(eq(events.id, link.eventId!))
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    expect(await linkOf('dentist0001')).toMatchObject({ releasedAt: null })
    await addCalendar(OTHER_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed([{ ...DENTIST, id: 'dentist-b' }], TOKEN_1))

    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect(await linkOf('dentist-b', OTHER_CAL)).toBeUndefined()
    expect((await eventsOf()).filter((row) => row.title === 'Dentist')).toEqual([])
  })

  it('a reselect before the second calendar runs: nothing moves, and the link owns again', async () => {
    await setUp([DENTIST])
    const before = (await linkOf('dentist0001'))!
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    await setImportCalendarSelected(OWNER, CAL, true, LATER)
    lookups([{ ...DENTIST, id: 'dentist-b' }])

    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })

    expect(lookedUp()).toEqual([])
    expect(await linksIn(OTHER_CAL)).toEqual([])
    expect(await linkOf('dentist0001')).toMatchObject({
      id: before.id,
      state: 'detached',
      etag: DESELECTED_ETAG,
      releasedAt: null,
    })
    expect(await counts()).toEqual(total)
  })

  it('deselect, move, reselect: the second calendar keeps every link, no row is created or lost, and the collapse finds no duplicate', async () => {
    await setUp()
    const before = await linksIn(CAL)
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    lookups(WITH_UIDS)

    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })
    expect(await counts()).toEqual(total)
    const moved = await linksIn(OTHER_CAL)
    expect(moved.map((link) => link.id).sort()).toEqual(before.map((link) => link.id).sort())
    expect((await collapseDuplicates(OWNER))!.groups).toEqual([])

    // The reselect's full list finds every meeting the second calendar holds now.
    await setImportCalendarSelected(OWNER, CAL, true, AFTER)
    read.listGoogleEvents.mockResolvedValueOnce(listed(WITH_UIDS, 'token-3'))
    expect(await syncGoogleCalendar(OWNER, CAL, AFTER)).toMatchObject({ kind: 'synced' })
    expect(read.listGoogleEvents.mock.calls.at(-1)![1]).toMatchObject({ syncToken: null })

    expect(await counts()).toEqual(total)
    expect(await linksIn(CAL)).toEqual([])
    expect((await linksIn(OTHER_CAL)).map((link) => link.id).sort()).toEqual(
      moved.map((link) => link.id).sort(),
    )
    expect((await collapseDuplicates(OWNER))!.groups).toEqual([])
  })

  it('a reselect unreleases the links no calendar moved and leaves the one another already moved (#751)', async () => {
    const conference = WITH_UIDS.find((item) => item.id === 'conference0001')!
    await setUp([DENTIST, conference])
    const dentist = (await linkOf('dentist0001'))!
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    expect(await linksIn(CAL)).toHaveLength(2)
    lookups([DENTIST])
    expect(await deltaRun(OTHER_CAL, MOVE_AT)).toMatchObject({ kind: 'synced' })
    expect(await linkOf('dentist0001', OTHER_CAL)).toMatchObject({ id: dentist.id })

    await setImportCalendarSelected(OWNER, CAL, true, AFTER)

    // The unmoved link owns its meeting again; the moved one stays with the second calendar.
    expect(await linksIn(CAL)).toEqual([
      expect.objectContaining({
        googleEventId: 'conference0001',
        state: 'detached',
        etag: DESELECTED_ETAG,
        releasedAt: null,
      }),
    ])
    expect(await linkOf('dentist0001', OTHER_CAL)).toMatchObject({
      id: dentist.id,
      state: 'active',
      releasedAt: null,
    })
    expect(await counts()).toEqual(total)
  })

  it('two calendars race for one link: one moves it, the other rolls back as lost-lease', async () => {
    await setUp([DENTIST])
    await addCalendar(THIRD_CAL)
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
    await syncGoogleCalendar(OWNER, THIRD_CAL, NOW)
    const before = (await linkOf('dentist0001'))!
    const total = await counts()
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    read.listGoogleEventsByUid.mockImplementation(
      async (_userId: string, args: { calendarId: string }) => [
        { ...DENTIST, id: args.calendarId === OTHER_CAL ? 'dentist-b' : 'dentist-c' },
      ],
    )
    // Between the second calendar's reads and its batch, the third moves the link.
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
    const raced = justBefore(MOVE, async () => {
      read.listGoogleEvents.mockResolvedValueOnce(listed([], 'token-c'))
      expect(await syncGoogleCalendar(OWNER, THIRD_CAL, MOVE_AT)).toMatchObject({
        kind: 'synced',
      })
    })

    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, MOVE_AT)).toEqual({ kind: 'lost-lease' })

    expect(raced()).toBe(true)
    expect(await linkOf('dentist-c', THIRD_CAL)).toMatchObject({
      id: before.id,
      eventId: before.eventId,
      state: 'active',
    })
    expect(await linksIn(OTHER_CAL)).toEqual([])
    expect(await calendarState(OTHER_CAL)).toMatchObject({ syncToken: TOKEN_1, lastError: null })
    expect(await counts()).toEqual(total)
  })

  it('a "remove" disconnect between the second calendar’s reads and its batch rolls the move back, and the removal stands', async () => {
    await setUp([DENTIST])
    const before = (await linkOf('dentist0001'))!
    await setImportCalendarSelected(OWNER, CAL, false, LATER)
    lookups([{ ...DENTIST, id: 'dentist-b' }])
    read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_2))
    const raced = justBefore(MOVE, () => disconnectImport(OWNER, 'remove', MOVE_AT))

    expect(await syncGoogleCalendar(OWNER, OTHER_CAL, MOVE_AT)).toEqual({ kind: 'lost-lease' })

    expect(raced()).toBe(true)
    expect(await linksIn(OTHER_CAL)).toEqual([])
    // The released row was the import's to remove: gone with its link, never moved.
    expect(await linkOf('dentist0001')).toBeUndefined()
    expect(await eventById(before.eventId)).toBeUndefined()
    expect(await calendarState(OTHER_CAL)).toMatchObject({ selected: false, lastError: null })
  })
})

// #1116: Google replaces an extra date (an RDATE) by a weekly rule that covers
// the same start. The run drops the RDATE's row and link, so its slot is the
// rule's to fill in that same run: skipped as a held one, the day stayed empty
// until the series next changed in Google. A row that stays, or one the person
// deleted, still holds the slot.
describe('#1116: an RDATE a rule at the same start replaces keeps its session', () => {
  const MASTER = 'rdate1116'
  const FIRST_AT = new Date('2026-12-22T09:00:00Z')
  const FRIDAY = new Date('2027-01-08T09:00:00Z')
  const FRIDAY_ID = `${MASTER}_20270108T090000Z`
  const HALF_HOUR_MS = 30 * 60_000
  const EXTRA_MINUTES = 15 * 60
  const TUESDAYS = 'RRULE:FREQ=WEEKLY;BYDAY=TU'
  const TUESDAYS_AND_FRIDAYS = 'RRULE:FREQ=WEEKLY;BYDAY=TU,FR'
  const RDATE = 'RDATE:20270108T090000Z'
  const utc = (at: Date) => ({ dateTime: at.toISOString(), timeZone: 'UTC' })
  const master = (etag: string, recurrence: readonly string[]): GoogleEvent => ({
    id: MASTER,
    iCalUID: `${MASTER}@google.com`,
    etag,
    status: 'confirmed',
    summary: 'Swim',
    start: utc(FIRST_AT),
    end: utc(new Date(FIRST_AT.getTime() + HALF_HOUR_MS)),
    recurrence: [...recurrence],
  })

  async function run(items: readonly GoogleEvent[], token: string, now = LATER): Promise<void> {
    read.listGoogleEvents.mockResolvedValueOnce(listed(items, token))
    expect(await syncGoogleCalendar(OWNER, CAL, now)).toMatchObject({ kind: 'synced' })
  }

  /** The starts of the person's rows on the UTC day `date`, in order. */
  async function startsOn(date: string): Promise<string[]> {
    return (await eventsOf())
      .map((row) => row.startAt!.toISOString())
      .filter((at) => at.startsWith(date))
      .sort()
  }

  /** The series with its RDATE imported; the RDATE's link, naming its row. */
  async function importRdate(recurrence: readonly string[] = [TUESDAYS, RDATE], id = FRIDAY_ID) {
    await run([master('"m1"', recurrence)], TOKEN_1, NOW)
    const link = await linkOf(id)
    expect(link).toMatchObject({ kind: 'override', state: 'active' })
    expect(await eventById(link!.eventId)).toBeDefined()
    return link!
  }

  it('the day keeps one session through the change, the same etag again and a later change', async () => {
    await importRdate()
    expect(await startsOn('2027-01-08')).toEqual([FRIDAY.toISOString()])

    for (const [etag, token] of [
      ['"m2"', TOKEN_2],
      ['"m2"', 'token-3'],
      ['"m3"', 'token-4'],
    ] as const) {
      await run([master(etag, [TUESDAYS_AND_FRIDAYS])], token)
      expect(await startsOn('2027-01-08')).toEqual([FRIDAY.toISOString()])
      expect(await startsOn('2027-01-12')).toHaveLength(1)
      expect(await startsOn('2027-01-15')).toHaveLength(1)
      expect(await linkOf(FRIDAY_ID)).toBeUndefined()
    }
  })

  it('an RDATE at another time of that day gives way to the rule’s session', async () => {
    await importRdate([TUESDAYS, 'RDATE:20270108T150000Z'], `${MASTER}_20270108T150000Z`)

    await run([master('"m2"', [TUESDAYS_AND_FRIDAYS])], TOKEN_2)

    expect(await startsOn('2027-01-08')).toEqual([FRIDAY.toISOString()])
  })

  it('a series with a second time a day gets each of that day’s times once', async () => {
    // An extra time added while Google did not write the series (cybond-specs#58)
    // comes back with it: here the RDATE stood at that second time.
    const link = await importRdate(
      [TUESDAYS, 'RDATE:20270108T150000Z'],
      `${MASTER}_20270108T150000Z`,
    )
    const { seriesId } = (await eventById(link.eventId))!
    await db
      .update(eventSeries)
      .set({ slots: [{ slot: 1, startMinutes: EXTRA_MINUTES, durationMin: 30 }] })
      .where(eq(eventSeries.id, seriesId!))

    await run([master('"m2"', [TUESDAYS_AND_FRIDAYS])], TOKEN_2)

    const friday = (await eventsOf())
      .filter((row) => row.startAt!.toISOString().startsWith('2027-01-08'))
      .map((row) => [row.startAt!.toISOString(), row.seriesSlot])
      .sort()
    expect(friday).toEqual([
      ['2027-01-08T09:00:00.000Z', 0],
      ['2027-01-08T15:00:00.000Z', 1],
    ])
  })

  it('an RDATE still wanted beside the wider rule keeps its row, with no second one', async () => {
    const saturday = 'RDATE:20270109T090000Z'
    const link = await importRdate([TUESDAYS, saturday], `${MASTER}_20270109T090000Z`)

    await run([master('"m2"', [TUESDAYS_AND_FRIDAYS, saturday])], TOKEN_2)

    expect(await startsOn('2027-01-09')).toEqual(['2027-01-09T09:00:00.000Z'])
    expect(await eventById(link.eventId)).toBeDefined()
    expect(await startsOn('2027-01-08')).toEqual([FRIDAY.toISOString()])
  })

  for (const why of ['fixed', 'completed', 'checked in'] as const) {
    it(`a row the person ${why} stays alone on its slot, through a later change too`, async () => {
      const link = await importRdate()
      const row = (await eventById(link.eventId))!
      if (why === 'checked in') {
        await db.insert(checkIns).values({
          userId: OWNER,
          seriesId: row.seriesId,
          eventId: row.id,
          occurredAt: FRIDAY,
          results: [],
        })
      } else {
        const change = why === 'fixed' ? { fixed: true } : { status: 'completed' as const }
        await db.update(events).set(change).where(eq(events.id, row.id))
      }

      for (const etag of ['"m2"', '"m3"']) {
        await run([master(etag, [TUESDAYS_AND_FRIDAYS])], etag)
        expect(await startsOn('2027-01-08')).toEqual([FRIDAY.toISOString()])
        expect(await eventById(row.id)).toBeDefined()
        expect(await linkOf(FRIDAY_ID)).toMatchObject({ state: 'detached', eventId: row.id })
      }
    })
  }

  // The plan read the row as removable, so it also fills the slot from the rule:
  // the delete then spares the row, and both would stand at one time.
  for (const why of ['checked in', 'edited'] as const) {
    it(`a row the person ${why} mid-run rolls the run back, and the next one leaves one session`, async () => {
      const link = await importRdate()
      const row = (await eventById(link.eventId))!
      const before = await calendarState()
      read.listGoogleEvents.mockResolvedValueOnce(
        listed([master('"m2"', [TUESDAYS_AND_FRIDAYS])], TOKEN_2),
      )
      const changed = justBefore('with "guard"', () =>
        why === 'checked in'
          ? db.insert(checkIns).values({
              userId: OWNER,
              seriesId: row.seriesId,
              eventId: row.id,
              occurredAt: FRIDAY,
              results: [],
            })
          : db
              .update(events)
              .set({ title: 'Swim, my way', updatedAt: new Date(LATER.getTime() + 60_000) })
              .where(eq(events.id, row.id)),
      )

      expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toEqual({ kind: 'lost-lease' })

      expect(changed()).toBe(true)
      expect(await startsOn('2027-01-08')).toEqual([FRIDAY.toISOString()])
      expect(await startsOn('2027-01-15')).toEqual([])
      expect(await linkOf(FRIDAY_ID)).toMatchObject({ state: 'active', eventId: row.id })
      expect((await calendarState())!.syncToken).toBe(before!.syncToken)

      const next = new Date(LATER.getTime() + HOUR_MS)
      await run([master('"m2"', [TUESDAYS_AND_FRIDAYS])], TOKEN_2, next)
      expect(await startsOn('2027-01-08')).toEqual([FRIDAY.toISOString()])
      expect(await startsOn('2027-01-15')).toHaveLength(1)
      if (why === 'checked in') {
        expect(await eventById(row.id)).toBeDefined()
        expect(await linkOf(FRIDAY_ID)).toMatchObject({ state: 'detached', eventId: row.id })
      } else {
        // As an edit between runs: Google's change wins, the rule's session replaces it.
        expect(await eventById(row.id)).toBeUndefined()
        expect(await linkOf(FRIDAY_ID)).toBeUndefined()
      }
    })
  }

  // A series moved in from a deselected calendar on its unchanged schedule is not
  // rewritten, so nothing generates in that run (#909): the RDATE Google dropped
  // meanwhile must not leave its time empty where Cybond's series covers it.
  const EDIT_ROWS = [
    [
      'the person’s weekly rule',
      { weekdays: [2, 5] },
      [TUESDAYS, RDATE],
      [TUESDAYS_AND_FRIDAYS],
      FRIDAY,
    ],
    [
      'an extra time the person added',
      { slots: [{ slot: 1, startMinutes: EXTRA_MINUTES, durationMin: 30 }] },
      [TUESDAYS, 'RDATE:20270112T150000Z'],
      [TUESDAYS],
      new Date('2027-01-12T15:00:00Z'),
    ],
  ] as const
  for (const [covers, edit, imported, moved, at] of EDIT_ROWS) {
    for (const how of ['a delta', 'a full list'] as const) {
      it(`a series moved in by ${how} keeps a dropped RDATE’s time that ${covers} covers`, async () => {
        onTestFinished(() => {
          read.listGoogleEventsByUid.mockReset()
          read.listGoogleEventsByUid.mockResolvedValue([])
        })
        await run([master('"m1"', imported)], TOKEN_1, NOW)
        const seriesId = (await linkOf(MASTER))!.seriesId!
        await db
          .update(eventSeries)
          .set({ ...edit, title: 'My swim' })
          .where(eq(eventSeries.id, seriesId))
        const day = at.toISOString().slice(0, 10)
        const sessions = async () => (await startsOn(day)).filter((s) => s === at.toISOString())
        expect(await sessions()).toHaveLength(1)

        const moveAt = new Date(LATER.getTime() + HOUR_MS)
        const copy = master('"m2"', moved)
        await addCalendar(OTHER_CAL)
        if (how === 'a delta') {
          read.listGoogleEvents.mockResolvedValueOnce(listed([], TOKEN_1))
          await syncGoogleCalendar(OWNER, OTHER_CAL, NOW)
          read.listGoogleEventsByUid.mockResolvedValue([copy])
        }
        await setImportCalendarSelected(OWNER, CAL, false, LATER)
        for (const [token, now] of [
          [TOKEN_2, moveAt],
          ['token-3', new Date(moveAt.getTime() + HOUR_MS)],
        ] as const) {
          read.listGoogleEvents.mockResolvedValueOnce(
            listed(how === 'a delta' ? [] : [copy], token),
          )
          expect(await syncGoogleCalendar(OWNER, OTHER_CAL, now)).toMatchObject({ kind: 'synced' })
          // Moved, and not rewritten: the person's title stands.
          expect(await linkOf(MASTER, OTHER_CAL)).toMatchObject({ seriesId, state: 'active' })
          expect(await eventSeriesById(seriesId)).toMatchObject({ title: 'My swim' })
          expect(await sessions()).toHaveLength(1)
        }
      })
    }
  }

  it('a session the person deleted stays deleted, through a later change too', async () => {
    const link = await importRdate()
    await db.delete(events).where(eq(events.id, link.eventId!))

    for (const etag of ['"m2"', '"m3"']) {
      await run([master(etag, [TUESDAYS_AND_FRIDAYS])], etag)
      expect(await startsOn('2027-01-08')).toEqual([])
      expect(await startsOn('2027-01-15')).toHaveLength(1)
      expect(await linkOf(FRIDAY_ID)).toMatchObject({ state: 'suppressed', suppression: 'deleted' })
    }
  })

  it('an exception of that session listed in the same run takes the RDATE’s row over', async () => {
    const link = await importRdate()
    const moved = new Date(FRIDAY.getTime() + HOUR_MS)
    const exception: GoogleEvent = {
      id: FRIDAY_ID,
      iCalUID: `${MASTER}@google.com`,
      etag: '"c1"',
      status: 'confirmed',
      summary: 'Swim (late)',
      recurringEventId: MASTER,
      originalStartTime: utc(FRIDAY),
      start: utc(moved),
      end: utc(new Date(moved.getTime() + HALF_HOUR_MS)),
    }

    await run([master('"m2"', [TUESDAYS_AND_FRIDAYS]), exception], TOKEN_2)

    expect(await startsOn('2027-01-08')).toEqual([moved.toISOString()])
    expect(await linkOf(FRIDAY_ID)).toMatchObject({ state: 'active', eventId: link.eventId })
  })
})

describe('an occurrence past the generated part, deleted and put back in Google', () => {
  const WEEK_MS = 7 * 24 * HOUR_MS
  const MASTER = 'far0001'
  const FAR = new Date('2027-03-22T11:00:00Z')
  const FAR_ID = `${MASTER}_20270322T110000Z`
  const NEW_YORK = 'America/New_York'
  const zoned = (dateTime: string) => ({ dateTime, timeZone: NEW_YORK })
  const WEEKLY_MASTER = {
    id: MASTER,
    iCalUID: `${MASTER}@google.com`,
    etag: '"m1"',
    status: 'confirmed',
    summary: 'Far',
    recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
    start: zoned('2027-01-11T07:00:00-05:00'),
    end: zoned('2027-01-11T08:00:00-05:00'),
  } as GoogleEvent
  const exception = (etag: string, fields: Partial<GoogleEvent>): GoogleEvent => ({
    id: FAR_ID,
    etag,
    recurringEventId: MASTER,
    originalStartTime: zoned('2027-03-22T07:00:00-04:00'),
    ...fields,
  })
  const DELETED = exception('"x1"', { status: 'cancelled' })
  const RESTORED = exception('"x2"', {
    status: 'confirmed',
    summary: 'Far',
    start: zoned('2027-03-22T07:00:00-04:00'),
    end: zoned('2027-03-22T08:00:00-04:00'),
  })
  const later = (weeks: number): Date => new Date(NOW.getTime() + weeks * WEEK_MS)
  const at = async <T>(weeks: number, act: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ['Date'], now: later(weeks) })
    return act().finally(() => vi.useRealTimers())
  }

  const THREE_HOURS_MS = 3 * HOUR_MS
  const startAt = new Date(FAR.getTime() + THREE_HOURS_MS).toISOString()
  const endAt = new Date(FAR.getTime() + THREE_HOURS_MS + HOUR_MS).toISOString()

  type Act = (id: string) => Promise<object>
  it.each<[string, Act, Date | null]>([
    ['left alone', async () => ({}), FAR],
    ['deleted', (id) => deleteEventFor(OWNER, { id }), null],
    ['moved', (id) => updateEventFor(OWNER, { id, startAt, endAt }), new Date(startAt)],
  ])('is filled by the listed instance at once, then %s', async (_name, act, stands) => {
    const run = (items: GoogleEvent[], weeks: number) => {
      read.listGoogleEvents.mockResolvedValueOnce(listed(items, TOKEN_1))
      return at(weeks, () => syncGoogleCalendar(OWNER, CAL, later(weeks)))
    }
    await run([WEEKLY_MASTER, DELETED], 0)
    expect(await linkOf(FAR_ID)).toMatchObject({ kind: 'cancelled', eventId: null, etag: '"x1"' })
    await run([], 0)
    expect(await linkOf(FAR_ID)).toMatchObject({ kind: 'cancelled', eventId: null, etag: '"x1"' })
    await run([RESTORED], 0)
    const link = (await linkOf(FAR_ID))!
    expect(link).toMatchObject({ kind: 'override', state: 'active' })
    expect((await eventById(link.eventId))!.startAt).toEqual(FAR)

    expect(await at(0, () => act(link.eventId!))).not.toHaveProperty('error')
    for (const weeks of [4, 8]) {
      await at(weeks, () => generateEvents(OWNER))
      await run([], weeks)
    }
    const day = (await eventsOf()).filter(
      (row) => row.startAt!.toISOString().slice(0, 10) === '2027-03-22',
    )
    expect(day.map((row) => row.startAt)).toEqual(stands ? [stands] : [])
  })
})
