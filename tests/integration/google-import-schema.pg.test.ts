import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The Google Calendar import tables (migration 0043_google_import,
// cybond-specs#44) on a real Postgres, applied from 0000 by the neon-http
// migrator like every migration here. The sync engine relies on these rules,
// so each one is shown holding: re-import upserts on the unique key, a link
// points at exactly one Cybond row of the shape its kind names, and the delete
// rules (account, calendar state, event and series) remove links but never the
// Cybond rows a calendar's links point at.

vi.mock('server-only', () => ({}))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '0f000000-0000-4000-8000-00000000000f'
const CALENDAR = 'primary'
const MASTER = 'abc123master'
const INSTANCE = `${MASTER}_20261214T090000Z`
const ORIGINAL_START = new Date('2026-12-14T09:00:00Z')
const UNIQUE_VIOLATION = '23505'
const CHECK_VIOLATION = '23514'
const FOREIGN_KEY_VIOLATION = '23503'
const WEEKLY_START_MINUTES = 540
const WEEKLY_DURATION_MIN = 60
const LONGEST_ERROR = 200

type NewLink = typeof googleEventLinks.$inferInsert

/** The Postgres SQLSTATE a write failed with, wherever the driver put it. */
async function sqlStateOf(write: Promise<unknown>): Promise<string | undefined> {
  try {
    await write
  } catch (error) {
    let current: unknown = error
    while (current && typeof current === 'object') {
      const code = (current as { code?: unknown }).code
      if (typeof code === 'string') return code
      current = (current as { cause?: unknown }).cause
    }
    throw error
  }
  return undefined
}

async function newEvent(title = 'Imported'): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({ userId: OWNER, title })
    .returning({ id: events.id })
  return row!.id
}

async function newSeries(): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Morning run',
      freq: 'weekly',
      weekdays: [1],
      startMinutes: WEEKLY_START_MINUTES,
      durationMin: WEEKLY_DURATION_MIN,
      timeZone: 'UTC',
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

function link(
  fields: Omit<NewLink, 'userId' | 'calendarId' | 'etag'> & { etag?: string },
): NewLink {
  return { userId: OWNER, calendarId: CALENDAR, etag: '"1"', ...fields }
}

async function linkCount(): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(googleEventLinks)
  return row!.n
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await db.delete(users).where(eq(users.id, OWNER))
  await db.insert(users).values({ id: OWNER, email: 'gcal-import@example.test' })
  await db
    .insert(googleImportCalendars)
    .values({ userId: OWNER, calendarId: CALENDAR, summary: 'Me', accessRole: 'owner' })
})

describe('google_import_calendars', () => {
  it('starts unselected, with no token, and keeps one row per person and calendar', async () => {
    const [row] = await db.select().from(googleImportCalendars)
    expect(row).toMatchObject({ selected: false, isPrimary: false, syncToken: null })
    expect(row!.firstSyncedAt).toBeNull()
    const again = db
      .insert(googleImportCalendars)
      .values({ userId: OWNER, calendarId: CALENDAR, summary: 'Me', accessRole: 'owner' })
    expect(await sqlStateOf(again)).toBe(UNIQUE_VIOLATION)
  })

  it('checks the access role and the stored error length', async () => {
    const role = db.execute(
      sql`UPDATE google_import_calendars SET access_role = 'admin' WHERE user_id = ${OWNER}`,
    )
    expect(await sqlStateOf(role)).toBe(CHECK_VIOLATION)
    const tooLong = db
      .update(googleImportCalendars)
      .set({ lastError: 'x'.repeat(LONGEST_ERROR + 1) })
      .where(eq(googleImportCalendars.userId, OWNER))
    expect(await sqlStateOf(tooLong)).toBe(CHECK_VIOLATION)
  })
})

describe('google_event_links', () => {
  it('upserts on (user, calendar, Google id), and a master and its instance both fit', async () => {
    const seriesId = await newSeries()
    const eventId = await newEvent()
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: MASTER, kind: 'series', seriesId }))
    await db.insert(googleEventLinks).values(
      link({
        googleEventId: INSTANCE,
        kind: 'override',
        eventId,
        recurringEventId: MASTER,
        originalStartAt: ORIGINAL_START,
      }),
    )
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: MASTER, kind: 'series', seriesId, etag: '"2"' }))
      .onConflictDoUpdate({
        target: [
          googleEventLinks.userId,
          googleEventLinks.calendarId,
          googleEventLinks.googleEventId,
        ],
        set: { etag: '"2"' },
      })
    expect(await linkCount()).toBe(2)
    const [master] = await db
      .select({ etag: googleEventLinks.etag })
      .from(googleEventLinks)
      .where(eq(googleEventLinks.googleEventId, MASTER))
    expect(master!.etag).toBe('"2"')
  })

  it('needs exactly one Cybond target, of the shape its kind names', async () => {
    const seriesId = await newSeries()
    const eventId = await newEvent()
    const both = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'both', kind: 'event', eventId, seriesId }))
    expect(await sqlStateOf(both)).toBe(CHECK_VIOLATION)
    const neither = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'none', kind: 'event' }))
    expect(await sqlStateOf(neither)).toBe(CHECK_VIOLATION)
    const eventAsSeries = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'wrong', kind: 'series', eventId }))
    expect(await sqlStateOf(eventAsSeries)).toBe(CHECK_VIOLATION)
    const overrideWithoutSlot = db
      .insert(googleEventLinks)
      .values(
        link({ googleEventId: INSTANCE, kind: 'override', eventId, recurringEventId: MASTER }),
      )
    expect(await sqlStateOf(overrideWithoutSlot)).toBe(CHECK_VIOLATION)
    const exdatesOnEvent = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'one-off', kind: 'event', eventId, exdates: ['x'] }))
    expect(await sqlStateOf(exdatesOnEvent)).toBe(CHECK_VIOLATION)
    const matchedSeries = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: MASTER, kind: 'series', seriesId, matchedExisting: true }))
    expect(await sqlStateOf(matchedSeries)).toBe(CHECK_VIOLATION)
    expect(await linkCount()).toBe(0)
  })

  it('links one Google item per Cybond event and one master per series', async () => {
    const seriesId = await newSeries()
    const eventId = await newEvent()
    await db.insert(googleEventLinks).values(link({ googleEventId: 'a', kind: 'event', eventId }))
    const secondEventLink = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'b', kind: 'event', eventId }))
    expect(await sqlStateOf(secondEventLink)).toBe(UNIQUE_VIOLATION)
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: MASTER, kind: 'series', seriesId }))
    const secondMaster = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'other-master', kind: 'series', seriesId }))
    expect(await sqlStateOf(secondMaster)).toBe(UNIQUE_VIOLATION)
    // Cancelled slots of the same series are many.
    for (const day of ['14', '21']) {
      await db.insert(googleEventLinks).values(
        link({
          googleEventId: `${MASTER}_202612${day}T090000Z`,
          kind: 'cancelled',
          seriesId,
          recurringEventId: MASTER,
          originalStartAt: new Date(`2026-12-${day}T09:00:00Z`),
        }),
      )
    }
    expect(await linkCount()).toBe(4)
  })

  it('needs a calendar state row, and removing it keeps the Cybond rows', async () => {
    const eventId = await newEvent()
    const orphan = db
      .insert(googleEventLinks)
      .values({ ...link({ googleEventId: 'a', kind: 'event', eventId }), calendarId: 'unknown' })
    expect(await sqlStateOf(orphan)).toBe(FOREIGN_KEY_VIOLATION)
    await db.insert(googleEventLinks).values(link({ googleEventId: 'a', kind: 'event', eventId }))
    await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
    expect(await linkCount()).toBe(0)
    expect(await db.select().from(events).where(eq(events.id, eventId))).toHaveLength(1)
  })

  it('goes with its event, its series and its owner', async () => {
    const seriesId = await newSeries()
    const eventId = await newEvent()
    await db.insert(googleEventLinks).values(link({ googleEventId: 'a', kind: 'event', eventId }))
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: MASTER, kind: 'series', seriesId }))
    await db.delete(events).where(eq(events.id, eventId))
    expect(await linkCount()).toBe(1)
    await db.delete(eventSeries).where(eq(eventSeries.id, seriesId))
    expect(await linkCount()).toBe(0)
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'b', kind: 'event', eventId: await newEvent() }))
    await db.delete(users).where(eq(users.id, OWNER))
    expect(await linkCount()).toBe(0)
    expect(await db.select().from(googleImportCalendars)).toHaveLength(0)
  })
})
