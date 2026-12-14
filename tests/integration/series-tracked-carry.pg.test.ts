import { beforeAll, describe, expect, it, vi } from 'vitest'

// Optional tracking (#798) against a real Postgres (docs/agents/testing-and-qa.md,
// "Postgres integration tests"). A new series is tracked by default, and a
// change to a series' `tracked` reaches every pending occurrence of it, past
// ones too, so a pending row earlier today joins or leaves tonight's check-in.
// A completed row keeps the value it was done with. Both the plain save and a
// rule edit carry it. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '5a000000-0000-4000-8000-000000000798'
const MINUTES_PER_HOUR = 60
const START_HOUR = 6
const NEW_START_HOUR = 7
const DURATION_MIN = 30
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-tracked@example.test', name: 'Owner', username: 'pg_tracked' })
})

/** A daily series through the app's own create, plus a past pending row and a past done one. */
async function seedSeries(
  title: string,
  tracked?: boolean,
): Promise<{ readonly id: string; readonly pastPendingId: string; readonly doneId: string }> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: START_HOUR * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
    ...(tracked === undefined ? {} : { tracked }),
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const flag = created.data.tracked
  const pastAt = new Date(Date.now() - HOUR_MS)
  const doneAt = new Date(Date.now() - DAY_MS)
  const [pastPending, done] = await db
    .insert(events)
    .values([
      { userId: OWNER, seriesId: id, title, startAt: pastAt, endAt: pastAt, tracked: flag },
      {
        userId: OWNER,
        seriesId: id,
        title,
        startAt: doneAt,
        endAt: doneAt,
        status: 'completed' as const,
        tracked: flag,
      },
    ])
    .returning({ id: events.id })
  return { id, pastPendingId: pastPending!.id, doneId: done!.id }
}

async function rowsOf(seriesId: string) {
  return db
    .select({ id: events.id, status: events.status, tracked: events.tracked })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), eq(events.userId, OWNER)))
}

async function seriesTracked(id: string): Promise<boolean | undefined> {
  const [row] = await db
    .select({ tracked: eventSeries.tracked })
    .from(eventSeries)
    .where(eq(eventSeries.id, id))
  return row?.tracked
}

describe('optional tracking on a series (#798)', () => {
  it('tracks a new series and its occurrences by default', async () => {
    const created = await createSeriesFor(OWNER, {
      title: 'Default',
      freq: 'daily',
      startMinutes: START_HOUR * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
    })
    if (!('data' in created)) throw new Error('the series was not created')

    expect(await seriesTracked(created.data.id)).toBe(true)
    const rows = await rowsOf(created.data.id)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((row) => row.tracked)).toBe(true)
  })

  it('tracking a series tracks every pending occurrence, past ones too, and no done one', async () => {
    const { id, pastPendingId, doneId } = await seedSeries('Track on', false)

    const result = await updateSeriesFor(OWNER, { id, tracked: true })

    expect(result).toHaveProperty('data')
    expect(await seriesTracked(id)).toBe(true)
    const rows = await rowsOf(id)
    const pending = rows.filter((row) => row.status === 'pending')
    expect(pending.length).toBeGreaterThan(1)
    expect(pending.every((row) => row.tracked)).toBe(true)
    expect(rows.find((row) => row.id === pastPendingId)?.tracked).toBe(true)
    expect(rows.find((row) => row.id === doneId)?.tracked).toBe(false)
  })

  it('a rule edit that untracks the series untracks its kept and rebuilt pending rows', async () => {
    const { id, pastPendingId, doneId } = await seedSeries('Track off')

    const result = await updateSeriesFor(OWNER, {
      id,
      startMinutes: NEW_START_HOUR * MINUTES_PER_HOUR,
      tracked: false,
    })

    expect(result).toHaveProperty('data')
    expect(await seriesTracked(id)).toBe(false)
    const rows = await rowsOf(id)
    const pending = rows.filter((row) => row.status === 'pending')
    expect(pending.length).toBeGreaterThan(1)
    expect(pending.every((row) => !row.tracked)).toBe(true)
    expect(rows.find((row) => row.id === pastPendingId)?.tracked).toBe(false)
    expect(rows.find((row) => row.id === doneId)?.tracked).toBe(true)
  })
})
