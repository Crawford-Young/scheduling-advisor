import { beforeAll, describe, expect, it, vi } from 'vitest'

// A rule edit on an IMPORTED series against a real Postgres (#416,
// docs/agents/google-import.md). The edit rebuilds the series' upcoming
// occurrences, and must keep what Google holds: no occurrence on a slot Google
// skips (an EXDATE, a cancelled instance, an override's original slot), and
// the override's own event left in place with its link. Only `next/cache` and
// `server-only` are mocked; the series, the calendar and the links are seeded
// as the sync stores them.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '4c000000-0000-4000-8000-00000000004c'
const CAL = 'person@example.com'
const MASTER = 'gym0416'
const MS_PER_MINUTE = 60_000
const START_MINUTES = 6 * 60
const OLD_DURATION_MIN = 30
/** The edit: a longer session at the same time, so every slot keeps its instant. */
const NEW_DURATION_MIN = 45
/** Upcoming occurrences, counted from the first: days ahead, clear of today. */
const EXDATE_INDEX = 3
const CANCELLED_INDEX = 5
const OVERRIDE_INDEX = 7
/** Google moved the overridden instance two hours later. */
const OVERRIDE_MOVE_MS = 120 * MS_PER_MINUTE

interface Seeded {
  readonly id: string
  readonly exdate: Date
  readonly cancelled: Date
  readonly overrideSlot: Date
  readonly overrideId: string
  readonly overrideStart: Date
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-import@example.test', name: 'Owner', username: 'pg_import' })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
})

async function upcomingOf(seriesId: string) {
  return db
    .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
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

/**
 * A daily 06:00 UTC series as a sync leaves an imported one: its master link
 * holds one EXDATE, one instance is cancelled, and one is an override whose
 * event Google moved. No occurrence sits on any of the three original slots.
 * `master` keeps each series' Google ids apart (the link key is per calendar).
 */
async function seedImported(title: string, master: string): Promise<Seeded> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: START_MINUTES,
    durationMin: OLD_DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const upcoming = await upcomingOf(id)
  const exdate = upcoming[EXDATE_INDEX]!
  const cancelled = upcoming[CANCELLED_INDEX]!
  const override = upcoming[OVERRIDE_INDEX]!
  const overrideSlot = override.startAt!
  const overrideStart = new Date(overrideSlot.getTime() + OVERRIDE_MOVE_MS)

  await db.delete(events).where(eq(events.id, exdate.id))
  await db.delete(events).where(eq(events.id, cancelled.id))
  await db
    .update(events)
    .set({
      title: `${title} (moved)`,
      startAt: overrideStart,
      endAt: new Date(override.endAt!.getTime() + OVERRIDE_MOVE_MS),
    })
    .where(eq(events.id, override.id))
  const link = { userId: OWNER, calendarId: CAL, etag: '"e1"' }
  await db.insert(googleEventLinks).values([
    {
      ...link,
      googleEventId: master,
      kind: 'series',
      seriesId: id,
      exdates: [exdate.startAt!.toISOString()],
    },
    {
      ...link,
      googleEventId: `${master}_cancelled`,
      kind: 'cancelled',
      seriesId: id,
      recurringEventId: master,
      originalStartAt: cancelled.startAt!,
    },
    {
      ...link,
      googleEventId: `${master}_override`,
      kind: 'override',
      eventId: override.id,
      recurringEventId: master,
      originalStartAt: overrideSlot,
    },
  ])
  return {
    id,
    exdate: exdate.startAt!,
    cancelled: cancelled.startAt!,
    overrideSlot,
    overrideId: override.id,
    overrideStart,
  }
}

async function overrideLinkOf(master: string) {
  const [row] = await db
    .select()
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, OWNER),
        eq(googleEventLinks.googleEventId, `${master}_override`),
      ),
    )
  return row!
}

function lengthMinutes(row: { startAt: Date | null; endAt: Date | null }): number {
  return (row.endAt!.getTime() - row.startAt!.getTime()) / MS_PER_MINUTE
}

describe('a rule edit on an imported series keeps what Google holds (#416)', () => {
  it('leaves every slot Google skips empty, and rebuilds the rest on the new rule', async () => {
    const seeded = await seedImported('Gym, skipped slots', `${MASTER}a`)

    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    const after = await upcomingOf(seeded.id)
    const starts = after.map((row) => row.startAt!.getTime())
    expect(starts).not.toContain(seeded.exdate.getTime())
    expect(starts).not.toContain(seeded.cancelled.getTime())
    expect(starts).not.toContain(seeded.overrideSlot.getTime())
    // The edit did rebuild: every other upcoming occurrence has the new length.
    const rebuilt = after.filter((row) => row.id !== seeded.overrideId)
    expect(rebuilt.length).toBeGreaterThan(OVERRIDE_INDEX)
    for (const row of rebuilt) expect(lengthMinutes(row)).toBe(NEW_DURATION_MIN)
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seeded.id))
    expect(series!.durationMin).toBe(NEW_DURATION_MIN)
  })

  it('keeps the override’s event as Google moved it, with its link still active', async () => {
    const master = `${MASTER}b`
    const seeded = await seedImported('Gym, kept override', master)

    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    const [kept] = await db.select().from(events).where(eq(events.id, seeded.overrideId))
    expect(kept).toMatchObject({
      seriesId: seeded.id,
      title: 'Gym, kept override (moved)',
      startAt: seeded.overrideStart,
      status: 'pending',
    })
    expect(lengthMinutes(kept!)).toBe(OLD_DURATION_MIN)
    expect(await overrideLinkOf(master)).toMatchObject({
      kind: 'override',
      state: 'active',
      eventId: seeded.overrideId,
      originalStartAt: seeded.overrideSlot,
    })
  })

  it('still rebuilds every upcoming occurrence of a series that was never imported', async () => {
    const created = await createSeriesFor(OWNER, {
      title: 'Run, not imported',
      freq: 'daily',
      startMinutes: START_MINUTES,
      durationMin: OLD_DURATION_MIN,
      timeZone: 'UTC',
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const before = await upcomingOf(created.data.id)

    await updateSeriesFor(OWNER, { id: created.data.id, durationMin: NEW_DURATION_MIN })

    const after = await upcomingOf(created.data.id)
    expect(after.map((row) => row.startAt)).toEqual(before.map((row) => row.startAt))
    for (const row of after) expect(lengthMinutes(row)).toBe(NEW_DURATION_MIN)
    const keptIds = new Set(before.map((row) => row.id))
    expect(after.filter((row) => keptIds.has(row.id))).toEqual([])
  })
})
