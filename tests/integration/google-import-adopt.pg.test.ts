import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A stored fallback master the mapper now repeats, against a real Postgres
// (#756, docs/agents/google-import.md): an older mapper could not repeat its
// RDATE, so it imported the master's instances as plain rows. The raised mapper
// version lists the calendar in full once, the master becomes a series, and its
// rows join it in place (same ids, so a check-in stays), a moved one keeping an
// override link. An RDATE row whose stored link had another Google id takes the
// RDATE link under Google's instance id: the old link goes first, since one row
// is named by one link at most (`event_id` is unique). Then a delta that lists
// the master once it maps (listed again in full, its rows taking the new text),
// the adoption UPDATE's own guards against a race, an RDATE series that moves to
// another calendar, the sweep past an RDATE on a rule day, and an off-rule row
// the person moved onto a rule slot, which gets no twin then or after a later
// Google or Cybond rule edit or sweep (#904). Only `next/cache`, `server-only`
// and the Google read client are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(),
  listGoogleEventsByUid: vi.fn(async () => []),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, inArray } from 'drizzle-orm'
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
import { updateSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { setImportCalendarSelected } from '@/server/google-import/manage'
import { RDATE_ETAG } from '@/server/google-import/plan'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '75600000-0000-4000-8000-000000000756'
/** Another person: the adoption UPDATE never touches their row. */
const OTHER = '75600000-0000-4000-8000-000000000757'
const CALENDAR = 'pg-756@example.test'
/** The owner's second calendar. */
const OTHER_CALENDAR = 'pg-756-family@example.test'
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
})

// Each case starts from no data: a person's delete cascades to every row of theirs.
beforeEach(async () => {
  await db.delete(users).where(inArray(users.id, [OWNER, OTHER]))
  await db.insert(users).values([
    { id: OWNER, email: 'pg-756@example.test', name: 'Owner', username: 'pg_756' },
    { id: OTHER, email: 'pg-757@example.test', name: 'Other', username: 'pg_757' },
  ])
})

afterEach(() => {
  restoreFetch()
  vi.useRealTimers()
  read.listGoogleEvents.mockReset()
  read.listGoogleInstances.mockReset()
})

/** One reference instant for the file, so every slot is computed from the same day. */
const REFERENCE_NOW = Date.now()

/** The first Monday 09:00 UTC at least a day from now. */
function nextMondaySlot(): Date {
  const midnight = Math.floor(REFERENCE_NOW / MS_PER_DAY) * MS_PER_DAY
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

async function sync(
  items: readonly GoogleEvent[],
  nextSyncToken: string,
  calendarId = CALENDAR,
): Promise<void> {
  read.listGoogleEvents.mockResolvedValueOnce({ kind: 'events', events: items, nextSyncToken })
  read.listGoogleInstances.mockResolvedValue([])
  expect(await syncGoogleCalendar(OWNER, calendarId, new Date())).toMatchObject({
    kind: 'synced',
  })
}

/** A selected calendar of the owner that has never synced: its first run lists in full. */
async function addCalendar(calendarId: string, selected = true): Promise<void> {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId,
    summary: calendarId,
    timeZone: 'UTC',
    accessRole: 'owner',
    selected,
    // A stored colour: no run reads calendarList for it.
    backgroundColor: '#4986e7',
  })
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

describe('an off-rule row the person moved onto a rule slot (#904)', () => {
  /** The Monday Google now excludes: its instance's row had been moved by the person. */
  const excluded = later(next, 4 * MS_PER_WEEK)
  const offRuleId = `${MASTER}_${icalUtc(excluded)}`
  const excluding: GoogleEvent = {
    ...master,
    etag: '"m2"',
    recurrence: [...master.recurrence!, `EXDATE:${icalUtc(excluded)}`],
  }
  /** Weeks past `next` of a kept row beyond the import's window, inside a later sweep's. */
  const BEYOND_WEEKS = 10
  /** How long after the import the sweep runs. */
  const SWEEP_WEEKS_LATER = 4
  const WEDNESDAY = 3

  /**
   * The older run's fallback rows, plus the excluded Monday's row the person
   * moved onto `onRule` after that run stored it; then the run that adopts.
   */
  async function adoptWithKeptRow(onRule: Date): Promise<string> {
    await seedFallback()
    const stamp = new Date(Date.now() - SEEDED_AGO_MS)
    const [row] = await db
      .insert(events)
      .values({
        userId: OWNER,
        title: 'Team sync',
        startAt: onRule,
        endAt: later(onRule, DURATION_MS),
        createdAt: stamp,
        updatedAt: new Date(),
      })
      .returning({ id: events.id })
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CALENDAR,
      googleEventId: offRuleId,
      kind: 'instance',
      eventId: row!.id,
      recurringEventId: MASTER,
      originalStartAt: excluded,
      etag: '"i1"',
      icalUid: UID,
      createdAt: stamp,
      updatedAt: stamp,
    })
    await sync([excluding, movedChild], 'token-904-full')
    return row!.id
  }

  it('stays theirs, its link detached, and the new series puts no twin beside it', async () => {
    // A week before its old slot, on a Monday the rule holds.
    const onRule = later(next, 3 * MS_PER_WEEK)
    const id = await adoptWithKeptRow(onRule)

    const rows = await ownRows()
    expect(rows.find((r) => r.id === id)).toMatchObject({ seriesId: null, startAt: onRule })
    expect(await rowsAt(onRule)).toHaveLength(1)
    expect(await rowsAt(excluded)).toEqual([])
    const starts = rows.map((r) => r.startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
    expect((await ownLinks()).find((l) => l.googleEventId === offRuleId)).toMatchObject({
      kind: 'instance',
      state: 'detached',
      eventId: id,
    })
  })

  it('gets no twin when Google later changes the rule and the series is rebuilt', async () => {
    const onRule = later(next, 3 * MS_PER_WEEK)
    const id = await adoptWithKeptRow(onRule)
    const wednesdays: GoogleEvent = {
      ...excluding,
      etag: '"m3"',
      recurrence: excluding.recurrence!.map((line) =>
        line.startsWith('RRULE:') ? 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE' : line,
      ),
    }

    await sync([wednesdays], 'token-904-delta')

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
    expect(series!.weekdays).toEqual([MONDAY, WEDNESDAY])
    expect(await rowsAt(onRule)).toEqual([expect.objectContaining({ id, seriesId: null })])
    // The rebuild did run: the new Wednesday after the row has its occurrence.
    expect(await rowsAt(later(onRule, 2 * MS_PER_DAY))).toHaveLength(1)
  })

  it('gets no twin when the person edits the rule in Cybond', async () => {
    const onRule = later(next, 3 * MS_PER_WEEK)
    const id = await adoptWithKeptRow(onRule)
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))

    const edited = await updateSeriesFor(OWNER, { id: series!.id, weekdays: [MONDAY, WEDNESDAY] })

    expect(edited).toHaveProperty('data')
    expect(await rowsAt(onRule)).toEqual([expect.objectContaining({ id, seriesId: null })])
    expect(await rowsAt(later(onRule, 2 * MS_PER_DAY))).toHaveLength(1)
  })

  it('gets no twin from a later sweep past the import’s window', async () => {
    const onRule = later(next, BEYOND_WEEKS * MS_PER_WEEK)
    const id = await adoptWithKeptRow(onRule)
    // The import's window stops before the row's Monday.
    expect(await rowsAt(later(onRule, -MS_PER_WEEK))).toHaveLength(0)

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + SWEEP_WEEKS_LATER * MS_PER_WEEK })
    await generateEvents(OWNER)
    vi.useRealTimers()

    // The sweep reached the row's week: the Monday before it has its occurrence.
    expect(await rowsAt(later(onRule, -MS_PER_WEEK))).toHaveLength(1)
    expect(await rowsAt(onRule)).toEqual([expect.objectContaining({ id, seriesId: null })])
  })
})

describe('a slot whose row the person deleted, once its fallback master maps (#765)', () => {
  /** A Monday whose row the person deleted; a run marked its link suppressed. */
  const marked = later(next, 3 * MS_PER_WEEK)
  /** A Monday Google dropped: the sync deleted its row and released its link. */
  const dropped = later(next, 4 * MS_PER_WEEK)
  /** A Monday whose row the person deleted since the last run: its link is still active. */
  const unmarked = later(next, 5 * MS_PER_WEEK)
  const WEDNESDAY = 3

  /** The older run's fallback rows, plus the three slots above; then the run that adopts. */
  async function adoptWithDeletedSlots(): Promise<void> {
    await seedFallback()
    const stamp = new Date(Date.now() - SEEDED_AGO_MS)
    const instance = (at: Date) => ({
      userId: OWNER,
      calendarId: CALENDAR,
      googleEventId: `${MASTER}_${icalUtc(at)}`,
      kind: 'instance' as const,
      recurringEventId: MASTER,
      originalStartAt: at,
      etag: '"i1"',
      icalUid: UID,
      createdAt: stamp,
      updatedAt: stamp,
    })
    await db.insert(googleEventLinks).values([
      { ...instance(marked), state: 'suppressed' },
      { ...instance(dropped), state: 'suppressed', releasedAt: stamp },
    ])
    const [row] = await db
      .insert(events)
      .values({
        userId: OWNER,
        title: 'Team sync',
        startAt: unmarked,
        endAt: later(unmarked, DURATION_MS),
        createdAt: stamp,
        updatedAt: stamp,
      })
      .returning({ id: events.id })
    await db.insert(googleEventLinks).values({ ...instance(unmarked), eventId: row!.id })
    // The person deletes the row: its link's `event_id` goes null with it.
    await db.delete(events).where(eq(events.id, row!.id))
    await sync([master, movedChild], 'token-765-full')
  }

  it('keeps each deleted slot as a suppressed override, and the series fills none', async () => {
    await adoptWithDeletedSlots()

    const linkOf = new Map((await ownLinks()).map((link) => [link.googleEventId, link]))
    for (const at of [marked, unmarked]) {
      expect(await rowsAt(at)).toEqual([])
      expect(linkOf.get(`${MASTER}_${icalUtc(at)}`)).toMatchObject({
        kind: 'override',
        state: 'suppressed',
        eventId: null,
        originalStartAt: at,
      })
    }
    // Google's own drop is left as it is.
    expect(linkOf.get(`${MASTER}_${icalUtc(dropped)}`)).toMatchObject({
      kind: 'instance',
      state: 'suppressed',
    })
  })

  it('leaves them empty when Google later changes the rule and the series is rebuilt', async () => {
    await adoptWithDeletedSlots()
    const wednesdays: GoogleEvent = {
      ...master,
      etag: '"m3"',
      recurrence: master.recurrence!.map((line) =>
        line.startsWith('RRULE:') ? 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE' : line,
      ),
    }

    await sync([wednesdays], 'token-765-delta')

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
    expect(series!.weekdays).toEqual([MONDAY, WEDNESDAY])
    expect(await rowsAt(marked)).toEqual([])
    expect(await rowsAt(unmarked)).toEqual([])
    // The rebuild did run: the new Wednesday after a deleted Monday has its
    // occurrence, and so does the Monday Google dropped, which nobody deleted.
    expect(await rowsAt(later(marked, 2 * MS_PER_DAY))).toHaveLength(1)
    expect(await rowsAt(dropped)).toHaveLength(1)
  })

  it('leaves them empty when the person edits the rule in Cybond', async () => {
    await adoptWithDeletedSlots()
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))

    const edited = await updateSeriesFor(OWNER, { id: series!.id, weekdays: [MONDAY, WEDNESDAY] })

    expect(edited).toHaveProperty('data')
    expect(await rowsAt(marked)).toEqual([])
    expect(await rowsAt(unmarked)).toEqual([])
    expect(await rowsAt(later(marked, 2 * MS_PER_DAY))).toHaveLength(1)
  })
})

/** The owner's row titles, by id. */
async function titlesById(): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: events.id, title: events.title })
    .from(events)
    .where(eq(events.userId, OWNER))
  return new Map(rows.map((row) => [row.id, row.title]))
}

describe('a delta that lists a fallback master that now maps (#756)', () => {
  it('lists again in full, so its rows take the new text; its plain rows follow a later rename, a checked-in one is kept as it is (#771)', async () => {
    const seeded = await seedFallback()
    // This calendar last synced under the current mapper: no remap list.
    await db
      .update(googleImportCalendars)
      .set({
        lastSummary: {
          created: 5,
          updated: 0,
          removed: 0,
          fallbackEvents: 5,
          fallbackMasters: 1,
          mapperVersion: MAPPER_VERSION,
        },
      })
      .where(eq(googleImportCalendars.userId, OWNER))
    // Already reminded: the new text below carries no start, so the stamp stays.
    const remindedAt = new Date(Date.now() - MS_PER_HOUR)
    await db.update(events).set({ reminderSentAt: remindedAt }).where(eq(events.id, seeded.plain))
    // The person edited the master in Google into a rule Cybond repeats, and renamed it.
    const renamed: GoogleEvent = { ...master, etag: '"m2"', summary: 'Team sync (renamed)' }
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'events', events: [renamed], nextSyncToken: 'token-756-d' })
      .mockResolvedValueOnce({
        kind: 'events',
        events: [renamed, movedChild],
        nextSyncToken: 'token-756-relist',
      })
    read.listGoogleInstances.mockResolvedValue([])

    expect(await syncGoogleCalendar(OWNER, CALENDAR, new Date())).toMatchObject({
      kind: 'synced',
    })

    // The delta from the token, then a full list; the prior token is kept.
    expect(read.listGoogleEvents.mock.calls.map((call) => call[1].syncToken)).toEqual([
      OLD_TOKEN,
      null,
    ])
    const [calendar] = await db
      .select({ syncToken: googleImportCalendars.syncToken })
      .from(googleImportCalendars)
      .where(eq(googleImportCalendars.userId, OWNER))
    expect(calendar).toEqual({ syncToken: OLD_TOKEN })
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
    const seriesId = series!.id
    // The upcoming rows at the rule's slots are plain occurrences in the master's new text;
    // the past one keeps its text, the moved one stays an override as Google lists it.
    const titles = await titlesById()
    for (const name of ['checkedIn', 'plain'] as const) {
      expect(titles.get(seeded[name]), name).toBe('Team sync (renamed)')
    }
    expect(titles.get(seeded.past)).toBe('Team sync')
    expect(titles.get(seeded.moved)).toBe('Team sync')
    const [reminded] = await db
      .select({ reminderSentAt: events.reminderSentAt })
      .from(events)
      .where(eq(events.id, seeded.plain))
    expect(reminded).toEqual({ reminderSentAt: remindedAt })
    const links = await ownLinks()
    for (const name of ['past', 'checkedIn', 'plain'] as const) {
      expect(
        links.some((link) => link.eventId === seeded[name]),
        name,
      ).toBe(false)
    }
    expect(links.filter((link) => link.kind === 'instance')).toEqual([])
    expect(links.find((link) => link.eventId === seeded.moved)).toMatchObject({
      kind: 'override',
      state: 'active',
    })
    expect(links.find((link) => link.googleEventId === MASTER)).toMatchObject({
      kind: 'series',
      seriesId,
    })

    // A later rename in Google reaches the plain one through the series, as any
    // of its occurrences. The checked-in one is kept by the rebuild (#771): the
    // same row, in the text it had, still named by its check-in, alone on its slot.
    const again: GoogleEvent = { ...master, etag: '"m3"', summary: 'Team sync (again)' }
    await sync([again], 'token-756-later')

    expect(read.listGoogleEvents.mock.calls[2]![1]).toMatchObject({ syncToken: OLD_TOKEN })
    const after = await titlesById()
    const plainRows = await rowsAt(slots.plain)
    expect(plainRows.map((row) => [row.seriesId, after.get(row.id)])).toEqual([
      [seriesId, 'Team sync (again)'],
    ])
    const checkedInRows = await rowsAt(slots.checkedIn)
    expect(checkedInRows.map((row) => [row.id, row.seriesId, after.get(row.id)])).toEqual([
      [seeded.checkedIn, seriesId, 'Team sync (renamed)'],
    ])
    const [checkIn] = await db.select().from(checkIns).where(eq(checkIns.userId, OWNER))
    expect(checkIn).toMatchObject({ eventId: seeded.checkedIn })
  })
})

/** The row with id `id`, whoever owns it. */
async function rowById(id: string) {
  const [row] = await db
    .select({ userId: events.userId, seriesId: events.seriesId, startAt: events.startAt })
    .from(events)
    .where(eq(events.id, id))
  return row
}

/** The owner's rows starting at `at`. */
async function rowsAt(at: Date) {
  return (await ownRows()).filter((row) => row.startAt?.getTime() === at.getTime())
}

describe('a detached instance row the person moved off its slot', () => {
  /** Weeks past `next` of a row beyond the import's window, inside a later sweep's. */
  const BEYOND_WEEKS = 10
  /** How long after the import the sweep runs. */
  const SWEEP_WEEKS_LATER = 4
  const WEDNESDAY = 3

  /**
   * The older run's fallback rows, plus one the person fixed and moved off
   * `original` and whose link a Google edit detached; then the run that adopts.
   */
  async function adoptWithMovedDetached(original: Date): Promise<string> {
    await seedFallback()
    const stamp = new Date(Date.now() - SEEDED_AGO_MS)
    const [row] = await db
      .insert(events)
      .values({
        userId: OWNER,
        title: 'Team sync',
        startAt: later(original, MOVE_MS),
        endAt: later(original, MOVE_MS + DURATION_MS),
        fixed: true,
        createdAt: stamp,
      })
      .returning({ id: events.id })
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CALENDAR,
      googleEventId: `${MASTER}_${icalUtc(original)}`,
      kind: 'instance',
      state: 'detached',
      eventId: row!.id,
      recurringEventId: MASTER,
      originalStartAt: original,
      etag: '"i1"',
      icalUid: UID,
      createdAt: stamp,
      updatedAt: stamp,
    })
    await sync([master, movedChild], 'token-898-full')
    expect(await rowsAt(original)).toEqual([])
    return row!.id
  }

  const wednesdays: GoogleEvent = {
    ...master,
    etag: '"m3"',
    recurrence: master.recurrence!.map((line) =>
      line.startsWith('RRULE:') ? 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE' : line,
    ),
  }

  for (const deleted of [false, true]) {
    const what = deleted ? 'deleted after the adoption' : 'still standing'
    it(`keeps its old slot empty when Google's rule change rebuilds the series, the row ${what}`, async () => {
      const original = later(next, 3 * MS_PER_WEEK)
      const id = await adoptWithMovedDetached(original)
      if (deleted) await db.delete(events).where(eq(events.id, id))

      await sync([wednesdays], 'token-898-delta')

      expect(await rowsAt(original)).toEqual([])
      expect(await rowsAt(later(original, MOVE_MS))).toHaveLength(deleted ? 0 : 1)
      // The rebuild did run: the Wednesday of that week has its occurrence.
      expect(await rowsAt(later(original, 2 * MS_PER_DAY))).toHaveLength(1)
    })
  }

  it('keeps its old slot empty when the person edits the rule in Cybond', async () => {
    const original = later(next, 3 * MS_PER_WEEK)
    await adoptWithMovedDetached(original)
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))

    const edited = await updateSeriesFor(OWNER, { id: series!.id, weekdays: [MONDAY, WEDNESDAY] })

    expect(edited).toHaveProperty('data')
    expect(await rowsAt(original)).toEqual([])
    expect(await rowsAt(later(original, 2 * MS_PER_DAY))).toHaveLength(1)
  })

  it('keeps its old slot empty in a later sweep past the import’s window', async () => {
    const original = later(next, BEYOND_WEEKS * MS_PER_WEEK)
    await adoptWithMovedDetached(original)

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + SWEEP_WEEKS_LATER * MS_PER_WEEK })
    await generateEvents(OWNER)
    vi.useRealTimers()

    // The sweep reached the row's week: the Monday before it has its occurrence.
    expect(await rowsAt(later(original, -MS_PER_WEEK))).toHaveLength(1)
    expect(await rowsAt(original)).toEqual([])
  })
})

describe('the adoption UPDATE holds against a change after the state read (#756)', () => {
  it("never takes another person's row, a row linked only from another calendar, or one in a series", async () => {
    const seeded = await seedFallback()
    await addCalendar(OTHER_CALENDAR, false)
    const [elsewhere] = await db
      .insert(eventSeries)
      .values({
        userId: OWNER,
        title: 'Elsewhere',
        freq: 'weekly',
        weekdays: [MONDAY],
        startMinutes: START_MINUTES,
        durationMin: DURATION_MIN,
      })
      .returning({ id: eventSeries.id })
    // After every read, just before the batch: three adopted rows change hands.
    const raced = justBefore('with "guard"', async () => {
      await db.update(events).set({ userId: OTHER }).where(eq(events.id, seeded.past))
      await db
        .update(googleEventLinks)
        .set({ calendarId: OTHER_CALENDAR })
        .where(eq(googleEventLinks.eventId, seeded.plain))
      await db.update(events).set({ seriesId: elsewhere!.id }).where(eq(events.id, seeded.moved))
    })

    await sync([master, movedChild], 'token-756-race')

    expect(raced()).toBe(true)
    const [series] = await db
      .select({ id: eventSeries.id })
      .from(eventSeries)
      .where(and(eq(eventSeries.userId, OWNER), eq(eventSeries.title, 'Team sync')))
    expect(await rowById(seeded.past)).toMatchObject({ userId: OTHER, seriesId: null })
    expect(await rowById(seeded.plain)).toMatchObject({ userId: OWNER, seriesId: null })
    expect(await rowById(seeded.moved)).toMatchObject({ seriesId: elsewhere!.id })
    // The rest of the adoption still lands.
    for (const name of ['checkedIn', 'rdate'] as const) {
      expect(await rowById(seeded[name]), name).toMatchObject({ seriesId: series!.id })
    }
  })
})

describe('an RDATE series whose calendar is deselected moves to another calendar (#756, #377)', () => {
  /** What the second calendar's last run says it did. */
  const lastSummary = async () => {
    const [run] = await db
      .select({ summary: googleImportCalendars.lastSummary })
      .from(googleImportCalendars)
      .where(
        and(
          eq(googleImportCalendars.userId, OWNER),
          eq(googleImportCalendars.calendarId, OTHER_CALENDAR),
        ),
      )
    return run!.summary
  }

  it('takes its RDATE row with its master: the second calendar adds no row', async () => {
    await addCalendar(CALENDAR)
    await sync([master], 'token-756-a')
    const before = await ownRows()
    const [rdateRow] = await rowsAt(slots.rdate)
    expect(rdateRow).toBeDefined()
    await setImportCalendarSelected(OWNER, CALENDAR, false, new Date())

    await addCalendar(OTHER_CALENDAR)
    await sync([master], 'token-756-b', OTHER_CALENDAR)

    // The same row, rewritten from this calendar's copy: no second one beside it.
    expect((await rowsAt(slots.rdate)).map((row) => row.id)).toEqual([rdateRow!.id])
    // Its row holds that copy already, so the run counts no change.
    expect(await lastSummary()).toMatchObject({ created: 0, updated: 0, removed: 0 })
    // The series moves whole (#909): the same starts, one row each.
    const startsOf = (rows: { startAt: Date | null }[]) =>
      rows.map((row) => row.startAt!.getTime()).sort((a, b) => a - b)
    expect(startsOf(await ownRows())).toEqual(startsOf(before))
    expect(await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))).toHaveLength(1)
    const [moved] = await db
      .select({ etag: googleEventLinks.etag, state: googleEventLinks.state })
      .from(googleEventLinks)
      .where(
        and(
          eq(googleEventLinks.userId, OWNER),
          eq(googleEventLinks.calendarId, OTHER_CALENDAR),
          eq(googleEventLinks.eventId, rdateRow!.id),
        ),
      )
    expect(moved).toEqual({ etag: RDATE_ETAG, state: 'active' })

    // A master Google changed in nothing Cybond holds counts alone, not its RDATE row.
    await sync([{ ...master, etag: '"again"' }], 'token-756-c', OTHER_CALENDAR)
    expect(await lastSummary()).toMatchObject({ created: 0, updated: 1, removed: 0 })
  })
})

describe('the sweep past an RDATE on a rule day (#756)', () => {
  /** How far ahead the RDATE's day is: past the import's window, inside the sweep's. */
  const RDATE_DAYS_AHEAD = 60
  /** When the sweep runs, after the import. */
  const SWEEP_DAYS_LATER = 14
  /** The RDATE's hour: 15:00 UTC, on a day the daily 09:00 rule holds too. */
  const RDATE_HOUR = 15

  it("keeps that day's rule occurrence beside the RDATE's", async () => {
    const day = (Math.floor(REFERENCE_NOW / MS_PER_DAY) + RDATE_DAYS_AHEAD) * MS_PER_DAY
    const ruleSlot = new Date(day + START_MINUTES * MS_PER_MINUTE)
    const rdateSlot = new Date(day + RDATE_HOUR * MS_PER_HOUR)
    const daily: GoogleEvent = {
      ...master,
      id: 'daily756',
      iCalUID: 'daily756@example.test',
      summary: 'Stretch',
      recurrence: ['RRULE:FREQ=DAILY', `RDATE:${icalUtc(rdateSlot)}`],
    }
    await addCalendar(CALENDAR)
    await sync([daily], 'token-756-daily')
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
    expect(series!.startsAt).not.toBeNull()
    // The import placed the RDATE's row; its window stops before the rule's slot that day.
    expect(await rowsAt(rdateSlot)).toHaveLength(1)
    expect(await rowsAt(ruleSlot)).toEqual([])

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + SWEEP_DAYS_LATER * MS_PER_DAY })
    await generateEvents(OWNER)
    vi.useRealTimers()

    expect(await rowsAt(ruleSlot)).toEqual([expect.objectContaining({ seriesId: series!.id })])
    expect(await rowsAt(rdateSlot)).toHaveLength(1)
    for (const offset of [-MS_PER_DAY, MS_PER_DAY]) {
      expect(await rowsAt(new Date(ruleSlot.getTime() + offset))).toHaveLength(1)
    }
  })
})

describe('an occurrence of a series with a second time a day', () => {
  const BASE_MINUTES = next.getUTCHours() * 60 + next.getUTCMinutes()
  const SECOND_LATER_MIN = 60
  const second = later(slots.plain, SECOND_LATER_MIN * 60_000)
  const childId = `${MASTER}_${icalUtc(slots.plain)}`

  /** The synced series, given a second time whose Monday has a start of its own. */
  async function seedSecondTime(): Promise<void> {
    await db.delete(users).where(eq(users.id, OWNER))
    await db.insert(users).values({ id: OWNER, email: 'two@example.test', name: 'Owner' })
    await addCalendar(CALENDAR)
    await sync([{ ...master, recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'] }], 'two-1')
    const [base] = await rowsAt(slots.plain)
    const startMinutes = BASE_MINUTES + SECOND_LATER_MIN
    const [series] = await db
      .update(eventSeries)
      .set({
        slots: [{ slot: 1, startMinutes: startMinutes + 1, durationMin: 30 }],
        dayVariants: [{ weekday: 1, slot: 1, startMinutes }],
      })
      .where(eq(eventSeries.id, base!.seriesId!))
      .returning()
    await db.insert(events).values({
      userId: OWNER,
      seriesId: series!.id,
      seriesSlot: 1,
      title: 'Second',
      startAt: second,
      endAt: later(second, 30 * 60_000),
    })
  }

  it('Google cancels: the row at its own time goes, the second stays', async () => {
    await seedSecondTime()

    await sync(
      [
        {
          id: childId,
          status: 'cancelled',
          recurringEventId: MASTER,
          originalStartTime: utc(slots.plain),
        },
      ],
      'two-2',
    )

    expect(await rowsAt(slots.plain)).toEqual([])
    expect(await rowsAt(second)).toHaveLength(1)
  })

  it('Google moves it: that row moves, the second stays', async () => {
    await seedSecondTime()
    const moved = later(slots.plain, MOVE_MS)

    await sync(
      [
        {
          ...movedChild,
          id: childId,
          originalStartTime: utc(slots.plain),
          start: utc(moved),
          end: utc(later(moved, DURATION_MS)),
        },
      ],
      'two-2',
    )

    expect(await rowsAt(slots.plain)).toEqual([])
    expect(await rowsAt(second)).toHaveLength(1)
    expect(await rowsAt(moved)).toHaveLength(1)
  })
})
