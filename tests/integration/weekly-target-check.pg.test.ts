import { beforeAll, describe, expect, it, vi } from 'vitest'

// Migration 0062 (#208): `events.weekly_target` and `event_series.weekly_target`
// each get a CHECK holding them to the range the write schema allows
// (MIN_WEEKLY_TARGET to MAX_WEEKLY_TARGET, src/lib/schemas/tracking.ts), or
// NULL. Both are added NOT VALID: rows already stored are not scanned, new and
// updated rows are checked. On a real Postgres, applied from 0000 by the
// neon-http migrator: the CHECKs refuse a value outside the range and accept
// every value inside it and NULL, each app write path stores its own bounds,
// and, taken back to before 0062, the statements keep a legacy row, refuse a
// new one and change nothing on a re-run. Only `server-only` and `next/cache`
// are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { MAX_WEEKLY_TARGET, MIN_WEEKLY_TARGET } from '@/lib/schemas/tracking'
import { createEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'

const STATEMENTS = migrationStatements('0062_weekly_target_check')

const OWNER = '20800000-0000-4000-8000-000000000208'
const CHECK_VIOLATION = '23514'
const EVENTS_CHECK = 'events_weekly_target_range'
const SERIES_CHECK = 'event_series_weekly_target_range'
const START_MINUTES = 420
const DURATION_MIN = 30
/** Values just outside the range on each side, and one far below it. */
const OUT_OF_RANGE = [MIN_WEEKLY_TARGET - 1, -1, MAX_WEEKLY_TARGET + 1]
/** Every value the write schema allows, NULL aside. */
const IN_RANGE = Array.from(
  { length: MAX_WEEKLY_TARGET - MIN_WEEKLY_TARGET + 1 },
  (_, offset) => MIN_WEEKLY_TARGET + offset,
)

interface ConstraintRow {
  readonly name: string
  readonly table: string
  readonly validated: boolean
}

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

/** Both weekly-target CHECKs as Postgres holds them, one row per constraint. */
async function weeklyTargetChecks(): Promise<ConstraintRow[]> {
  const result = await db.execute(sql`
    SELECT "conname" AS "name", "conrelid"::regclass::text AS "table", "convalidated" AS "validated"
    FROM pg_constraint WHERE "conname" IN (${EVENTS_CHECK}, ${SERIES_CHECK}) ORDER BY "conname"`)
  return result.rows as unknown as ConstraintRow[]
}

/** Both CHECKs, added and not yet validated. */
const ADDED_NOT_VALID: ConstraintRow[] = [
  { name: SERIES_CHECK, table: 'event_series', validated: false },
  { name: EVENTS_CHECK, table: 'events', validated: false },
]

function insertEvent(weeklyTarget: number | null) {
  return db
    .insert(events)
    .values({ userId: OWNER, title: 'Run', weeklyTarget })
    .returning({ id: events.id })
}

function insertSeries(weeklyTarget: number | null) {
  return db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Gym',
      freq: 'daily',
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      weeklyTarget,
    })
    .returning({ id: eventSeries.id })
}

let checksAfterChain: ConstraintRow[]

beforeAll(async () => {
  await resetDatabase()
  checksAfterChain = await weeklyTargetChecks()
  await db.insert(users).values({ id: OWNER, email: 'pg-208@example.test', name: 'Owner' })
})

describe('the migration', () => {
  it('adds each CHECK NOT VALID, only when it is not there yet, and validates nothing', () => {
    const text = STATEMENTS.join('\n')
    expect(STATEMENTS).toHaveLength(1)
    expect(text).toMatch(/^DO \$\$/m)
    for (const [table, name] of [
      ['event_series', SERIES_CHECK],
      ['events', EVENTS_CHECK],
    ] as const) {
      expect(text).toContain(
        `IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${name}' AND conrelid = '"${table}"'::regclass) THEN`,
      )
      expect(text).toContain(
        `ALTER TABLE "${table}" ADD CONSTRAINT "${name}" CHECK ("${table}"."weekly_target" BETWEEN ${MIN_WEEKLY_TARGET} AND ${MAX_WEEKLY_TARGET}) NOT VALID;`,
      )
    }
    expect(text.replace(/^--.*$/gm, '')).not.toMatch(/VALIDATE/i)
  })

  it('the full chain ends with both CHECKs on and not validated', () => {
    expect(checksAfterChain).toEqual(ADDED_NOT_VALID)
  })
})

describe('the CHECKs', () => {
  it.each(OUT_OF_RANGE)('refuse %i on an event and on a series', async (value) => {
    expect(await sqlStateOf(insertEvent(value))).toBe(CHECK_VIOLATION)
    expect(await sqlStateOf(insertSeries(value))).toBe(CHECK_VIOLATION)
  })

  it('accept NULL and every value in the range, on both tables', async () => {
    for (const value of [null, ...IN_RANGE]) {
      expect(await sqlStateOf(insertEvent(value)), `event ${value}`).toBeUndefined()
      expect(await sqlStateOf(insertSeries(value)), `series ${value}`).toBeUndefined()
    }
  })

  it('refuse an update that moves a stored value out of the range', async () => {
    const [event] = await insertEvent(MAX_WEEKLY_TARGET)
    const update = db
      .update(events)
      .set({ weeklyTarget: MAX_WEEKLY_TARGET + 1 })
      .where(eq(events.id, event!.id))
    expect(await sqlStateOf(update)).toBe(CHECK_VIOLATION)
  })
})

describe('every app write path stores its own bounds', () => {
  it('createEventFor and updateEventFor store the bounds and NULL', async () => {
    const created = await createEventFor(OWNER, { title: 'Swim', weeklyTarget: MIN_WEEKLY_TARGET })
    expect(created).toMatchObject({ data: { weeklyTarget: MIN_WEEKLY_TARGET } })
    const id = (created as { data: { id: string } }).data.id

    for (const weeklyTarget of [MAX_WEEKLY_TARGET, null, MIN_WEEKLY_TARGET]) {
      expect(await updateEventFor(OWNER, { id, weeklyTarget })).toMatchObject({
        data: { weeklyTarget },
      })
    }
  })

  it('createSeriesFor and updateSeriesFor store the bounds and NULL, occurrences too', async () => {
    const created = await createSeriesFor(OWNER, {
      title: 'Yoga',
      freq: 'daily',
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      weeklyTarget: MAX_WEEKLY_TARGET,
    })
    expect(created).toMatchObject({ data: { weeklyTarget: MAX_WEEKLY_TARGET } })
    const id = (created as { data: { id: string } }).data.id
    const occurrences = await db
      .select({ weeklyTarget: events.weeklyTarget })
      .from(events)
      .where(eq(events.seriesId, id))
    expect(occurrences.length).toBeGreaterThan(0)
    expect(new Set(occurrences.map((row) => row.weeklyTarget))).toEqual(
      new Set([MAX_WEEKLY_TARGET]),
    )

    for (const weeklyTarget of [MIN_WEEKLY_TARGET, null, MAX_WEEKLY_TARGET]) {
      expect(await updateSeriesFor(OWNER, { id, weeklyTarget })).toMatchObject({
        data: { weeklyTarget },
      })
    }
  })
})

describe('taken back to before 0062, with rows out of the range', () => {
  let legacyEventId: string
  let legacySeriesId: string

  beforeAll(async () => {
    await db.execute(sql`ALTER TABLE "events" DROP CONSTRAINT ${sql.identifier(EVENTS_CHECK)}`)
    await db.execute(
      sql`ALTER TABLE "event_series" DROP CONSTRAINT ${sql.identifier(SERIES_CHECK)}`,
    )
    const [event] = await insertEvent(MIN_WEEKLY_TARGET - 1)
    const [series] = await insertSeries(MAX_WEEKLY_TARGET + 1)
    legacyEventId = event!.id
    legacySeriesId = series!.id
    await runStatements(STATEMENTS)
  })

  it('adds both CHECKs, not validated', async () => {
    expect(await weeklyTargetChecks()).toEqual(ADDED_NOT_VALID)
  })

  it('keeps the rows already stored as they were', async () => {
    const [event] = await db
      .select({ weeklyTarget: events.weeklyTarget })
      .from(events)
      .where(eq(events.id, legacyEventId))
    const [series] = await db
      .select({ weeklyTarget: eventSeries.weeklyTarget })
      .from(eventSeries)
      .where(eq(eventSeries.id, legacySeriesId))
    expect(event?.weeklyTarget).toBe(MIN_WEEKLY_TARGET - 1)
    expect(series?.weeklyTarget).toBe(MAX_WEEKLY_TARGET + 1)
  })

  it('refuses a new row out of the range', async () => {
    expect(await sqlStateOf(insertEvent(MAX_WEEKLY_TARGET + 1))).toBe(CHECK_VIOLATION)
    expect(await sqlStateOf(insertSeries(MIN_WEEKLY_TARGET - 1))).toBe(CHECK_VIOLATION)
  })

  // NOT VALID checks every updated row: a legacy row out of the range refuses
  // any update until its value is brought into the range.
  it('refuses an update of a legacy row that leaves its value out of the range', async () => {
    const rename = db.update(events).set({ title: 'Renamed' }).where(eq(events.id, legacyEventId))
    expect(await sqlStateOf(rename)).toBe(CHECK_VIOLATION)
    const repair = db
      .update(events)
      .set({ weeklyTarget: MIN_WEEKLY_TARGET })
      .where(eq(events.id, legacyEventId))
    expect(await sqlStateOf(repair)).toBeUndefined()
  })

  it('a re-run changes nothing', async () => {
    await runStatements(STATEMENTS)
    expect(await weeklyTargetChecks()).toEqual(ADDED_NOT_VALID)
  })
})
