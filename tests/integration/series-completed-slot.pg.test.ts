import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A series rule edit never adds a second row on the slot of an upcoming
// occurrence already completed (#797, docs/agents/series-and-habits.md). The
// person checks in "did" early through the app's own day check-in
// (`saveDayCheckInFor`), which marks the row completed; the edit's DELETE takes
// pending rows alone, so the completed row stays, and the rebuild must read it
// as holding its slot. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events, eventSeries, users } from '@/db/schema'
import { saveDayCheckInFor } from '@/server/core/check-ins'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '79700000-0000-4000-8000-000000000797'
const MINUTES_PER_HOUR = 60
const MS_PER_MINUTE = 60_000
const OLD_START_HOUR = 6
const NEW_START_HOUR = 7
/** How far the new-time edit moves each slot. */
const MOVE_MS = (NEW_START_HOUR - OLD_START_HOUR) * MINUTES_PER_HOUR * MS_PER_MINUTE
const OLD_DURATION_MIN = 30
/** A longer session at the same time: every slot keeps its instant. */
const NEW_DURATION_MIN = 45
/** The upcoming occurrence the person completed early: the third one. */
const COMPLETED_INDEX = 2

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-797@example.test', name: 'Owner', username: 'pg_797' })
})

beforeEach(async () => {
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

async function rowsAt(seriesId: string, startAt: Date) {
  return db
    .select({ id: events.id, status: events.status })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), eq(events.startAt, startAt)))
}

async function upcomingOf(seriesId: string) {
  return db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, new Date())))
    .orderBy(asc(events.startAt))
}

/** A daily 06:00 UTC series through the app's own create, its third upcoming occurrence done. */
async function seedCompleted(title: string) {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: OLD_START_HOUR * MINUTES_PER_HOUR,
    durationMin: OLD_DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const row = (await upcomingOf(id))[COMPLETED_INDEX]!
  const saved = await saveDayCheckInFor(OWNER, { entries: [{ eventId: row.id, answer: 'did' }] })
  if ('error' in saved) throw new Error('the check-in was not saved')
  expect(await rowsAt(id, row.startAt!)).toEqual([{ id: row.id, status: 'completed' }])
  return { id, completed: row.id, slot: row.startAt! }
}

describe('a rule edit keeps a completed upcoming occurrence’s slot (#797)', () => {
  it('leaves exactly one row on the completed slot: the completed one', async () => {
    const seeded = await seedCompleted('Run, done early')

    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    expect(await rowsAt(seeded.id, seeded.slot)).toEqual([
      { id: seeded.completed, status: 'completed' },
    ])
    // The edit did rebuild the rest, and no upcoming slot holds two rows.
    const upcoming = await upcomingOf(seeded.id)
    const slots = new Set(upcoming.map((row) => row.startAt!.getTime()))
    expect(slots.size).toBe(upcoming.length)
    expect(upcoming.length).toBeGreaterThan(COMPLETED_INDEX + 1)
  })

  it('a new time leaves the completed row alone on its slot, beside the new one', async () => {
    const seeded = await seedCompleted('Run, done early, moved')

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      startMinutes: NEW_START_HOUR * MINUTES_PER_HOUR,
    })

    expect(result).toHaveProperty('data')
    expect(await rowsAt(seeded.id, seeded.slot)).toEqual([
      { id: seeded.completed, status: 'completed' },
    ])
    const newSlot = new Date(seeded.slot.getTime() + MOVE_MS)
    expect(await rowsAt(seeded.id, newSlot)).toEqual([
      expect.objectContaining({ status: 'pending' }),
    ])
  })
})
