import { beforeAll, describe, expect, it, vi } from 'vitest'

// A rebuild that spares a Google-linked override must not also put a new
// occurrence on that override's instant (#475, docs/agents/google-import.md),
// against a real Postgres. Two rebuilds spare linked rows: a rule edit made in
// Cybond (`editRule`, src/server/core/series.ts) and a sync that writes a
// changed master from Google (`planSync`, src/server/google-import/plan.ts).
// Each is run on a daily 06:00 UTC series whose override Google moved to
// 08:00, and the rule is then moved to 08:00 too: the new rule's slot on the
// override's day is the override's own instant, which must hold one row. The
// sync also gets a new override in the same run as the rule change, whose row
// the batch inserts. A sync that brings only a new override, moved onto the
// next day's regular slot, leaves that slot to the override alone (#520), and
// so does one that moves an existing override there (#525). Only `next/cache`,
// `server-only` and the Google read client are mocked; the series, the
// calendar and the links are seeded as the sync stores them.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '47500000-0000-4000-8000-000000000475'
const CAL = 'person@example.com'
const MASTER = 'gym0475'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const START_MINUTES = 6 * 60
const DURATION_MIN = 30
/** Google moved the overridden instance two hours later, to 08:00. */
const OVERRIDE_MOVE_MS = 2 * MS_PER_HOUR
/** The new rule: 08:00, the override's own time of day. */
const MOVED_START_MINUTES = START_MINUTES + OVERRIDE_MOVE_MS / MS_PER_MINUTE
/** Upcoming occurrences, counted from the first: days ahead, clear of today. */
const OVERRIDE_INDEX = 5
/** The instance Google overrides in the same run as the rule change. */
const NEW_OVERRIDE_INDEX = 9
/** The sync token a seeded calendar holds, so a sync lists changes only. */
const SEEDED_SYNC_TOKEN = 'token-seeded'

interface Occurrence {
  readonly id: string
  readonly startAt: Date
}

interface Seeded {
  readonly id: string
  readonly master: string
  readonly first: Date
  readonly overrideId: string
  readonly overrideStart: Date
  /** The 06:00 slot of an instance no link holds yet. */
  readonly laterSlot: Date
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-linked@example.test', name: 'Owner', username: 'pg_linked' })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
    syncToken: SEEDED_SYNC_TOKEN,
  })
})

async function pendingOf(seriesId: string): Promise<Occurrence[]> {
  const rows = await db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(
      and(
        eq(events.userId, OWNER),
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
  return rows.map((row) => ({ id: row.id, startAt: row.startAt! }))
}

/**
 * A daily 06:00 UTC series as a sync leaves an imported one, with one
 * instance overridden: Google moved it to 08:00, and its event stands there,
 * linked. `master` keeps each series' Google ids apart.
 */
async function seedImported(title: string, master: string): Promise<Seeded> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const upcoming = await pendingOf(id)
  const override = upcoming[OVERRIDE_INDEX]!
  const overrideStart = new Date(override.startAt.getTime() + OVERRIDE_MOVE_MS)
  await db
    .update(events)
    .set({
      title: `${title} (moved)`,
      startAt: overrideStart,
      endAt: new Date(overrideStart.getTime() + DURATION_MIN * MS_PER_MINUTE),
    })
    .where(eq(events.id, override.id))
  const link = { userId: OWNER, calendarId: CAL, etag: '"e1"' }
  await db.insert(googleEventLinks).values([
    // Google always sends an iCalUID: without one the next run would list in full (#377).
    {
      ...link,
      googleEventId: master,
      kind: 'series',
      seriesId: id,
      icalUid: `${master}@example.test`,
    },
    {
      ...link,
      googleEventId: `${master}_override`,
      kind: 'override',
      eventId: override.id,
      recurringEventId: master,
      originalStartAt: override.startAt,
    },
  ])
  return {
    id,
    master,
    first: upcoming[0]!.startAt,
    overrideId: override.id,
    overrideStart,
    laterSlot: upcoming[NEW_OVERRIDE_INDEX]!.startAt,
  }
}

function utc(instant: Date): { readonly dateTime: string; readonly timeZone: string } {
  return { dateTime: instant.toISOString(), timeZone: 'UTC' }
}

/** Google's master of a seeded series, changed to daily at 08:00 from its first day. */
function movedMaster(seeded: Seeded, title: string): GoogleEvent {
  const start = new Date(seeded.first.getTime() + OVERRIDE_MOVE_MS)
  return {
    id: seeded.master,
    etag: '"e2"',
    status: 'confirmed',
    summary: title,
    start: utc(start),
    end: utc(new Date(start.getTime() + DURATION_MIN * MS_PER_MINUTE)),
    recurrence: ['RRULE:FREQ=DAILY'],
    iCalUID: `${seeded.master}@example.test`,
  }
}

/** A new override of the instance at `slot`: Google moved it to 08:00 that day. */
function newOverride(seeded: Seeded, title: string, slot: Date): GoogleEvent {
  const start = new Date(slot.getTime() + OVERRIDE_MOVE_MS)
  return {
    id: `${seeded.master}_later`,
    etag: '"o1"',
    status: 'confirmed',
    summary: `${title} (late)`,
    recurringEventId: seeded.master,
    originalStartTime: utc(slot),
    start: utc(start),
    end: utc(new Date(start.getTime() + DURATION_MIN * MS_PER_MINUTE)),
  }
}

async function sync(items: GoogleEvent[]): Promise<void> {
  read.listGoogleEvents.mockResolvedValueOnce({
    kind: 'events',
    events: items,
    nextSyncToken: SEEDED_SYNC_TOKEN,
  })
  read.listGoogleInstances.mockResolvedValue([])
  expect(await syncGoogleCalendar(OWNER, CAL, new Date())).toMatchObject({ kind: 'synced' })
}

/** The ids of the series' pending rows standing at `instant`. */
function idsAt(rows: readonly Occurrence[], instant: Date): string[] {
  return rows.filter((row) => row.startAt.getTime() === instant.getTime()).map((row) => row.id)
}

/** The series was rebuilt at 08:00: one row a day, the days around `day` included. */
function expectRebuiltAround(rows: readonly Occurrence[], day: Date): void {
  for (const near of [day.getTime() - MS_PER_DAY, day.getTime() + MS_PER_DAY]) {
    expect(idsAt(rows, new Date(near))).toHaveLength(1)
  }
  const starts = rows.map((row) => row.startAt.getTime())
  expect(new Set(starts).size).toBe(starts.length)
  for (const start of starts) expect(start % MS_PER_DAY).toBe(MOVED_START_MINUTES * MS_PER_MINUTE)
}

describe('a rebuild that spares a linked override leaves its instant to it (#475)', () => {
  it('a rule edit in Cybond onto the override’s time puts no row beside it', async () => {
    const seeded = await seedImported('Gym, rule edit', `${MASTER}a`)

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      startMinutes: MOVED_START_MINUTES,
    })

    expect(result).toHaveProperty('data')
    const after = await pendingOf(seeded.id)
    expect(idsAt(after, seeded.overrideStart)).toEqual([seeded.overrideId])
    expectRebuiltAround(after, seeded.overrideStart)
  })

  it('a sync of Google’s rule change onto the override’s time puts no row beside it', async () => {
    const title = 'Gym, synced rule change'
    const seeded = await seedImported(title, `${MASTER}b`)

    await sync([movedMaster(seeded, title)])

    const after = await pendingOf(seeded.id)
    expect(idsAt(after, seeded.overrideStart)).toEqual([seeded.overrideId])
    expectRebuiltAround(after, seeded.overrideStart)
    const [link] = await db
      .select()
      .from(googleEventLinks)
      .where(
        and(
          eq(googleEventLinks.userId, OWNER),
          eq(googleEventLinks.googleEventId, `${seeded.master}_override`),
        ),
      )
    expect(link).toMatchObject({ state: 'active', eventId: seeded.overrideId })
  })

  it('a sync that brings a new override with the rule change puts no row beside it', async () => {
    const title = 'Gym, new override in the same run'
    const seeded = await seedImported(title, `${MASTER}c`)
    const laterStart = new Date(seeded.laterSlot.getTime() + OVERRIDE_MOVE_MS)

    await sync([movedMaster(seeded, title), newOverride(seeded, title, seeded.laterSlot)])

    const after = await pendingOf(seeded.id)
    const [link] = await db
      .select({ eventId: googleEventLinks.eventId, state: googleEventLinks.state })
      .from(googleEventLinks)
      .where(
        and(
          eq(googleEventLinks.userId, OWNER),
          eq(googleEventLinks.googleEventId, `${seeded.master}_later`),
        ),
      )
    expect(link).toMatchObject({ state: 'active' })
    expect(idsAt(after, laterStart)).toEqual([link!.eventId])
    expect(idsAt(after, seeded.overrideStart)).toEqual([seeded.overrideId])
    expectRebuiltAround(after, laterStart)
  })

  it('a sync that brings only a new override onto the next day’s slot leaves one row there (#520)', async () => {
    const title = 'Gym, override onto a slot'
    const seeded = await seedImported(title, `${MASTER}d`)
    const nextSlot = new Date(seeded.laterSlot.getTime() + MS_PER_DAY)
    const moved = newOverride(seeded, title, seeded.laterSlot)

    await sync([
      {
        ...moved,
        start: utc(nextSlot),
        end: utc(new Date(nextSlot.getTime() + DURATION_MIN * MS_PER_MINUTE)),
      },
    ])

    const after = await pendingOf(seeded.id)
    const [link] = await db
      .select({ eventId: googleEventLinks.eventId, state: googleEventLinks.state })
      .from(googleEventLinks)
      .where(
        and(
          eq(googleEventLinks.userId, OWNER),
          eq(googleEventLinks.googleEventId, `${seeded.master}_later`),
        ),
      )
    expect(link).toMatchObject({ state: 'active' })
    expect(idsAt(after, nextSlot)).toEqual([link!.eventId])
    expect(idsAt(after, seeded.laterSlot)).toEqual([])
    expect(idsAt(after, seeded.overrideStart)).toEqual([seeded.overrideId])
  })

  it('a sync moving an existing override onto the next slot leaves one row (#525)', async () => {
    const title = 'Gym, override moved again'
    const seeded = await seedImported(title, `${MASTER}e`)
    const original = new Date(seeded.overrideStart.getTime() - OVERRIDE_MOVE_MS)
    const nextSlot = new Date(original.getTime() + MS_PER_DAY)
    expect(idsAt(await pendingOf(seeded.id), nextSlot)).toHaveLength(1)

    await sync([
      {
        id: `${seeded.master}_override`,
        etag: '"e2"',
        status: 'confirmed',
        summary: `${title} (moved)`,
        recurringEventId: seeded.master,
        originalStartTime: utc(original),
        start: utc(nextSlot),
        end: utc(new Date(nextSlot.getTime() + DURATION_MIN * MS_PER_MINUTE)),
      },
    ])

    const after = await pendingOf(seeded.id)
    expect(idsAt(after, nextSlot)).toEqual([seeded.overrideId])
    expect(idsAt(after, seeded.overrideStart)).toEqual([])
    expect(idsAt(after, original)).toEqual([])
    const [link] = await db
      .select({ eventId: googleEventLinks.eventId, state: googleEventLinks.state })
      .from(googleEventLinks)
      .where(
        and(
          eq(googleEventLinks.userId, OWNER),
          eq(googleEventLinks.googleEventId, `${seeded.master}_override`),
        ),
      )
    expect(link).toEqual({ state: 'active', eventId: seeded.overrideId })
  })
})
