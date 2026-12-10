import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The sweep's write against a real Postgres (#386, docs/agents/testing-and-qa.md,
// "Postgres integration tests"). `generateEvents` reads a series, plans its
// occurrences, then writes them in ONE statement conditional on the series row
// it read (`writeGuardedGeneration`). Here that statement runs as SQL: a rule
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
import { resetDatabase } from '../e2e/support/database'

const OWNER = '38600000-0000-4000-8000-000000000386'
const MINUTES_PER_HOUR = 60
const OLD_START_HOUR = 6
const NEW_START_HOUR = 7
const DURATION_MIN = 30
const MS_PER_HOUR = 60 * 60 * 1000
const MS_PER_DAY = 24 * MS_PER_HOUR
/** The sweep's horizon is 8 weeks: a swept mark lies beyond 7. */
const SEVEN_WEEKS_MS = 7 * 7 * MS_PER_DAY

/** The sweep's write with occurrences to insert, and with none (the mark alone). */
const GUARDED_INSERT = 'with claimed as'
const CLAIM_ONLY = 'update "event_series"'
/** The "All in series" move's write to the series row. */
const SERIES_ROW_UPDATE = 'update "event_series"'

/** The fetch every statement leaves through: the Neon driver's, sent on to the shim. */
const send = globalThis.fetch

/**
 * The SQL of a request the Neon driver is about to send, a batch's by its
 * first statement; empty for any other request.
 */
function sqlOf(init: RequestInit | undefined): string {
  if (typeof init?.body !== 'string') return ''
  const body = JSON.parse(init.body) as { query?: unknown; queries?: { query?: unknown }[] }
  const query = body.query ?? body.queries?.[0]?.query
  return typeof query === 'string' ? query.trimStart() : ''
}

/**
 * Plays the race: `change` runs once, after the sweep's reads have answered
 * and just before the first statement that begins with `statement` is sent.
 * That statement then reaches Postgres exactly as the sweep built it. Answers
 * whether the change ran.
 */
function justBefore(statement: string, change: () => Promise<unknown>): () => boolean {
  let ran = false
  globalThis.fetch = async (input, init) => {
    if (sqlOf(init).startsWith(statement)) {
      // Back to the plain fetch first: the change's own statements pass through.
      globalThis.fetch = send
      await change()
      ran = true
    }
    return send(input, init)
  }
  return () => ran
}

/** Records the SQL of every statement sent from now on; the list fills as they go. */
function recordSql(): string[] {
  const sent: string[] = []
  globalThis.fetch = async (input, init) => {
    sent.push(sqlOf(init))
    return send(input, init)
  }
  return sent
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-sweep@example.test', name: 'Owner', username: 'pg_sweep' })
})

afterEach(async () => {
  globalThis.fetch = send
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
