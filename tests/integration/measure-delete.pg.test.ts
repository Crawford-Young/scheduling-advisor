import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Deleting a measure on a real Postgres (#228, docs/agents/goals.md): only one
// with no entry, no goal target and no habit link goes, and never anyone
// else's. Deleting a measure cascades to its entries, so an entry logged
// while the delete runs is the case that matters: it lands just before the
// delete's batch (`justBefore`), or is held uncommitted in a sleeping batch
// while the delete starts. Only the session (auth()), the zone, the limiter,
// `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'UTC' }))

import { randomUUID } from 'node:crypto'
import { eq, inArray, sql, type SQL } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import {
  eventSeries,
  goals,
  goalSeriesLinks,
  goalTargets,
  measureEntries,
  measures,
  users,
} from '@/db/schema'
import { MAX_MEASURES } from '@/lib/schemas/goals'
import { createGoal } from '@/server/actions/goals'
import { deleteMeasure } from '@/server/actions/measures'
import { getUnusedMeasures } from '@/server/queries/goals'
import { addMeasureEntry, resetDatabase, seedRunningGoal } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '22800000-0000-4000-8000-000000000228'
const OTHER = '22800000-0000-4000-8000-000000000229'
const DAY = '2026-12-01'
const KM = 5
const SERIES = {
  title: 'Run',
  freq: 'daily',
  startMinutes: 420,
  durationMin: 30,
  timeZone: 'UTC',
} as const
const IN_USE = { error: 'This measure has entries or a goal uses it, so it cannot be deleted.' }
const NOT_FOUND = { error: 'Measure not found' }
/** The first statement of the delete's batch: the row lock. */
const LOCK = 'select "id" from "measures"'
/** How long the in-flight entry stays uncommitted. */
const IN_FLIGHT_SECONDS = 1
const POLL_MS = 20
const POLL_ATTEMPTS = 100

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-228@example.test', name: 'Owner', username: 'pg_228' },
    { id: OTHER, email: 'pg-229@example.test', name: 'Other', username: 'pg_229' },
  ])
})

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
})

afterEach(async () => {
  restoreFetch()
  const mine = [OWNER, OTHER]
  await db.delete(goals).where(inArray(goals.userId, mine))
  await db.delete(eventSeries).where(inArray(eventSeries.userId, mine))
  await db.delete(measures).where(inArray(measures.userId, mine))
})

async function seedMeasure(name: string, userId = OWNER): Promise<string> {
  const [row] = await db
    .insert(measures)
    .values({ userId, name, dimension: 'distance' })
    .returning({ id: measures.id })
  return row!.id
}

const logEntry = (measureId: string) => () => addMeasureEntry(OWNER, measureId, KM, DAY)

async function measureCount(id: string): Promise<number> {
  return db.$count(measures, eq(measures.id, id))
}

async function entryCount(measureId: string): Promise<number> {
  return db.$count(measureEntries, eq(measureEntries.measureId, measureId))
}

async function unusedNames(): Promise<string[]> {
  return (await getUnusedMeasures()).map((measure) => measure.name)
}

/** Answers once another connection's activity matches; throws `never` when none does in time. */
async function untilActivity(condition: SQL, never: string): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    await db.execute(sql`select pg_stat_clear_snapshot()`)
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where pid <> pg_backend_pid() and ${condition}`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error(never)
}

describe('deleteMeasure on Postgres (#228)', () => {
  it('deletes the unused measure it is given and no other', async () => {
    const gone = await seedMeasure('Old')
    const kept = await seedMeasure('Kept')
    expect(await unusedNames()).toEqual(['Kept', 'Old'])

    expect(await deleteMeasure({ id: gone })).toEqual({ data: { id: gone } })

    expect(await measureCount(gone)).toBe(0)
    expect(await measureCount(kept)).toBe(1)
    expect(await unusedNames()).toEqual(['Kept'])
  })

  it('refuses a measure with an entry, and keeps both', async () => {
    const id = await seedMeasure('Logged')
    await logEntry(id)()

    expect(await unusedNames()).toEqual([])
    expect(await deleteMeasure({ id })).toEqual(IN_USE)
    expect([await measureCount(id), await entryCount(id)]).toEqual([1, 1])
  })

  it.each([false, true])('refuses a measure a goal targets (archived: %s)', async (archived) => {
    const { measureId } = await seedRunningGoal(OWNER, {
      title: 'Runs',
      measureName: 'Runs km',
      archived,
    })
    // Without its entries, the target alone must refuse.
    await db.delete(measureEntries).where(eq(measureEntries.measureId, measureId))

    expect(await unusedNames()).toEqual([])
    expect(await deleteMeasure({ id: measureId })).toEqual(IN_USE)
    expect(await measureCount(measureId)).toBe(1)
    expect(await db.$count(goalTargets, eq(goalTargets.measureId, measureId))).toBeGreaterThan(0)
  })

  it('refuses a measure only a habit’s check-in asks for, and the link keeps asking', async () => {
    const asked = await seedMeasure('Asked for')
    const { goalId } = await seedRunningGoal(OWNER, {
      title: 'Runs',
      measureName: 'Runs km',
      archived: false,
    })
    const [series] = await db
      .insert(eventSeries)
      .values({ ...SERIES, userId: OWNER })
      .returning({ id: eventSeries.id })
    await db
      .insert(goalSeriesLinks)
      .values({ goalId, userId: OWNER, seriesId: series!.id, promptMeasureId: asked })

    expect(await unusedNames()).toEqual([])
    expect(await deleteMeasure({ id: asked })).toEqual(IN_USE)
    const [link] = await db
      .select({ asks: goalSeriesLinks.promptMeasureId })
      .from(goalSeriesLinks)
      .where(eq(goalSeriesLinks.goalId, goalId))
    expect(link).toEqual({ asks: asked })
  })

  it('never lists or deletes another user’s measure', async () => {
    const id = await seedMeasure('Theirs', OTHER)

    expect(await unusedNames()).toEqual([])
    expect(await deleteMeasure({ id })).toEqual(NOT_FOUND)
    expect(await measureCount(id)).toBe(1)
  })

  it('frees a place under MAX_MEASURES', async () => {
    const rows = Array.from({ length: MAX_MEASURES }, (_, i) => ({
      userId: OWNER,
      name: `Measure ${i}`,
      dimension: 'distance' as const,
    }))
    const [first] = await db.insert(measures).values(rows).returning({ id: measures.id })
    const measureId = randomUUID()
    const target = { kind: 'above', window: 'week', aggregation: 'sum', value: KM }
    const goal = {
      title: 'One more',
      measures: [{ id: measureId, name: 'One more km', dimension: 'distance' }],
      targets: [{ ...target, measureId, label: 'Weekly' }],
    }
    expect(await createGoal(goal)).toEqual({ error: `You can have ${MAX_MEASURES} measures` })

    expect(await deleteMeasure({ id: first!.id })).toEqual({ data: { id: first!.id } })

    expect(await createGoal(goal)).toHaveProperty('data')
  })
})

describe('a measure put to use while the delete runs (#228)', () => {
  it('keeps an entry that lands just before the delete', async () => {
    const id = await seedMeasure('Raced')
    const raced = justBefore(LOCK, logEntry(id))

    const result = await deleteMeasure({ id })

    expect(raced()).toBe(true)
    expect(result).toEqual(IN_USE)
    expect(await entryCount(id)).toBe(1)
  })

  it('keeps a measure a goal starts to target just before the delete', async () => {
    const id = await seedMeasure('Raced')
    const { goalId } = await seedRunningGoal(OWNER, {
      title: 'Runs',
      measureName: 'Runs km',
      archived: false,
    })
    const raced = justBefore(LOCK, () =>
      db.update(goalTargets).set({ measureId: id }).where(eq(goalTargets.goalId, goalId)),
    )

    const result = await deleteMeasure({ id })

    expect(raced()).toBe(true)
    expect(result).toEqual(IN_USE)
    expect(await measureCount(id)).toBe(1)
  })

  // The entry is inserted but not committed when the delete starts, so the
  // delete's first snapshot holds no entry. It must wait for the measure's row
  // and look again: a lone DELETE would wait, then go on and cascade.
  it('keeps an entry still uncommitted as the delete starts', async () => {
    const id = await seedMeasure('In flight')
    const inFlight = db.batch([
      db.insert(measureEntries).values({
        userId: OWNER,
        measureId: id,
        value: KM,
        localDate: DAY,
        occurredAt: new Date(`${DAY}T12:00:00Z`),
        source: 'manual',
      }),
      db.execute(sql`select pg_sleep(${IN_FLIGHT_SECONDS})`),
    ])
    try {
      await untilActivity(
        sql`ltrim(query) like 'select pg_sleep(%'`,
        'the in-flight entry never reached its sleep',
      )
      const deleting = deleteMeasure({ id })
      await untilActivity(
        sql`wait_event_type = 'Lock' and query like '%"measures"%'`,
        'the delete never waited on the in-flight entry',
      )
      expect(await deleting).toEqual(IN_USE)
    } finally {
      // Never left to commit during the cleanup or the next case.
      await inFlight
    }

    expect(await entryCount(id)).toBe(1)
  })
})
