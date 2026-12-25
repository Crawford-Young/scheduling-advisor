import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Disconnect (keep or remove), Restore and the on-read sync's staleness read
// against a real Postgres (cybond-specs#44, #377, docs/agents/google-import.md).
// The one-calendar engine is mocked: the read is under test here, the engine
// in google-import-sync.pg.test.ts.

vi.mock('server-only', () => ({}))
vi.mock('@/lib/redis', () => ({ noteReminderActivity: async () => {} }))
// The round's one calendarList reader (#681 m2) is the engine's too: a stand-in here.
const engine = vi.hoisted(() => ({
  syncGoogleCalendar: vi.fn(),
  calendarListOnce: vi.fn(() => vi.fn()),
}))
vi.mock('@/server/google-import/sync', () => engine)
const read = vi.hoisted(() => ({ listGoogleCalendars: vi.fn() }))
vi.mock('@/server/services/impl/google-calendar-read', () => read)
const outlook = vi.hoisted(() => ({ credentials: vi.fn() }))
vi.mock('@/server/outlook/config', async (original) => ({
  ...(await original<object>()),
  outlookCredentials: outlook.credentials,
}))

import { and, eq } from 'drizzle-orm'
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
  disconnectImport,
  hasSelectedImportCalendars,
  listImportCalendars,
  refreshImportCalendars,
  restoreImport,
  setImportCalendarSelected,
} from '@/server/google-import/manage'
import {
  MAX_SYNC_NOW_CALENDARS,
  SYNC_DEADLINE_MARGIN_MS,
  syncIfStale,
  syncUserCalendars,
} from '@/server/google-import/runs'
import { DESELECTED_ETAG, type SyncLifetime } from '@/lib/google-import'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '7b000000-0000-4000-8000-00000000007b'
const STRANGER = '7c000000-0000-4000-8000-00000000007c'
const IDLE = '7d000000-0000-4000-8000-00000000007d'
const CAL = 'owner@example.test'
const WORK = 'work@example.test'
const NOW = new Date('2027-01-05T12:00:00Z')
const PAST = new Date('2027-01-01T09:00:00Z')
const SOON = new Date('2027-01-08T09:00:00Z')
const LATER = new Date('2027-01-15T09:00:00Z')
const EXPANDED = new Date('2027-03-01T00:00:00Z')
const HOUR_MS = 3_600_000
const START_MINUTES = 540
const DURATION_MIN = 60
const MASTER = 'm1'
const FIXED_MASTER = 'm2'
const FALLBACK = 'f1'
/** One millisecond: the least step SERIES_STAMP moves a stamp past the one the row held (#473). */
const STAMP_STEP_MS = 1

type NewLink = typeof googleEventLinks.$inferInsert
type NewEvent = Partial<typeof events.$inferInsert>

async function newEvent(fields: NewEvent = {}, userId = OWNER): Promise<string> {
  const startAt = fields.startAt ?? SOON
  const [row] = await db
    .insert(events)
    .values({
      userId,
      title: 'Imported',
      startAt,
      endAt: new Date(startAt.getTime() + HOUR_MS),
      ...fields,
    })
    .returning({ id: events.id })
  return row!.id
}

async function newSeries(fixed = false): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Morning run',
      freq: 'weekly',
      weekdays: [1],
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      startsAt: PAST,
      fixed,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

function link(fields: Omit<NewLink, 'userId' | 'calendarId' | 'etag'>, calendarId = CAL): NewLink {
  return { userId: OWNER, calendarId, etag: '"1"', ...fields }
}

async function linkOf(googleEventId: string, calendarId = CAL) {
  const rows = await db
    .select()
    .from(googleEventLinks)
    .where(eq(googleEventLinks.googleEventId, googleEventId))
  return rows.find((row) => row.calendarId === calendarId) ?? null
}

async function eventExists(id: string): Promise<boolean> {
  return (await db.select({ id: events.id }).from(events).where(eq(events.id, id))).length === 1
}

async function seriesOf(id: string): Promise<string | null> {
  const [row] = await db.select({ seriesId: events.seriesId }).from(events).where(eq(events.id, id))
  return row!.seriesId
}

async function seriesUntil(id: string): Promise<Date | null> {
  const [row] = await db
    .select({ until: eventSeries.until })
    .from(eventSeries)
    .where(eq(eventSeries.id, id))
  return row!.until
}

async function calendarRow(calendarId = CAL) {
  const rows = await db
    .select()
    .from(googleImportCalendars)
    .where(eq(googleImportCalendars.calendarId, calendarId))
  return rows.find((row) => row.userId === OWNER)!
}

/** One person's import: every kind and state a disconnect or a restore meets. */
async function seedImport() {
  const ids = {
    upcoming: await newEvent(),
    fixed: await newEvent({ fixed: true }),
    past: await newEvent({ startAt: PAST }),
    completed: await newEvent({ status: 'completed' }),
    series: await newSeries(),
    fixedSeries: await newSeries(true),
    instance: await newEvent(),
    mine: await newEvent({ title: 'My own' }),
  }
  const occurrences = {
    upcoming: await newEvent({ seriesId: ids.series, startAt: LATER }),
    past: await newEvent({ seriesId: ids.series, startAt: PAST }),
    override: await newEvent({ seriesId: ids.series }),
    fixedSeries: await newEvent({ seriesId: ids.fixedSeries, startAt: LATER }),
    fixedOverride: await newEvent({ seriesId: ids.fixedSeries }),
  }
  const deletedByPerson = await newEvent()
  await db.insert(googleEventLinks).values([
    link({ googleEventId: 'upcoming', kind: 'event', eventId: ids.upcoming }),
    link({ googleEventId: 'fixed', kind: 'event', eventId: ids.fixed }),
    link({ googleEventId: 'past', kind: 'event', eventId: ids.past }),
    link({ googleEventId: 'completed', kind: 'event', state: 'detached', eventId: ids.completed }),
    link({ googleEventId: 'gone', kind: 'event', eventId: deletedByPerson }),
    link({ googleEventId: 'matched', kind: 'event', state: 'suppressed', suppression: 'match' }),
    link({ googleEventId: MASTER, kind: 'series', seriesId: ids.series }),
    link({
      googleEventId: `${MASTER}_1`,
      kind: 'override',
      eventId: occurrences.override,
      recurringEventId: MASTER,
      originalStartAt: SOON,
    }),
    link({
      googleEventId: `${MASTER}_2`,
      kind: 'cancelled',
      seriesId: ids.series,
      recurringEventId: MASTER,
      originalStartAt: LATER,
    }),
    link({ googleEventId: FIXED_MASTER, kind: 'series', seriesId: ids.fixedSeries }),
    link({
      googleEventId: `${FIXED_MASTER}_1`,
      kind: 'override',
      eventId: occurrences.fixedOverride,
      recurringEventId: FIXED_MASTER,
      originalStartAt: SOON,
    }),
    link({ googleEventId: FALLBACK, kind: 'fallback', expandedThrough: EXPANDED }),
    link({
      googleEventId: `${FALLBACK}_1`,
      kind: 'instance',
      eventId: ids.instance,
      recurringEventId: FALLBACK,
      originalStartAt: SOON,
    }),
  ])
  // The person deletes an imported row in Cybond: its link loses its target (SET NULL).
  await db.delete(events).where(eq(events.id, deletedByPerson))
  return { ...ids, occurrences }
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  vi.clearAllMocks()
  await db.delete(users)
  await db.insert(users).values([
    { id: OWNER, email: 'owner@example.test' },
    { id: STRANGER, email: 'stranger@example.test' },
    { id: IDLE, email: 'idle@example.test' },
  ])
  await db.insert(googleImportCalendars).values([
    {
      userId: OWNER,
      calendarId: CAL,
      summary: 'Me',
      accessRole: 'owner',
      isPrimary: true,
      selected: true,
      syncToken: 'token-1',
    },
    {
      userId: OWNER,
      calendarId: WORK,
      summary: 'Work',
      accessRole: 'owner',
      selected: true,
      syncToken: 'token-w',
    },
    {
      userId: STRANGER,
      calendarId: CAL,
      summary: 'Stranger',
      accessRole: 'owner',
      selected: true,
      syncToken: 'token-s',
    },
  ])
})

describe('disconnectImport', () => {
  it('keep: deselects, clears the tokens, detaches every link and keeps every row', async () => {
    const ids = await seedImport()
    await disconnectImport(OWNER, 'keep', NOW)
    expect(await calendarRow()).toMatchObject({ selected: false, syncToken: null })
    expect(await calendarRow(WORK)).toMatchObject({ selected: false, syncToken: null })
    expect(await linkOf('upcoming')).toMatchObject({ state: 'detached', eventId: ids.upcoming })
    expect(await linkOf(MASTER)).toMatchObject({ state: 'detached', seriesId: ids.series })
    expect(await linkOf('matched')).toMatchObject({ state: 'suppressed' })
    expect(await linkOf(FALLBACK)).toMatchObject({ state: 'detached', expandedThrough: null })
    for (const id of [ids.upcoming, ids.instance, ids.occurrences.upcoming]) {
      expect(await eventExists(id)).toBe(true)
    }
    expect(await seriesUntil(ids.series)).toBeNull()
  })

  it.each(['keep', 'remove'] as const)(
    '%s: one provider’s disconnect leaves the other’s calendars, links and rows alone (cybond-specs#62)',
    async (mode) => {
      const OUTLOOK = 'outlook:AAMkAGI2'
      await db.insert(googleImportCalendars).values({
        userId: OWNER,
        calendarId: OUTLOOK,
        summary: 'Calendar',
        accessRole: 'owner',
        isPrimary: true,
        selected: true,
      })
      const google = await seedImport()
      const [meeting, series] = [await newEvent(), await newSeries()]
      const occurrence = await newEvent({ seriesId: series, startAt: LATER })
      await db
        .insert(googleEventLinks)
        .values([
          link({ googleEventId: 'meeting', kind: 'event', eventId: meeting }, OUTLOOK),
          link({ googleEventId: 'standup', kind: 'series', seriesId: series }, OUTLOOK),
          link({ googleEventId: 'odd', kind: 'fallback', expandedThrough: EXPANDED }, OUTLOOK),
        ])
      expect(await hasSelectedImportCalendars(OWNER, 'outlook')).toBe(true)
      expect((await listImportCalendars(OWNER, 'outlook')).map((c) => c.calendarId)).toEqual([
        OUTLOOK,
      ])

      await disconnectImport(OWNER, mode, NOW, 'google')

      expect(await hasSelectedImportCalendars(OWNER)).toBe(false)
      expect(await calendarRow(OUTLOOK)).toMatchObject({ selected: true })
      expect(await linkOf('meeting', OUTLOOK)).toMatchObject({ state: 'active' })
      expect(await linkOf('standup', OUTLOOK)).toMatchObject({ state: 'active' })
      expect(await linkOf('odd', OUTLOOK)).toMatchObject({ expandedThrough: EXPANDED })
      expect(await seriesUntil(series)).toBeNull()
      expect(await eventExists(google.upcoming)).toBe(mode === 'keep')
      const keptGoogle = await linkOf('fixed')

      await disconnectImport(OWNER, mode, NOW, 'outlook')

      expect(await calendarRow(OUTLOOK)).toMatchObject({ selected: false })
      expect(await eventExists(meeting)).toBe(mode === 'keep')
      expect(await eventExists(google.fixed)).toBe(true)
      expect(await linkOf('fixed')).toEqual(keptGoogle)
      expect(await eventExists(occurrence)).toBe(mode === 'keep')
      expect((await seriesUntil(series)) !== null).toBe(mode === 'remove')
    },
  )

  it('remove: deletes only what the sync could, and its links; fixed, past, completed stay', async () => {
    const ids = await seedImport()
    await disconnectImport(OWNER, 'remove', NOW)
    expect(await calendarRow()).toMatchObject({ selected: false, syncToken: null })
    // Upcoming, pending, unfixed rows and their links are gone.
    for (const id of [ids.upcoming, ids.instance, ids.occurrences.upcoming]) {
      expect(await eventExists(id)).toBe(false)
    }
    expect(await eventExists(ids.occurrences.override)).toBe(false)
    expect(await linkOf('upcoming')).toBeNull()
    expect(await linkOf(`${MASTER}_1`)).toBeNull()
    expect(await linkOf(`${FALLBACK}_1`)).toBeNull()
    // Fixed, past and completed rows stay, their links detached.
    expect(await linkOf('fixed')).toMatchObject({ state: 'detached', eventId: ids.fixed })
    expect(await linkOf('past')).toMatchObject({ state: 'detached', eventId: ids.past })
    expect(await linkOf('completed')).toMatchObject({ state: 'detached', eventId: ids.completed })
    expect(await eventExists(ids.occurrences.past)).toBe(true)
    // The series ends now, and its master and cancelled slots are freed, so a
    // reselect imports it afresh; a fixed series stays whole, with its children.
    expect(await seriesUntil(ids.series)).toEqual(NOW)
    expect(await linkOf(MASTER)).toBeNull()
    expect(await linkOf(`${MASTER}_2`)).toBeNull()
    expect(await seriesUntil(ids.fixedSeries)).toBeNull()
    expect(await linkOf(FIXED_MASTER)).toMatchObject({
      state: 'detached',
      seriesId: ids.fixedSeries,
    })
    expect(await eventExists(ids.occurrences.fixedSeries)).toBe(true)
    expect(await eventExists(ids.occurrences.fixedOverride)).toBe(true)
    expect(await linkOf(`${FIXED_MASTER}_1`)).toMatchObject({ state: 'detached' })
    // Target-less links stay, as suppressions: the person's own delete and the first-sync match.
    // The person's delete is marked so, for Restore to bring back; the match keeps its kind (#406).
    expect(await linkOf('gone')).toMatchObject({
      state: 'suppressed',
      suppression: 'deleted',
      eventId: null,
    })
    expect(await linkOf('matched')).toMatchObject({ state: 'suppressed', suppression: 'match' })
    // A fallback master is freed too: a reselect expands it afresh.
    expect(await linkOf(FALLBACK)).toBeNull()
    // The person's own event, never linked, is untouched.
    expect(await eventExists(ids.mine)).toBe(true)
  })

  // #876 (owner ruling "Detach and keep"): a lost check-in is worse than a
  // visible duplicate. A checked-in row the sync could delete stays: its own
  // link detached when it has one, out of its series when it is a plain occurrence.
  it('remove: keeps every checked-in row, a plain occurrence detached from its series', async () => {
    const ids = await seedImport()
    const unchecked = await newEvent({ seriesId: ids.series, startAt: SOON })
    for (const eventId of [ids.upcoming, ids.occurrences.upcoming, ids.occurrences.override]) {
      await db.insert(checkIns).values({ userId: OWNER, eventId, occurredAt: SOON, results: [] })
    }

    await disconnectImport(OWNER, 'remove', NOW)

    expect(await seriesOf(ids.occurrences.upcoming)).toBeNull()
    expect(await eventExists(unchecked)).toBe(false)
    // A linked one keeps its link, detached, as a fixed row does.
    expect(await linkOf('upcoming')).toMatchObject({ state: 'detached', eventId: ids.upcoming })
    expect(await seriesOf(ids.occurrences.override)).toBe(ids.series)
    expect(await linkOf(`${MASTER}_1`)).toMatchObject({
      state: 'detached',
      eventId: ids.occurrences.override,
    })
    // No kept row of the series stands without a link: its master is freed.
    expect(await seriesUntil(ids.series)).toEqual(NOW)
    expect(await linkOf(MASTER)).toBeNull()
    const named = await db
      .select({ eventId: checkIns.eventId })
      .from(checkIns)
      .where(eq(checkIns.userId, OWNER))
    expect(named.map((row) => row.eventId).sort()).toEqual(
      [ids.upcoming, ids.occurrences.upcoming, ids.occurrences.override].sort(),
    )
  })

  it("remove: never detaches another person's checked-in occurrence", async () => {
    await seedImport()
    const [theirSeries] = await db
      .insert(eventSeries)
      .values({
        userId: STRANGER,
        title: 'Their run',
        freq: 'weekly',
        weekdays: [1],
        startMinutes: START_MINUTES,
        durationMin: DURATION_MIN,
        timeZone: 'UTC',
        startsAt: PAST,
      })
      .returning({ id: eventSeries.id })
    const theirs = await newEvent({ seriesId: theirSeries!.id, startAt: LATER }, STRANGER)
    await db
      .insert(checkIns)
      .values({ userId: STRANGER, eventId: theirs, occurredAt: LATER, results: [] })
    // Planted: the owner's own held link names their series, so only the
    // statement's owner condition keeps their row out.
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'planted', kind: 'series', seriesId: theirSeries!.id }))

    await disconnectImport(OWNER, 'remove', NOW)

    expect(await eventExists(theirs)).toBe(true)
    expect(await seriesOf(theirs)).toBe(theirSeries!.id)
  })

  // #473: the sweep's guard compares `updated_at` to the millisecond, so the
  // series' end moves its stamp on even when the stamp stands ahead of `now`.
  it('remove: stamps the ended series a step past the stamp it had', async () => {
    const ids = await seedImport()
    const ahead = new Date(NOW.getTime() + HOUR_MS)
    await db.update(eventSeries).set({ updatedAt: ahead }).where(eq(eventSeries.id, ids.series))

    await disconnectImport(OWNER, 'remove', NOW)

    const [row] = await db
      .select({ updatedAt: eventSeries.updatedAt })
      .from(eventSeries)
      .where(eq(eventSeries.id, ids.series))
    expect(row!.updatedAt).toEqual(new Date(ahead.getTime() + STAMP_STEP_MS))
  })

  it("never touches another person's calendars, links or rows", async () => {
    const theirs = await newEvent({}, STRANGER)
    await db.insert(googleEventLinks).values({
      userId: STRANGER,
      calendarId: CAL,
      googleEventId: 'upcoming',
      kind: 'event',
      etag: '"1"',
      eventId: theirs,
    })
    await disconnectImport(OWNER, 'remove', NOW)
    expect(await eventExists(theirs)).toBe(true)
    const [theirLink] = await db
      .select()
      .from(googleEventLinks)
      .where(eq(googleEventLinks.userId, STRANGER))
    expect(theirLink).toMatchObject({ state: 'active', eventId: theirs })
    const [theirCalendar] = await db
      .select()
      .from(googleImportCalendars)
      .where(eq(googleImportCalendars.userId, STRANGER))
    expect(theirCalendar).toMatchObject({ selected: true, syncToken: 'token-s' })
  })
})

describe('hasSelectedImportCalendars (#407: selected with no connection)', () => {
  it("is true while one of the person's own calendars is still selected, false after a disconnect", async () => {
    expect(await hasSelectedImportCalendars(OWNER)).toBe(true)
    await disconnectImport(OWNER, 'keep', NOW)
    expect(await hasSelectedImportCalendars(OWNER)).toBe(false)
    // The stranger's selected calendar never counts for anyone else.
    expect(await hasSelectedImportCalendars(STRANGER)).toBe(true)
    expect(await hasSelectedImportCalendars(IDLE)).toBe(false)
  })
})

describe('restoreImport', () => {
  it('clears the deleted suppressions and target-less non-fallback links, and resets the token and expansion', async () => {
    const live = await newEvent()
    const series = await newSeries()
    await db.insert(googleEventLinks).values([
      link({ googleEventId: 'skip', kind: 'event', state: 'suppressed', suppression: 'deleted' }),
      // A first-sync match, and a suppression of no known kind, stay (#406):
      // the person's own event stands for each, so clearing one would duplicate it.
      link({ googleEventId: 'matched', kind: 'event', state: 'suppressed', suppression: 'match' }),
      link({ googleEventId: 'unknown', kind: 'event', state: 'suppressed' }),
      link({ googleEventId: 'live', kind: 'event', eventId: live }),
      link({
        googleEventId: 'kept',
        kind: 'event',
        state: 'detached',
        eventId: await newEvent(),
      }),
      link({ googleEventId: MASTER, kind: 'series', seriesId: series }),
      link({ googleEventId: FALLBACK, kind: 'fallback', expandedThrough: EXPANDED }),
      link({ googleEventId: 'deleted', kind: 'event', eventId: await newEvent() }),
      link(
        { googleEventId: 'other', kind: 'event', state: 'suppressed', suppression: 'deleted' },
        WORK,
      ),
    ])
    // The person deletes an imported row and a series: target-less, not yet marked.
    const [deleted] = await db
      .select({ id: googleEventLinks.eventId })
      .from(googleEventLinks)
      .where(eq(googleEventLinks.googleEventId, 'deleted'))
    await db.delete(events).where(eq(events.id, deleted!.id!))
    await db.delete(eventSeries).where(eq(eventSeries.id, series))
    await restoreImport(OWNER, CAL, NOW)
    const left = await db
      .select({ id: googleEventLinks.googleEventId, calendarId: googleEventLinks.calendarId })
      .from(googleEventLinks)
    expect(left.map((row) => `${row.calendarId}/${row.id}`).sort()).toEqual([
      `${CAL}/${FALLBACK}`,
      `${CAL}/kept`,
      `${CAL}/live`,
      `${CAL}/matched`,
      `${CAL}/unknown`,
      `${WORK}/other`,
    ])
    expect(await linkOf(FALLBACK)).toMatchObject({ expandedThrough: null })
    expect(await calendarRow()).toMatchObject({ syncToken: null, selected: true })
    expect(await calendarRow(WORK)).toMatchObject({ syncToken: 'token-w' })
    expect(await eventExists(live)).toBe(true)
  })
})

describe('syncIfStale', () => {
  const RECENT = new Date(NOW.getTime() - HOUR_MS / 2)
  const STALE = new Date(NOW.getTime() - 2 * HOUR_MS)
  const MINUTE_MS = 60_000
  const MS_PER_SECOND = 1_000
  /** The MCP route's `maxDuration`, in seconds. */
  const MCP_MAX_DURATION_S = 30
  /** An MCP schedule read whose request started at `started`. */
  const mcpRead = (started: Date): SyncLifetime => ({
    startedMs: started.getTime(),
    maxDurationS: MCP_MAX_DURATION_S,
  })
  /** The lease a round started at its request's start gives a calendar: the hold. */
  const HOLD_MS = MCP_MAX_DURATION_S * MS_PER_SECOND - SYNC_DEADLINE_MARGIN_MS

  async function setOwn(
    calendarId: string,
    fields: Partial<typeof googleImportCalendars.$inferInsert>,
  ) {
    await db
      .update(googleImportCalendars)
      .set(fields)
      .where(
        and(
          eq(googleImportCalendars.userId, OWNER),
          eq(googleImportCalendars.calendarId, calendarId),
        ),
      )
  }

  it("syncs the person's own selected calendars, the primary first when none has run", async () => {
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    expect(await syncIfStale(OWNER, mcpRead(NOW), () => NOW)).toMatchObject({
      kind: 'ran',
      deferred: 0,
    })
    expect(engine.syncGoogleCalendar.mock.calls).toEqual([
      [OWNER, CAL, NOW, expect.any(Function), HOLD_MS],
      [OWNER, WORK, NOW, expect.any(Function), HOLD_MS],
    ])
  })

  it('reads the newest run across the calendars: one fresh one keeps the person fresh', async () => {
    await setOwn(CAL, { lastSyncedAt: STALE })
    await setOwn(WORK, { lastSyncedAt: RECENT })
    expect(await syncIfStale(OWNER, mcpRead(NOW), () => NOW)).toEqual({ kind: 'fresh' })
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })

  it('counts a recorded failure as a run, so a broken grant is not retried on every read', async () => {
    await setOwn(CAL, { lastSyncedAt: STALE, lastError: 'list:Error', lastErrorAt: RECENT })
    await setOwn(WORK, { lastSyncedAt: STALE })
    expect(await syncIfStale(OWNER, mcpRead(NOW), () => NOW)).toEqual({ kind: 'fresh' })
  })

  it("ignores another person's calendars and the person's unselected ones", async () => {
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    await db
      .update(googleImportCalendars)
      .set({ lastSyncedAt: RECENT })
      .where(eq(googleImportCalendars.userId, STRANGER))
    await setOwn(WORK, { selected: false, lastSyncedAt: RECENT })
    await setOwn(CAL, { lastSyncedAt: STALE })
    expect(await syncIfStale(OWNER, mcpRead(NOW), () => NOW)).toMatchObject({ kind: 'ran' })
    expect(engine.syncGoogleCalendar.mock.calls).toEqual([
      [OWNER, CAL, NOW, expect.any(Function), HOLD_MS],
    ])
    expect(await syncIfStale(IDLE, mcpRead(NOW), () => NOW)).toEqual({ kind: 'none-selected' })
  })

  it("skips while a run holds a live lease on one of the person's calendars", async () => {
    await setOwn(WORK, { syncLockedUntil: new Date(Date.now() + HOUR_MS) })
    expect(await syncIfStale(OWNER, mcpRead(NOW), () => NOW)).toEqual({ kind: 'busy' })
    // A lease that ran out over an hour ago is an old attempt: the round runs.
    await setOwn(WORK, { syncLockedUntil: new Date(Date.now() - 2 * HOUR_MS) })
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    expect(await syncIfStale(OWNER, mcpRead(NOW), () => NOW)).toMatchObject({ kind: 'ran' })
  })

  // #407 review: a function killed mid-run records no failure, but the lease it
  // claimed stays behind, so it still counts as the person's newest attempt and
  // the next read waits out the hour instead of repeating the run at once.
  it("counts a killed run's leftover lease as an attempt, so the next read backs off", async () => {
    await setOwn(CAL, { syncLockedUntil: new Date(Date.now() - MINUTE_MS) })
    expect(await syncIfStale(OWNER, mcpRead(new Date()))).toEqual({ kind: 'fresh' })
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })

  // #407 review: least recently attempted first, the primary only as the
  // tiebreak, so a primary that keeps outliving its rounds starves no other.
  it('starts with the calendar attempted least recently, a killed run counted as an attempt', async () => {
    const started = new Date()
    await setOwn(CAL, { syncLockedUntil: new Date(started.getTime() - (3 * HOUR_MS) / 2) })
    await setOwn(WORK, { lastSyncedAt: new Date(started.getTime() - 3 * HOUR_MS) })
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    expect(await syncIfStale(OWNER, mcpRead(started))).toMatchObject({ kind: 'ran', deferred: 0 })
    expect(engine.syncGoogleCalendar.mock.calls.map((call) => call[1])).toEqual([WORK, CAL])
  })
})

describe('Outlook calendars in a round (cybond-specs#62)', () => {
  const LIFETIME: SyncLifetime = { startedMs: NOW.getTime(), maxDurationS: 60 }
  const OUTLOOK_IDS = Array.from({ length: MAX_SYNC_NOW_CALENDARS }, (_, n) => `outlook:${n}`)
  const synced = (): unknown[] => engine.syncGoogleCalendar.mock.calls.map((call) => call[1])

  /** As many as a round takes, all ahead of the two Google calendars, which have run. */
  beforeEach(async () => {
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    await db
      .update(googleImportCalendars)
      .set({ lastSyncedAt: new Date(NOW.getTime() - 2 * HOUR_MS) })
      .where(eq(googleImportCalendars.userId, OWNER))
    await db.insert(googleImportCalendars).values(
      [OWNER, IDLE].flatMap((userId) =>
        OUTLOOK_IDS.map((calendarId) => ({
          userId,
          calendarId,
          summary: 'Calendar',
          accessRole: 'owner' as const,
          selected: true,
        })),
      ),
    )
  })

  it('take no place, and are not tried, while Outlook is off', async () => {
    outlook.credentials.mockReturnValue(null)
    await syncUserCalendars(OWNER, LIFETIME, () => NOW)
    expect(synced()).toEqual([CAL, WORK])
    engine.syncGoogleCalendar.mockClear()
    expect(await syncIfStale(OWNER, LIFETIME, () => NOW)).toMatchObject({ kind: 'ran' })
    expect(synced()).toEqual([CAL, WORK])
  })

  it('say nothing of how fresh the others are while Outlook is off', async () => {
    outlook.credentials.mockReturnValue(null)
    await db
      .update(googleImportCalendars)
      .set({ lastErrorAt: NOW, syncLockedUntil: new Date(Date.now() + HOUR_MS) })
      .where(eq(googleImportCalendars.calendarId, OUTLOOK_IDS[0]!))
    expect(await syncIfStale(OWNER, LIFETIME, () => NOW)).toMatchObject({ kind: 'ran' })
    expect(await syncIfStale(IDLE, LIFETIME, () => NOW)).toEqual({ kind: 'none-selected' })
    expect(synced()).toEqual([CAL, WORK])
  })

  it('share the round while it is on', async () => {
    outlook.credentials.mockReturnValue({ clientId: 'client', clientSecret: 'secret' })
    await syncUserCalendars(OWNER, LIFETIME, () => NOW)
    expect(synced().sort()).toEqual([...OUTLOOK_IDS].sort())
  })
})

describe('the picker (slice 3b)', () => {
  const NEWCOMER = '7e000000-0000-4000-8000-00000000007e'
  const PRIMARY = 'newcomer@example.test'
  const TEAM = 'team-newcomer@example.test'
  const BUSY = 'busy@example.test'

  async function newcomerCalendars() {
    return db.select().from(googleImportCalendars).where(eq(googleImportCalendars.userId, NEWCOMER))
  }

  it("refreshes the list, pre-selects the primary only, and keeps the person's choice", async () => {
    await db
      .insert(users)
      .values({ id: NEWCOMER, email: PRIMARY, name: 'Newcomer' })
      .onConflictDoNothing()
    await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, NEWCOMER))
    read.listGoogleCalendars.mockResolvedValue([
      { id: TEAM, summary: 'Team', accessRole: 'writer', timeZone: 'UTC' },
      { id: PRIMARY, summary: 'Me', primary: true, accessRole: 'owner', timeZone: 'UTC' },
      { id: BUSY, summary: 'Busy', accessRole: 'freeBusyReader' },
    ])

    // Only the pre-selected primary is new and selected: its first sync starts at once.
    expect(await refreshImportCalendars(NEWCOMER, NOW)).toEqual({
      calendars: 3,
      newlySelected: [PRIMARY],
    })
    const picker = await listImportCalendars(NEWCOMER)
    expect(picker.map((c) => [c.calendarId, c.isPrimary, c.selected])).toEqual([
      [PRIMARY, true, true],
      [BUSY, false, false],
      [TEAM, false, false],
    ])
    expect(picker[0]).toEqual({
      calendarId: PRIMARY,
      summary: 'Me',
      accessRole: 'owner',
      isPrimary: true,
      selected: true,
      lastSyncedAt: null,
      lastError: null,
      lastSummary: null,
    })

    await setImportCalendarSelected(NEWCOMER, PRIMARY, false, NOW)
    await setImportCalendarSelected(NEWCOMER, TEAM, true, NOW)
    await setImportCalendarSelected(NEWCOMER, BUSY, true, NOW)
    read.listGoogleCalendars.mockResolvedValue([
      { id: TEAM, summary: 'Team renamed', accessRole: 'owner', timeZone: 'Europe/Paris' },
      { id: PRIMARY, summary: 'Me', primary: true, accessRole: 'owner', timeZone: 'UTC' },
    ])
    expect(await refreshImportCalendars(NEWCOMER, LATER)).toEqual({
      calendars: 2,
      newlySelected: [],
    })

    const rows = await newcomerCalendars()
    const byId = new Map(rows.map((row) => [row.calendarId, row]))
    // A refresh never re-selects the primary the person deselected, nor drops a choice.
    expect(byId.get(PRIMARY)).toMatchObject({ selected: false })
    expect(byId.get(TEAM)).toMatchObject({
      selected: true,
      summary: 'Team renamed',
      accessRole: 'owner',
      timeZone: 'Europe/Paris',
    })
    // A free/busy calendar is never selected; one Google no longer lists keeps its row.
    expect(byId.get(BUSY)).toMatchObject({ selected: false })
  })

  it("stores each calendar's colour on add, rewrites it on refresh, and stores null for a non-hex (#674)", async () => {
    await db
      .insert(users)
      .values({ id: NEWCOMER, email: PRIMARY, name: 'Newcomer' })
      .onConflictDoNothing()
    await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, NEWCOMER))
    read.listGoogleCalendars.mockResolvedValue([
      {
        id: PRIMARY,
        summary: 'Me',
        primary: true,
        accessRole: 'owner',
        backgroundColor: '#D50000',
      },
      { id: TEAM, summary: 'Team', accessRole: 'writer', backgroundColor: 'red' },
    ])
    await refreshImportCalendars(NEWCOMER, NOW)
    const colours = async () =>
      new Map((await newcomerCalendars()).map((row) => [row.calendarId, row.backgroundColor]))
    expect(await colours()).toEqual(
      new Map([
        [PRIMARY, '#d50000'],
        [TEAM, null],
      ]),
    )

    read.listGoogleCalendars.mockResolvedValue([
      {
        id: PRIMARY,
        summary: 'Me',
        primary: true,
        accessRole: 'owner',
        backgroundColor: '#f6bf26',
      },
      { id: TEAM, summary: 'Team', accessRole: 'writer', backgroundColor: '#16a765' },
    ])
    await refreshImportCalendars(NEWCOMER, LATER)
    expect(await colours()).toEqual(
      new Map([
        [PRIMARY, '#f6bf26'],
        [TEAM, '#16a765'],
      ]),
    )
  })

  it('a second deselect releases the links a reselect left unreleased and unmoved (#751)', async () => {
    const first = new Date('2027-01-06T09:00:00Z')
    const reselected = new Date('2027-01-07T09:00:00Z')
    const second = new Date('2027-01-08T09:00:00Z')
    const kept = await newEvent()
    const fixedKept = await newEvent({ fixed: true })
    await db.insert(googleEventLinks).values([
      link({ googleEventId: 'kept', kind: 'event', eventId: kept, icalUid: 'kept@x' }),
      link({ googleEventId: 'fixed', kind: 'event', eventId: fixedKept, icalUid: 'fixed@x' }),
      // Detached by the sync, not by a deselect: it keeps its row for good.
      link({
        googleEventId: 'synced',
        kind: 'event',
        state: 'detached',
        eventId: await newEvent(),
        icalUid: 'synced@x',
      }),
    ])
    await setImportCalendarSelected(OWNER, CAL, false, first)
    await setImportCalendarSelected(OWNER, CAL, true, reselected)
    expect(await linkOf('kept')).toMatchObject({ releasedAt: null, etag: DESELECTED_ETAG })

    await setImportCalendarSelected(OWNER, CAL, false, second)

    for (const id of ['kept', 'fixed']) {
      expect(await linkOf(id)).toMatchObject({
        state: 'detached',
        etag: DESELECTED_ETAG,
        releasedAt: second,
      })
    }
    expect(await linkOf('synced')).toMatchObject({ etag: '"1"', releasedAt: null })
  })

  it("selects and deselects the caller's calendar only", async () => {
    await setImportCalendarSelected(OWNER, CAL, false, NOW)
    await setImportCalendarSelected(OWNER, CAL, true, NOW)
    const [theirs] = await db
      .select()
      .from(googleImportCalendars)
      .where(eq(googleImportCalendars.userId, STRANGER))
    expect(theirs).toMatchObject({ selected: true, syncToken: 'token-s' })
    expect(await calendarRow()).toMatchObject({ selected: true, syncToken: null })
    expect(await calendarRow(WORK)).toMatchObject({ selected: true, syncToken: 'token-w' })
  })
})
