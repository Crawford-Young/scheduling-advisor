import { beforeEach, describe, expect, it, vi } from 'vitest'

// A day check-in names what changed: an entry writes its answer, its note or
// both, and a part it does not name keeps what is stored. Run against a real
// Postgres, because the stored part is kept inside the write itself.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, eventSeries, events, users } from '@/db/schema'
import {
  DAY_CHECK_IN_GONE_ERROR,
  saveDayCheckInChangesFor,
  saveDayCheckInFor,
} from '@/server/core/check-ins'
import { SESSION_CHECK_IN_ERROR } from '@/lib/day-check-in'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '77000000-0000-4000-8000-000000000901'
const OTHER = '77000000-0000-4000-8000-000000000902'
const LUNCH = '77000000-0000-4000-8000-000000000911'
const WALK = '77000000-0000-4000-8000-000000000912'
const START = new Date('2026-12-07T12:00:00Z')
const END = new Date('2026-12-07T13:00:00Z')

interface Stored {
  readonly result: unknown
  readonly status: string
}

async function stored(eventId: string): Promise<Stored> {
  const [row] = await db
    .select({ results: checkIns.results, status: events.status })
    .from(events)
    .leftJoin(checkIns, eq(checkIns.eventId, events.id))
    .where(eq(events.id, eventId))
  return { result: (row!.results as unknown[] | null)?.[0] ?? null, status: row!.status }
}

const whole = (status: string, note?: string): unknown => ({
  itemId: '__event__',
  status,
  ...(note === undefined ? {} : { note }),
})

beforeEach(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'owner@example.com' },
    { id: OTHER, email: 'other@example.com' },
  ])
  await db.insert(events).values(
    [LUNCH, WALK].map((id) => ({
      id,
      userId: OWNER,
      title: 'Made-up event',
      startAt: START,
      endAt: END,
    })),
  )
})

describe('saveDayCheckInChangesFor', () => {
  it('writes a note and keeps the stored answer and event status', async () => {
    await saveDayCheckInFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'didnt' }] })
    const saved = await saveDayCheckInChangesFor(OWNER, {
      entries: [{ eventId: LUNCH, note: 'soup' }],
    })
    expect(saved).toHaveProperty('data')
    expect(await stored(LUNCH)).toEqual({ result: whole('skipped', 'soup'), status: 'pending' })
  })

  it('writes an answer and keeps the stored note', async () => {
    await saveDayCheckInFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'didnt', note: 'soup' }] })
    await saveDayCheckInChangesFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'did' }] })
    expect(await stored(LUNCH)).toEqual({ result: whole('done', 'soup'), status: 'completed' })
  })

  it('writes a first answer with no note', async () => {
    await saveDayCheckInChangesFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'did' }] })
    expect(await stored(LUNCH)).toEqual({ result: whole('done'), status: 'completed' })
  })

  it('clears the note alone, and writes both parts when both are named', async () => {
    const entries = [LUNCH, WALK].map((eventId) => ({ eventId, answer: 'did', note: 'old' }))
    await saveDayCheckInFor(OWNER, { entries })
    await saveDayCheckInChangesFor(OWNER, {
      entries: [
        { eventId: LUNCH, note: '' },
        { eventId: WALK, answer: 'didnt', note: 'new' },
      ],
    })
    expect(await stored(LUNCH)).toEqual({ result: whole('done'), status: 'completed' })
    expect(await stored(WALK)).toEqual({ result: whole('skipped', 'new'), status: 'pending' })
  })

  it('keeps both parts when an answer and a note are saved at the same moment', async () => {
    await saveDayCheckInFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'did', note: 'old' }] })
    await Promise.all([
      saveDayCheckInChangesFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'didnt' }] }),
      saveDayCheckInChangesFor(OWNER, { entries: [{ eventId: LUNCH, note: 'new' }] }),
    ])
    expect(await stored(LUNCH)).toEqual({ result: whole('skipped', 'new'), status: 'pending' })
  })

  it('refuses a note with no stored answer, a session check-in and another person', async () => {
    const note = { entries: [{ eventId: LUNCH, note: 'soup' }] }
    expect(await saveDayCheckInChangesFor(OWNER, note)).toEqual({ error: DAY_CHECK_IN_GONE_ERROR })
    expect(await saveDayCheckInChangesFor(OTHER, note)).toEqual({ error: 'Event not found' })
    const results = [{ itemId: 'squat', status: 'done' as const }]
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: LUNCH, routeId: 'r', occurredAt: START, results })
    expect(await saveDayCheckInChangesFor(OWNER, note)).toEqual({ error: SESSION_CHECK_IN_ERROR })
    expect((await stored(LUNCH)).result).toEqual(results[0])
  })

  it('writes nothing when one note of several has no stored answer', async () => {
    await saveDayCheckInFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'did', note: 'old' }] })
    const entries = [
      { eventId: LUNCH, note: 'new' },
      { eventId: WALK, note: 'soup' },
    ]
    expect(await saveDayCheckInChangesFor(OWNER, { entries })).toEqual({
      error: DAY_CHECK_IN_GONE_ERROR,
    })
    expect((await stored(LUNCH)).result).toEqual(whole('done', 'old'))
    expect((await stored(WALK)).result).toBeNull()
  })

  it('gives a note-only save the event’s current start and series', async () => {
    await saveDayCheckInFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'did' }] })
    const [series] = await db
      .insert(eventSeries)
      .values({
        userId: OWNER,
        title: 'Made-up series',
        freq: 'daily',
        startMinutes: 600,
        durationMin: 60,
        timeZone: 'UTC',
      })
      .returning({ id: eventSeries.id })
    const moved = new Date('2026-12-07T15:00:00Z')
    await db
      .update(events)
      .set({ startAt: moved, endAt: new Date('2026-12-07T16:00:00Z'), seriesId: series!.id })
      .where(eq(events.id, LUNCH))
    await saveDayCheckInChangesFor(OWNER, { entries: [{ eventId: LUNCH, note: 'soup' }] })
    const [row] = await db
      .select({ occurredAt: checkIns.occurredAt, seriesId: checkIns.seriesId })
      .from(checkIns)
      .where(eq(checkIns.eventId, LUNCH))
    expect(row).toEqual({ occurredAt: moved, seriesId: series!.id })
  })

  it.each([
    ['another person’s row', { userId: OTHER, itemId: '__event__' }],
    ['a row that answers one item', { userId: OWNER, itemId: 'squat' }],
  ])('writes no note into %s', async (_name, { userId, itemId }) => {
    const results = [{ itemId, status: 'done' as const }]
    await db.insert(checkIns).values({ userId, eventId: LUNCH, occurredAt: START, results })
    const saved = await saveDayCheckInChangesFor(OWNER, {
      entries: [{ eventId: LUNCH, note: 'soup' }],
    })
    expect(saved).toEqual({ error: DAY_CHECK_IN_GONE_ERROR })
    expect((await stored(LUNCH)).result).toEqual(results[0])
  })

  it('still clears a stored note when a whole answer leaves it out', async () => {
    await saveDayCheckInFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'did', note: 'old' }] })
    await saveDayCheckInFor(OWNER, { entries: [{ eventId: LUNCH, answer: 'did' }] })
    expect((await stored(LUNCH)).result).toEqual(whole('done'))
  })
})
