import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The Google Calendar import tables (migration 0043_google_import,
// cybond-specs#44) on a real Postgres, applied from 0000 by the neon-http
// migrator like every migration here. The sync engine relies on these rules,
// so each one is shown holding: re-import upserts on the unique key, a link
// points at no more than one Cybond row, of the shape its kind names (a fallback
// master and a suppressed link point at none), a calendar is stored by its
// calendarList id and never by the `primary` alias, a link outlives the Cybond
// row it points at (so a resync never brings a deleted row back), each state
// change keeps one row per Google id, and the account and calendar-state deletes
// remove links but never the Cybond rows a calendar's links point at.

vi.mock('server-only', () => ({}))

import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { restoreImport } from '@/server/google-import/manage'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '0f000000-0000-4000-8000-00000000000f'
// The calendarList id of a primary calendar: the address, never the alias.
const CALENDAR = 'gcal-import@example.test'
const PRIMARY_ALIAS = 'primary'
const EXPANDED_THROUGH = new Date('2027-01-11T00:00:00Z')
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

async function linkOf(googleEventId: string): Promise<typeof googleEventLinks.$inferSelect> {
  const [row] = await db
    .select()
    .from(googleEventLinks)
    .where(eq(googleEventLinks.googleEventId, googleEventId))
  return row!
}

/**
 * A bare upsert on the link key that rewrites only `etag`. Not the sync's own:
 * that one rewrites every column and only on an `active` link
 * (`google-import-sync.pg.test.ts`, "a link suppressed mid-run keeps every stored column: the upsert updates
 * active links only").
 */
async function upsertOnLinkKey(fields: NewLink): Promise<void> {
  await db
    .insert(googleEventLinks)
    .values(fields)
    .onConflictDoUpdate({
      target: [
        googleEventLinks.userId,
        googleEventLinks.calendarId,
        googleEventLinks.googleEventId,
      ],
      set: { etag: fields.etag },
    })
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

  it('refuses the primary alias as a calendar id', async () => {
    const alias = db
      .insert(googleImportCalendars)
      .values({ userId: OWNER, calendarId: PRIMARY_ALIAS, summary: 'Me', accessRole: 'owner' })
    expect(await sqlStateOf(alias)).toBe(CHECK_VIOLATION)
  })

  it('reads a null adoption cursor on a row written without it, and keeps it after its link goes (0051)', async () => {
    const [before] = await db.select().from(googleImportCalendars)
    expect(before!.adoptCursorReleasedAt).toBeNull()
    expect(before!.adoptCursorLinkId).toBeNull()
    const eventId = await newEvent()
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'cursor-0051', kind: 'event', eventId }))
    const { id } = await linkOf('cursor-0051')
    const releasedAt = new Date('2026-12-12T17:09:00.000Z')
    await db
      .update(googleImportCalendars)
      .set({ adoptCursorReleasedAt: releasedAt, adoptCursorLinkId: id })
      .where(eq(googleImportCalendars.userId, OWNER))
    // No FK: a cursor position outlives the link it last named.
    await db.delete(googleEventLinks).where(eq(googleEventLinks.id, id))
    const [after] = await db.select().from(googleImportCalendars)
    expect(after!.adoptCursorReleasedAt?.toISOString()).toBe(releasedAt.toISOString())
    expect(after!.adoptCursorLinkId).toBe(id)
    const columns = await db.execute<{ column_name: string; data_type: string }>(
      sql`SELECT column_name, data_type FROM information_schema.columns
          WHERE table_name = 'google_import_calendars' AND column_name LIKE 'adopt_cursor_%'
          ORDER BY column_name`,
    )
    expect(columns.rows).toEqual([
      { column_name: 'adopt_cursor_link_id', data_type: 'uuid' },
      { column_name: 'adopt_cursor_released_at', data_type: 'timestamp with time zone' },
    ])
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

  it('points at no more than one Cybond row, of the shape its kind names', async () => {
    const seriesId = await newSeries()
    const eventId = await newEvent()
    const both = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'both', kind: 'event', eventId, seriesId }))
    expect(await sqlStateOf(both)).toBe(CHECK_VIOLATION)
    const suppressedWithTarget = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'none', kind: 'event', state: 'suppressed', eventId }))
    expect(await sqlStateOf(suppressedWithTarget)).toBe(CHECK_VIOLATION)
    const unknownState = db.execute(
      sql`INSERT INTO google_event_links (user_id, calendar_id, google_event_id, kind, etag, state)
          VALUES (${OWNER}, ${CALENDAR}, 'odd', 'event', '"1"', 'paused')`,
    )
    expect(await sqlStateOf(unknownState)).toBe(CHECK_VIOLATION)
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
    const cancelledOnEvent = db.insert(googleEventLinks).values(
      link({
        googleEventId: INSTANCE,
        kind: 'cancelled',
        eventId,
        recurringEventId: MASTER,
        originalStartAt: ORIGINAL_START,
      }),
    )
    expect(await sqlStateOf(cancelledOnEvent)).toBe(CHECK_VIOLATION)
    expect(await linkCount()).toBe(0)
  })

  it('keeps a fallback master with no target, and its expanded instances', async () => {
    await db.insert(googleEventLinks).values(
      link({
        googleEventId: MASTER,
        kind: 'fallback',
        expandedThrough: EXPANDED_THROUGH,
      }),
    )
    await db.insert(googleEventLinks).values(
      link({
        googleEventId: INSTANCE,
        kind: 'instance',
        eventId: await newEvent(),
        recurringEventId: MASTER,
        originalStartAt: ORIGINAL_START,
      }),
    )
    const [master] = await db
      .select({ expandedThrough: googleEventLinks.expandedThrough })
      .from(googleEventLinks)
      .where(eq(googleEventLinks.googleEventId, MASTER))
    expect(master!.expandedThrough).toEqual(EXPANDED_THROUGH)
    expect(await linkCount()).toBe(2)
  })

  it('refuses a fallback master with a target or a slot, and expansion on other kinds', async () => {
    const seriesId = await newSeries()
    const eventId = await newEvent()
    const withEvent = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'fb-event', kind: 'fallback', eventId }))
    expect(await sqlStateOf(withEvent)).toBe(CHECK_VIOLATION)
    const withSeries = db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'fb-series', kind: 'fallback', seriesId }))
    expect(await sqlStateOf(withSeries)).toBe(CHECK_VIOLATION)
    const withSlot = db.insert(googleEventLinks).values(
      link({
        googleEventId: 'fb-slot',
        kind: 'fallback',
        recurringEventId: MASTER,
        originalStartAt: ORIGINAL_START,
      }),
    )
    expect(await sqlStateOf(withSlot)).toBe(CHECK_VIOLATION)
    const expandedEvent = db.insert(googleEventLinks).values(
      link({
        googleEventId: 'one-off',
        kind: 'event',
        eventId,
        expandedThrough: EXPANDED_THROUGH,
      }),
    )
    expect(await sqlStateOf(expandedEvent)).toBe(CHECK_VIOLATION)
    const expandedSeries = db.insert(googleEventLinks).values(
      link({
        googleEventId: MASTER,
        kind: 'series',
        seriesId,
        expandedThrough: EXPANDED_THROUGH,
      }),
    )
    expect(await sqlStateOf(expandedSeries)).toBe(CHECK_VIOLATION)
    expect(await linkCount()).toBe(0)
  })

  it('refuses the primary alias as a link calendar id', async () => {
    // The CHECK fires before the calendar foreign key, so the alias is refused
    // as itself (23514), not as a missing calendar (23503).
    const alias = db.insert(googleEventLinks).values({
      ...link({ googleEventId: 'a', kind: 'event', eventId: await newEvent() }),
      calendarId: PRIMARY_ALIAS,
    })
    expect(await sqlStateOf(alias)).toBe(CHECK_VIOLATION)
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

  it('needs a calendar state row; removing it cascades to its links and keeps the Cybond rows', async () => {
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

  it('a first-sync match is a suppressed link with no target, and the event stays', async () => {
    const existing = await newEvent('Dentist')
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'matched', kind: 'event', state: 'suppressed' }))
    expect(await linkOf('matched')).toMatchObject({ state: 'suppressed', eventId: null })
    expect(await db.select().from(events).where(eq(events.id, existing))).toHaveLength(1)
  })

  it('deleting the event keeps its link, with no target', async () => {
    const eventId = await newEvent()
    await db.insert(googleEventLinks).values(link({ googleEventId: 'a', kind: 'event', eventId }))
    // ON DELETE SET NULL is an UPDATE that the CHECKs see: the delete must pass.
    await db.delete(events).where(eq(events.id, eventId))
    expect(await linkOf('a')).toMatchObject({ kind: 'event', state: 'active', eventId: null })
    expect(await linkCount()).toBe(1)
  })

  it('refuses a kind it does not know', async () => {
    const unknownKind = db.execute(
      sql`INSERT INTO google_event_links (user_id, calendar_id, google_event_id, kind, etag)
          VALUES (${OWNER}, ${CALENDAR}, 'odd', 'future', '"1"')`,
    )
    expect(await sqlStateOf(unknownKind)).toBe(CHECK_VIOLATION)
    expect(await linkCount()).toBe(0)
  })

  it('keeps a suppression kind it knows, or none, and refuses one it does not (0058)', async () => {
    await db.insert(googleEventLinks).values([
      link({
        googleEventId: 'matched',
        kind: 'event',
        state: 'suppressed',
        suppression: 'match',
      }),
      link({ googleEventId: 'gone', kind: 'event', state: 'suppressed', suppression: 'deleted' }),
      link({ googleEventId: 'live', kind: 'event' }),
    ])
    expect(await linkOf('live')).toMatchObject({ suppression: null })
    const unknownSuppression = db.execute(
      sql`INSERT INTO google_event_links (user_id, calendar_id, google_event_id, kind, state, suppression, etag)
          VALUES (${OWNER}, ${CALENDAR}, 'odd', 'event', 'suppressed', 'forgotten', '"1"')`,
    )
    expect(await sqlStateOf(unknownSuppression)).toBe(CHECK_VIOLATION)
    expect(await linkCount()).toBe(3)
  })

  it("deleting an override's and an instance's event keeps both links, with no target", async () => {
    await db.insert(googleEventLinks).values([
      link({
        googleEventId: INSTANCE,
        kind: 'override',
        eventId: await newEvent('Moved run'),
        recurringEventId: MASTER,
        originalStartAt: ORIGINAL_START,
      }),
      link({ googleEventId: 'fallback1', kind: 'fallback' }),
      link({
        googleEventId: 'fallback1_20261214T090000Z',
        kind: 'instance',
        eventId: await newEvent('Team sync'),
        recurringEventId: 'fallback1',
        originalStartAt: ORIGINAL_START,
      }),
    ])
    // SET NULL is an UPDATE the kind-shape and target-count CHECKs see: both deletes pass.
    await db.delete(events).where(eq(events.userId, OWNER))
    expect(await linkOf(INSTANCE)).toMatchObject({ kind: 'override', eventId: null })
    expect(await linkOf('fallback1_20261214T090000Z')).toMatchObject({
      kind: 'instance',
      eventId: null,
    })
    expect(await linkCount()).toBe(3)
  })

  it('deleting the series keeps its master, cancelled and override links', async () => {
    const seriesId = await newSeries()
    const [kept] = await db
      .insert(events)
      .values({ userId: OWNER, title: 'Moved run', seriesId })
      .returning({ id: events.id })
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: MASTER, kind: 'series', seriesId }))
    await db.insert(googleEventLinks).values([
      link({
        googleEventId: INSTANCE,
        kind: 'override',
        eventId: kept!.id,
        recurringEventId: MASTER,
        originalStartAt: ORIGINAL_START,
      }),
      link({
        googleEventId: `${MASTER}_20261221T090000Z`,
        kind: 'cancelled',
        seriesId,
        recurringEventId: MASTER,
        originalStartAt: new Date('2026-12-21T09:00:00Z'),
      }),
    ])
    await db.delete(eventSeries).where(eq(eventSeries.id, seriesId))
    expect(await linkCount()).toBe(3)
    expect(await linkOf(MASTER)).toMatchObject({ seriesId: null, state: 'active' })
    expect(await linkOf(`${MASTER}_20261221T090000Z`)).toMatchObject({ seriesId: null })
    // events.series_id is SET NULL: the override's event stays, and so does its link.
    expect(await linkOf(INSTANCE)).toMatchObject({ eventId: kept!.id })
  })

  it('deselecting detaches the links and keeps their targets and the state row', async () => {
    const eventId = await newEvent()
    await db.insert(googleEventLinks).values(link({ googleEventId: 'a', kind: 'event', eventId }))
    await db
      .update(googleImportCalendars)
      .set({ selected: false })
      .where(eq(googleImportCalendars.userId, OWNER))
    await db
      .update(googleEventLinks)
      .set({ state: 'detached' })
      .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.calendarId, CALENDAR)))
    expect(await linkOf('a')).toMatchObject({ state: 'detached', eventId })
    expect(await db.select().from(googleImportCalendars)).toHaveLength(1)
    // A detached link's event can still be deleted.
    await db.delete(events).where(eq(events.id, eventId))
    expect(await linkOf('a')).toMatchObject({ state: 'detached', eventId: null })
  })

  it('restoring a calendar clears its deleted suppressions and target-less non-fallback links, and only its own', async () => {
    await db.insert(googleImportCalendars).values({
      userId: OWNER,
      calendarId: 'work@example.test',
      summary: 'Work',
      accessRole: 'owner',
    })
    const deleted = await newEvent()
    await db.insert(googleEventLinks).values([
      link({ googleEventId: 'skip', kind: 'event', state: 'suppressed', suppression: 'deleted' }),
      link({ googleEventId: 'live', kind: 'event', eventId: await newEvent() }),
      link({ googleEventId: 'deleted', kind: 'event', state: 'detached', eventId: deleted }),
      link({ googleEventId: MASTER, kind: 'fallback', expandedThrough: EXPANDED_THROUGH }),
      {
        ...link({ googleEventId: 'other', kind: 'event', state: 'suppressed' }),
        calendarId: 'work@example.test',
      },
    ])
    // The person deletes a detached link's event: target-less, not yet marked suppressed.
    await db.delete(events).where(eq(events.id, deleted))
    await restoreImport(OWNER, CALENDAR, new Date())
    const left = await db.select({ id: googleEventLinks.googleEventId }).from(googleEventLinks)
    expect(left.map((row) => row.id).sort()).toEqual([MASTER, 'live', 'other'])
    expect(await linkOf(MASTER)).toMatchObject({ kind: 'fallback', expandedThrough: null })
  })

  it('the link key keeps one row per Google id: an upsert rewrites a suppressed or detached link in place', async () => {
    const eventId = await newEvent()
    await db
      .insert(googleEventLinks)
      .values([
        link({ googleEventId: 'skip', kind: 'event', state: 'suppressed' }),
        link({ googleEventId: 'kept', kind: 'event', state: 'detached', eventId }),
      ])
    await upsertOnLinkKey(link({ googleEventId: 'skip', kind: 'event', etag: '"2"' }))
    await upsertOnLinkKey(link({ googleEventId: 'kept', kind: 'event', etag: '"2"' }))
    expect(await linkCount()).toBe(2)
    expect(await linkOf('skip')).toMatchObject({ state: 'suppressed', eventId: null, etag: '"2"' })
    expect(await linkOf('kept')).toMatchObject({ state: 'detached', eventId, etag: '"2"' })
  })

  it('goes with its owner: deleting the user removes its calendars and links', async () => {
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'b', kind: 'event', eventId: await newEvent() }))
    await db.delete(users).where(eq(users.id, OWNER))
    expect(await linkCount()).toBe(0)
    expect(await db.select().from(googleImportCalendars)).toHaveLength(0)
  })

  it('reads a null iCalUID and release stamp on a link written without them, and indexes the iCalUID per user (0050)', async () => {
    const eventId = await newEvent()
    await db
      .insert(googleEventLinks)
      .values(link({ googleEventId: 'pre-0050', kind: 'event', eventId }))
    const before = await linkOf('pre-0050')
    expect(before.icalUid).toBeNull()
    expect(before.releasedAt).toBeNull()
    const releasedAt = new Date('2026-12-12T15:00:00.000Z')
    await db
      .update(googleEventLinks)
      .set({ icalUid: 'meeting-uid@example.test', releasedAt })
      .where(eq(googleEventLinks.googleEventId, 'pre-0050'))
    const after = await linkOf('pre-0050')
    expect(after.icalUid).toBe('meeting-uid@example.test')
    expect(after.releasedAt?.toISOString()).toBe(releasedAt.toISOString())
    const indexes = await db.execute<{ indexdef: string }>(
      sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'google_event_links_user_ical_uid_idx'`,
    )
    expect(indexes.rows.map((row) => row.indexdef)).toEqual([
      expect.stringMatching(/\(user_id, ical_uid\) WHERE \(ical_uid IS NOT NULL\)$/),
    ])
  })
})
