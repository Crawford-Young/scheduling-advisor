import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The sweep's write against a real Postgres (#386, docs/agents/testing-and-qa.md,
// "Postgres integration tests"). `generateEvents` reads a series, plans its
// occurrences, then writes them in ONE statement conditional on the series row
// it read (`writeGuardedGenerations`). Here that statement runs as SQL: a rule
// edit, through the app's own `updateSeriesFor`, is committed between the
// sweep's read and its write, and the rows are read back. The "All in series"
// move (`updateSeriesOccurrencesFor`, #446) meets the sweep the same way. Only
// `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt, gte } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { generateEvents } from '@/server/generation'
import {
  writeGuardedGenerations,
  type GuardedGeneration,
  type GuardedGenerationResult,
  type SeriesVersion,
} from '@/server/guarded-generation'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, recordSql, restoreFetch } from './support/race'

/** The sweep's guarded write for one series alone. */
async function writeGuardedOne(
  series: SeriesVersion,
  plan: GuardedGeneration,
): Promise<GuardedGenerationResult | undefined> {
  const [result] = await writeGuardedGenerations([{ series, plan }])
  return result
}

const OWNER = '38600000-0000-4000-8000-000000000386'
const MINUTES_PER_HOUR = 60
const OLD_START_HOUR = 6
const NEW_START_HOUR = 7
const DURATION_MIN = 30
const MS_PER_MINUTE = 60 * 1000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const SLOT_COUNT = 3
const SLOT_YEAR = 2031
/** `Date.UTC` month indices. */
const JANUARY = 0
const FEBRUARY = 1
/** The sweep's horizon is 8 weeks: a swept mark lies beyond 7. */
const SEVEN_WEEKS_MS = 7 * 7 * MS_PER_DAY

/** The sweep's write with occurrences to insert, and with none (the mark alone). */
const GUARDED_INSERT = 'with claimed as'
const CLAIM_ONLY = 'update "event_series"'
/** The "All in series" move's write to the series row. */
const SERIES_ROW_UPDATE = 'update "event_series"'
/** A series edit's carry of `fixed` or the reminder to the occurrences. */
const OCCURRENCES_UPDATE = 'update "events"'
const REMINDER_LEAD_MIN = 10

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-sweep@example.test', name: 'Owner', username: 'pg_sweep' })
})

afterEach(async () => {
  restoreFetch()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/**
 * A daily 06:00 UTC series never generated: no occurrence, no mark, and
 * `updated_at` from the column's own `now()`, so it carries microseconds the
 * sweep's `Date` does not.
 */
async function seedUnsweptSeries(): Promise<string> {
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Morning run',
      freq: 'daily',
      startMinutes: OLD_START_HOUR * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
    })
    .returning({ id: eventSeries.id })
  return series!.id
}

/** The UTC start hour of every occurrence of the series, in start order. */
async function startHoursOf(seriesId: string): Promise<number[]> {
  const rows = await db
    .select({ startAt: events.startAt })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    .orderBy(asc(events.startAt))
  return rows.map((row) => row.startAt!.getUTCHours())
}

type StoredSeries = (typeof eventSeries)['$inferSelect']

async function seriesOf(seriesId: string): Promise<StoredSeries> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  return row!
}

describe('the sweep against a rule edit', () => {
  it('inserts the due occurrences and advances the mark when nothing changed the series', async () => {
    const id = await seedUnsweptSeries()
    const before = await seriesOf(id)
    const sent = recordSql()

    const total = await generateEvents(OWNER)

    expect(total).toBeGreaterThan(0)
    const hours = await startHoursOf(id)
    expect(hours).toHaveLength(total)
    expect(new Set(hours)).toEqual(new Set([OLD_START_HOUR]))
    expect(sent.filter((sql) => sql.startsWith(GUARDED_INSERT))).toHaveLength(1)
    const after = await seriesOf(id)
    expect(before.generatedThrough).toBeNull()
    expect(after.generatedThrough!.getTime()).toBeGreaterThan(Date.now() + SEVEN_WEEKS_MS)
    expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime())
  })

  it('leaves no old-rule occurrence and the edit’s mark when a rule edit lands before its write', async () => {
    const id = await seedUnsweptSeries()
    let edited: StoredSeries | undefined
    const edit = justBefore(GUARDED_INSERT, async () => {
      const result = await updateSeriesFor(OWNER, {
        id,
        startMinutes: NEW_START_HOUR * MINUTES_PER_HOUR,
      })
      if (!('data' in result)) throw new Error('the rule edit was refused')
      edited = await seriesOf(id)
    })
    // What the sweep is about to write was planned from the 06:00 rule.
    const total = await generateEvents(OWNER)

    expect(edit()).toBe(true)
    expect(total).toBe(0)
    const hours = await startHoursOf(id)
    expect(hours.length).toBeGreaterThan(0)
    expect(new Set(hours)).toEqual(new Set([NEW_START_HOUR]))

    // The mark and the stamp are the edit's own: the sweep's claim took no row.
    const stored = await seriesOf(id)
    expect(stored.startMinutes).toBe(NEW_START_HOUR * MINUTES_PER_HOUR)
    expect(edited!.generatedThrough).not.toBeNull()
    expect(stored.generatedThrough).toEqual(edited!.generatedThrough)
    expect(stored.updatedAt).toEqual(edited!.updatedAt)
  })

  it('with nothing due, moves only the mark, and a second sweep adds no occurrence', async () => {
    const id = await seedUnsweptSeries()
    const first = await generateEvents(OWNER)
    const swept = await seriesOf(id)
    const sent = recordSql()

    const second = await generateEvents(OWNER)

    expect(second).toBe(0)
    expect(await startHoursOf(id)).toHaveLength(first)
    expect(sent.some((sql) => sql.startsWith(GUARDED_INSERT))).toBe(false)
    expect(sent.filter((sql) => sql.startsWith(CLAIM_ONLY))).toHaveLength(1)
    // The claim took the row the first sweep left (its own millisecond stamp).
    const after = await seriesOf(id)
    expect(after.generatedThrough!.getTime()).toBeGreaterThan(swept.generatedThrough!.getTime())
  })

  it('with nothing due, takes nothing when a rule edit lands before the claim', async () => {
    const id = await seedUnsweptSeries()
    await generateEvents(OWNER)
    let edited: StoredSeries | undefined
    const edit = justBefore(CLAIM_ONLY, async () => {
      const result = await updateSeriesFor(OWNER, {
        id,
        startMinutes: NEW_START_HOUR * MINUTES_PER_HOUR,
      })
      if (!('data' in result)) throw new Error('the rule edit was refused')
      edited = await seriesOf(id)
    })

    const total = await generateEvents(OWNER)

    expect(edit()).toBe(true)
    expect(total).toBe(0)
    expect(new Set(await startHoursOf(id))).toEqual(new Set([NEW_START_HOUR]))
    // The mark and the stamp are the edit's own: the claim's guard read the old ones.
    const after = await seriesOf(id)
    expect(after.startMinutes).toBe(NEW_START_HOUR * MINUTES_PER_HOUR)
    expect(after.generatedThrough).toEqual(edited!.generatedThrough)
    expect(after.updatedAt).toEqual(edited!.updatedAt)
  })

  it('with nothing due, leaves the mark alone when the series changed before the claim', async () => {
    const id = await seedUnsweptSeries()
    await generateEvents(OWNER)
    let edited: StoredSeries | undefined
    const edit = justBefore(CLAIM_ONLY, async () => {
      const result = await updateSeriesFor(OWNER, { id, title: 'Morning jog' })
      if (!('data' in result)) throw new Error('the edit was refused')
      edited = await seriesOf(id)
    })

    const total = await generateEvents(OWNER)

    expect(edit()).toBe(true)
    expect(total).toBe(0)
    const after = await seriesOf(id)
    expect(after.title).toBe('Morning jog')
    expect(after.generatedThrough).toEqual(edited!.generatedThrough)
    expect(after.updatedAt).toEqual(edited!.updatedAt)
  })
})

// #442: a sweep that changes nothing leaves the series row as it was, stamp
// included, so a later check on `updated_at` never sees a change no one made.
describe('a sweep that changes nothing', () => {
  it('leaves an elapsed bounded series unwritten, `updated_at` included', async () => {
    const id = await seedUnsweptSeries()
    await db
      .update(eventSeries)
      .set({ until: new Date(Date.now() - 2 * MS_PER_DAY) })
      .where(eq(eventSeries.id, id))
    // The first sweep pins the mark at `until`: a change, so it claims the row.
    await generateEvents(OWNER)
    const pinned = await seriesOf(id)
    expect(pinned.generatedThrough).toEqual(pinned.until)
    const sent = recordSql()

    const total = await generateEvents(OWNER)

    expect(total).toBe(0)
    expect(sent.some((sql) => sql.startsWith(CLAIM_ONLY))).toBe(false)
    expect(sent.some((sql) => sql.startsWith(GUARDED_INSERT))).toBe(false)
    expect(await seriesOf(id)).toEqual(pinned)
  })

  it('leaves a series generated ahead of the window unwritten', async () => {
    const id = await seedUnsweptSeries()
    const ahead = new Date(Date.now() + 2 * SEVEN_WEEKS_MS)
    await db.update(eventSeries).set({ generatedThrough: ahead }).where(eq(eventSeries.id, id))
    const before = await seriesOf(id)
    const sent = recordSql()

    const total = await generateEvents(OWNER)

    expect(total).toBe(0)
    expect(await startHoursOf(id)).toEqual([])
    expect(sent.some((sql) => sql.startsWith(CLAIM_ONLY))).toBe(false)
    expect(await seriesOf(id)).toEqual(before)
  })

  // #529: an unbounded series' window end is `now` + 8 weeks, so every sweep
  // moves its mark. The claim moves it and leaves `updated_at` alone.
  it('moves an unbounded series’ mark with nothing due and leaves `updated_at` alone', async () => {
    const id = await seedUnsweptSeries()
    await generateEvents(OWNER)
    const swept = await seriesOf(id)
    const sent = recordSql()

    const total = await generateEvents(OWNER)

    expect(total).toBe(0)
    expect(sent.filter((sql) => sql.startsWith(CLAIM_ONLY))).toHaveLength(1)
    const after = await seriesOf(id)
    expect(after.generatedThrough!.getTime()).toBeGreaterThan(swept.generatedThrough!.getTime())
    expect(after.updatedAt).toEqual(swept.updatedAt)
  })

  it('lets only one of two claims that read the same row take it', async () => {
    const id = await seedUnsweptSeries()
    await generateEvents(OWNER)
    const read = await seriesOf(id)
    const mark = read.generatedThrough!.getTime()
    const first = new Date(mark + MS_PER_HOUR)
    const second = new Date(mark + 2 * MS_PER_HOUR)

    const won = await writeGuardedOne(read, { rows: [], generatedThrough: first })
    // The second compares the mark it read, which the first has moved.
    const lost = await writeGuardedOne(read, { rows: [], generatedThrough: second })

    expect(won).toEqual({ claimed: true, inserted: 0, failed: false })
    expect(lost).toEqual({ claimed: false, inserted: 0, failed: false })
    const after = await seriesOf(id)
    expect(after.generatedThrough).toEqual(first)
    expect(after.updatedAt).toEqual(read.updatedAt)
  })

  // #387 (was #456's revert): a reminder or `fixed` save writes the series row
  // and its carry to the occurrences in one batch, so no sweep ever reads the
  // row with one written and not the other. A save that lands turns away a
  // claim that read the row before it, whose rows would carry the old value.
  it('turns away a claim that read the row before a reminder save landed', async () => {
    const id = await seedUnsweptSeries()
    await generateEvents(OWNER)
    const read = await seriesOf(id)

    const result = await updateSeriesFor(OWNER, { id, remindMinutesBefore: REMINDER_LEAD_MIN })

    expect(result).toHaveProperty('data')
    const saved = await seriesOf(id)
    const claim = await writeGuardedOne(read, {
      rows: [],
      generatedThrough: new Date(read.generatedThrough!.getTime() + MS_PER_HOUR),
    })
    expect(claim).toEqual({ claimed: false, inserted: 0, failed: false })
    expect(await seriesOf(id)).toEqual(saved)
  })

  it('a reminder save whose batch fails leaves the row a sweep read as it was: nothing to put back', async () => {
    const id = await seedUnsweptSeries()
    await generateEvents(OWNER)
    let read: StoredSeries | undefined
    // The batch never leaves: the sweep reads the row just before it, then it fails.
    const carry = justBefore(OCCURRENCES_UPDATE, async () => {
      read = await seriesOf(id)
      throw new Error('the save’s batch failed')
    })

    const result = await updateSeriesFor(OWNER, { id, remindMinutesBefore: REMINDER_LEAD_MIN })

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(carry()).toBe(false)
    expect(read!.remindMinutesBefore).toBeNull()
    // No second write: the row is exactly the one the sweep read, stamp included.
    expect(await seriesOf(id)).toEqual(read)
  })
})

describe('the sweep against an "All in series" move (#446)', () => {
  /**
   * A daily series swept once, then its last week taken back: the occurrences
   * and the mark end 7 weeks out, so the next sweep has a week to fill.
   */
  async function seedSweptSeries(): Promise<string> {
    const id = await seedUnsweptSeries()
    await generateEvents(OWNER)
    const mark = new Date(Date.now() + SEVEN_WEEKS_MS)
    await db.delete(events).where(and(eq(events.seriesId, id), gte(events.startAt, mark)))
    await db.update(eventSeries).set({ generatedThrough: mark }).where(eq(eventSeries.id, id))
    return id
  }

  /** Moves the series' next occurrence, and so all of them, an hour later. */
  async function moveAnHourLater(seriesId: string): Promise<void> {
    const [next] = await db
      .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
      .from(events)
      .where(and(eq(events.seriesId, seriesId), gt(events.startAt, new Date())))
      .orderBy(asc(events.startAt))
      .limit(1)
    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: next!.id,
      startAt: new Date(next!.startAt!.getTime() + MS_PER_HOUR).toISOString(),
      endAt: new Date(next!.endAt!.getTime() + MS_PER_HOUR).toISOString(),
    })
    if (!('data' in result)) throw new Error('the move was refused')
  }

  it('leaves no old-time occurrence when a sweep runs before the series row is written', async () => {
    const id = await seedSweptSeries()
    let swept = 0
    const sweep = justBefore(SERIES_ROW_UPDATE, async () => {
      swept = await generateEvents(OWNER)
    })

    await moveAnHourLater(id)

    expect(sweep()).toBe(true)
    // The sweep did fill the week, at the hour the series row still held.
    expect(swept).toBeGreaterThan(0)
    const hours = await startHoursOf(id)
    expect(new Set(hours)).toEqual(new Set([NEW_START_HOUR]))
    const stored = await seriesOf(id)
    expect(stored.startMinutes).toBe(NEW_START_HOUR * MINUTES_PER_HOUR)
  })

  it('turns away a sweep that read the series before the move', async () => {
    const id = await seedSweptSeries()
    const move = justBefore(GUARDED_INSERT, () => moveAnHourLater(id))

    const total = await generateEvents(OWNER)

    expect(move()).toBe(true)
    expect(total).toBe(0)
    expect(new Set(await startHoursOf(id))).toEqual(new Set([NEW_START_HOUR]))
  })
})

describe('two sweeps that read the same row', () => {
  // #371: two sweeps that read the same row, each with the same occurrences to
  // insert, leave one event per slot: the second claim finds the row moved.
  it('inserts each slot once when two sweeps that read the same row both have rows to write', async () => {
    const id = await seedUnsweptSeries()
    const read = await seriesOf(id)
    const slots = Array.from({ length: SLOT_COUNT }, (_, day) => {
      const startAt = new Date(Date.UTC(SLOT_YEAR, JANUARY, 1 + day, OLD_START_HOUR))
      return {
        userId: OWNER,
        seriesId: id,
        title: 'Morning run',
        startAt,
        endAt: new Date(startAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
      }
    })
    const plan = { rows: slots, generatedThrough: new Date(Date.UTC(SLOT_YEAR, FEBRUARY, 1)) }

    const first = await writeGuardedOne(read, plan)
    const second = await writeGuardedOne(read, plan)

    expect(first).toEqual({ claimed: true, inserted: SLOT_COUNT, failed: false })
    expect(second).toEqual({ claimed: false, inserted: 0, failed: false })
    const stored = await db
      .select({ startAt: events.startAt })
      .from(events)
      .where(and(eq(events.userId, OWNER), eq(events.seriesId, id)))
    expect(stored).toHaveLength(SLOT_COUNT)
    expect(new Set(stored.map((row) => row.startAt!.getTime())).size).toBe(SLOT_COUNT)
  })
})
