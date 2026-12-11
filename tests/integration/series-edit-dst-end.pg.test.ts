import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// An "All in series" edit ends every row where generation would (#435), on a
// real Postgres. A new end that falls in a fall-back's repeated hour or a
// spring-forward's skipped hour is resolved by generation's rule
// (`slotEnd`): a repeated wall clock at its FIRST occurrence, a skipped one at
// the gap's end, even when the gap ends the day (#579: an end has no day to
// keep, unlike a start, which moves back by the gap's length), and the end of a
// start a gap moved forward is measured from where that start landed (#584).
// Postgres's own `AT TIME ZONE` takes the second occurrence and pushes a
// skipped time an hour later, so before #435 the two paths placed the same end
// at different instants. Each case creates a daily series a few days before a
// DST night, edits its first occurrence "All in series", then compares every
// row's end with the slot generation builds from the edited rule. Start times
// are not this file's subject (`series-edit-dst-start.pg.test.ts` is, #555):
// every start here stands outside the change, or is planted in it.
// Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { generateSeriesSeeds, resolveGenerationWindow } from '@/lib/series-generation'
import { createSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '43500000-0000-4000-8000-000000000435'
const MS_PER_MINUTE = 60_000
const NEW_YORK = 'America/New_York'

interface Occurrence {
  readonly id: string
  readonly startAt: Date
  readonly endAt: Date
}

interface DstCase {
  /** The app's clock when the series is created and edited: a plain day before the night. */
  readonly now: string
  readonly zone: string
  /** The rule as created. */
  readonly startMinutes: number
  readonly durationMin: number
  /** The edit, on the first occurrence: its start moved by, and its new wall-clock length. */
  readonly moveMin: number
  readonly lengthMin: number
  /** The night's occurrence after the edit, and the end generation gives it. */
  readonly nightStart: string
  readonly nightEnd: string
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-dst-end@example.test', name: 'Owner', username: 'pg_dst_end' })
})

afterEach(async () => {
  vi.useRealTimers()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

async function pendingOf(seriesId: string): Promise<Occurrence[]> {
  const rows = await db
    .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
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
  return rows.map((row) => ({ id: row.id, startAt: row.startAt!, endAt: row.endAt! }))
}

/** A daily series in `zone`, created at the frozen `now`, with its first weeks generated. */
async function createDaily(dst: DstCase, title: string): Promise<string> {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(dst.now) })
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: dst.startMinutes,
    durationMin: dst.durationMin,
    timeZone: dst.zone,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

/** "All in series" on the first upcoming occurrence (a plain day: wall clock = real time). */
async function editFirst(seriesId: string, moveMin: number, lengthMin: number): Promise<void> {
  const [first] = await pendingOf(seriesId)
  const start = new Date(first!.startAt.getTime() + moveMin * MS_PER_MINUTE)
  const edited = await updateSeriesOccurrencesFor(OWNER, {
    eventId: first!.id,
    startAt: start.toISOString(),
    endAt: new Date(start.getTime() + lengthMin * MS_PER_MINUTE).toISOString(),
  })
  expect(edited).toHaveProperty('data')
}

/** Each slot's end as generation builds it from the series' stored (edited) rule, by start. */
async function generatedEnds(seriesId: string): Promise<Map<number, string>> {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  const seeds = generateSeriesSeeds({
    series: { ...series!, generatedThrough: null },
    window: resolveGenerationWindow(new Date()),
  })
  return new Map(seeds.map((seed) => [seed.startAt.getTime(), seed.endAt.toISOString()]))
}

async function expectGenerationEnds(seriesId: string, dst: DstCase): Promise<void> {
  const generated = await generatedEnds(seriesId)
  const rows = await pendingOf(seriesId)
  const night = rows.find(
    (row) => row.startAt.toISOString() === new Date(dst.nightStart).toISOString(),
  )
  expect(night?.endAt.toISOString()).toBe(new Date(dst.nightEnd).toISOString())
  for (const row of rows) {
    expect({ start: row.startAt.toISOString(), end: row.endAt.toISOString() }).toEqual({
      start: row.startAt.toISOString(),
      end: generated.get(row.startAt.getTime()),
    })
  }
}

const NEW_YORK_SPRING = '2026-03-05T17:00:00Z'
const NEW_YORK_FALL = '2026-10-29T16:00:00Z'

describe('an "All in series" end in a DST change lands where generation puts it (#435)', () => {
  it.each<[string, DstCase]>([
    [
      // 01:00 EST + 90 min is the skipped 02:30: the gap's end, 03:00 EDT (Postgres: 03:30).
      'a resize into the spring-forward gap, New York 2026-03-08',
      {
        now: NEW_YORK_SPRING,
        zone: NEW_YORK,
        startMinutes: 60,
        durationMin: 60,
        moveMin: 0,
        lengthMin: 90,
        nightStart: '2026-03-08T06:00:00Z',
        nightEnd: '2026-03-08T07:00:00Z',
      },
    ],
    [
      'a move that ends in the spring-forward gap, New York 2026-03-08',
      {
        now: NEW_YORK_SPRING,
        zone: NEW_YORK,
        startMinutes: 30,
        durationMin: 60,
        moveMin: 30,
        lengthMin: 90,
        nightStart: '2026-03-08T06:00:00Z',
        nightEnd: '2026-03-08T07:00:00Z',
      },
    ],
    [
      // 01:30 moved to the skipped 02:30 starts at the gap's end, 03:00 EDT, and its
      // 60 minutes are measured from there: 04:00 EDT, not 02:30 + 60 min's 03:30 (#584).
      'a move that starts in the spring-forward gap, New York 2026-03-08',
      {
        now: NEW_YORK_SPRING,
        zone: NEW_YORK,
        startMinutes: 90,
        durationMin: 30,
        moveMin: 60,
        lengthMin: 60,
        nightStart: '2026-03-08T07:00:00Z',
        nightEnd: '2026-03-08T08:00:00Z',
      },
    ],
    [
      // The 02:00 rule's row stands at 03:00 EDT: + 75 min ends 04:15 EDT, after + 60
      // min's 04:00, not at 02:00 + 75 min's 03:15 (#584).
      'a resize of a start in the spring-forward gap, New York 2026-03-08',
      {
        now: NEW_YORK_SPRING,
        zone: NEW_YORK,
        startMinutes: 120,
        durationMin: 60,
        moveMin: 0,
        lengthMin: 75,
        nightStart: '2026-03-08T07:00:00Z',
        nightEnd: '2026-03-08T08:15:00Z',
      },
    ],
    [
      // The 02:50 rule's row stands at 03:00 EDT: + 15 min ends 03:15 EDT, after + 10
      // min's 03:10, not at the real-length fallback's 03:05 (#584).
      'a short resize of a start in the spring-forward gap, New York 2026-03-08',
      {
        now: NEW_YORK_SPRING,
        zone: NEW_YORK,
        startMinutes: 170,
        durationMin: 10,
        moveMin: 0,
        lengthMin: 15,
        nightStart: '2026-03-08T07:00:00Z',
        nightEnd: '2026-03-08T07:15:00Z',
      },
    ],
    [
      // 00:00 EDT + 90 min is the repeated 01:30: its first, 01:30 EDT (Postgres: 01:30 EST).
      'a resize into the fall-back repeated hour, New York 2026-11-01',
      {
        now: NEW_YORK_FALL,
        zone: NEW_YORK,
        startMinutes: 0,
        durationMin: 60,
        moveMin: 0,
        lengthMin: 90,
        nightStart: '2026-11-01T04:00:00Z',
        nightEnd: '2026-11-01T05:30:00Z',
      },
    ],
    [
      'a move that ends in the fall-back repeated hour, New York 2026-11-01',
      {
        now: NEW_YORK_FALL,
        zone: NEW_YORK,
        startMinutes: 30,
        durationMin: 30,
        moveMin: -30,
        lengthMin: 90,
        nightStart: '2026-11-01T04:00:00Z',
        nightEnd: '2026-11-01T05:30:00Z',
      },
    ],
    [
      // East of UTC: 02:30 on 2026-10-25 is first read as CEST, 00:30Z.
      'a resize into the repeated hour east of UTC, Berlin 2026-10-25',
      {
        now: '2026-10-22T12:00:00Z',
        zone: 'Europe/Berlin',
        startMinutes: 90,
        durationMin: 30,
        moveMin: 0,
        lengthMin: 60,
        nightStart: '2026-10-24T23:30:00Z',
        nightEnd: '2026-10-25T00:30:00Z',
      },
    ],
    [
      // A half-hour gap (02:00 → 02:30): 02:15 ends at 02:30 +11, 15:30Z.
      'a resize into a half-hour gap, Lord Howe 2026-10-04',
      {
        now: '2026-10-01T03:00:00Z',
        zone: 'Australia/Lord_Howe',
        startMinutes: 90,
        durationMin: 30,
        moveMin: 0,
        lengthMin: 45,
        nightStart: '2026-10-03T15:00:00Z',
        nightEnd: '2026-10-03T15:30:00Z',
      },
    ],
    [
      // The gap ends the day (Saturday 23:00 → Sunday 00:00): an end at 23:15 resolves to
      // the gap's end, Sunday 00:00 -01, not moved back to 22:15 -02 as a start is (#579).
      'a resize into a gap that ends the day, Nuuk 2026-03-28',
      {
        now: '2026-03-25T15:00:00Z',
        zone: 'America/Nuuk',
        startMinutes: 22 * 60,
        durationMin: 30,
        moveMin: 0,
        lengthMin: 75,
        nightStart: '2026-03-29T00:00:00Z',
        nightEnd: '2026-03-29T01:00:00Z',
      },
    ],
    [
      // 22:00 + 90 min is 23:30: the gap's end, 60 real minutes, not the moved-back 22:30 (#579).
      'a resize to 90 minutes into a gap that ends the day, Nuuk 2026-03-28',
      {
        now: '2026-03-25T15:00:00Z',
        zone: 'America/Nuuk',
        startMinutes: 22 * 60,
        durationMin: 30,
        moveMin: 0,
        lengthMin: 90,
        nightStart: '2026-03-29T00:00:00Z',
        nightEnd: '2026-03-29T01:00:00Z',
      },
    ],
    [
      // 21:00 moved to 22:00 and stretched to 90 min ends at 23:30: the gap's end (#579).
      'a move that ends in a gap that ends the day, Nuuk 2026-03-28',
      {
        now: '2026-03-25T15:00:00Z',
        zone: 'America/Nuuk',
        startMinutes: 21 * 60,
        durationMin: 60,
        moveMin: 60,
        lengthMin: 90,
        nightStart: '2026-03-29T00:00:00Z',
        nightEnd: '2026-03-29T01:00:00Z',
      },
    ],
    [
      // The repeated hour ends the day (Sunday 00:00 → Saturday 23:00): 23:30 first, at -01.
      'a resize into a repeated hour that ends the day, Nuuk 2026-10-24',
      {
        now: '2026-10-21T15:00:00Z',
        zone: 'America/Nuuk',
        startMinutes: 22 * 60 + 30,
        durationMin: 30,
        moveMin: 0,
        lengthMin: 60,
        nightStart: '2026-10-24T23:30:00Z',
        nightEnd: '2026-10-25T00:30:00Z',
      },
    ],
  ])('%s', async (title, dst) => {
    const id = await createDaily(dst, title)

    await editFirst(id, dst.moveMin, dst.lengthMin)

    await expectGenerationEnds(id, dst)
  })

  it('never ends a row at or before its start when its end reads earlier in the repeated hour', async () => {
    // The night's row stands at the second 01:15 (EST, 06:15Z): moved there on
    // its own, or by an "All in series" move before #555. A resize to 30
    // minutes then reads its end, 01:45, at the first occurrence, 05:45Z,
    // before that start. It keeps the length as real time.
    const fall: DstCase = {
      now: NEW_YORK_FALL,
      zone: NEW_YORK,
      startMinutes: 75,
      durationMin: 60,
      moveMin: 0,
      lengthMin: 30,
      nightStart: '2026-11-01T06:15:00Z',
      nightEnd: '2026-11-01T06:45:00Z',
    }
    const id = await createDaily(fall, 'Run at 01:15, one row at the second 01:15')
    const second = new Date(fall.nightStart)
    const planted = await db
      .update(events)
      .set({
        startAt: second,
        endAt: new Date(second.getTime() + fall.durationMin * MS_PER_MINUTE),
      })
      .where(and(eq(events.seriesId, id), eq(events.startAt, new Date('2026-11-01T05:15:00Z'))))
      .returning({ id: events.id })
    expect(planted).toHaveLength(1)

    await editFirst(id, fall.moveMin, fall.lengthMin)

    const night = (await pendingOf(id)).find(
      (row) => row.startAt.toISOString() === new Date(fall.nightStart).toISOString(),
    )
    expect(night?.endAt.toISOString()).toBe(new Date(fall.nightEnd).toISOString())
  })
})
