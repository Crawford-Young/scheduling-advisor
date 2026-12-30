import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A new series whose first session is today but has begun, against a real
// Postgres (docs/agents/series-and-habits.md). Only `next/cache` and
// `server-only` are mocked; the clock is set, `Date` alone.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { createSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '91000000-0000-4000-8000-000000000910'
const CLIENT_ID = '91000000-e29b-41d4-a716-446655440910'
const DURATION_MIN = 30
const MINUTES_PER_HOUR = 60
const LEAD_MIN = 10
/** A Wednesday. */
const TODAY = '2027-03-10'
const NINE = `${TODAY}T09:00:00.000Z`

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-today@example.test', name: 'Owner', username: 'pg_today' })
})

afterEach(async () => {
  vi.useRealTimers()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

function setNow(iso: string): void {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(iso))
}

async function create(over: Record<string, unknown> = {}) {
  const result = await createSeriesFor(OWNER, {
    title: 'Run',
    freq: 'daily',
    startMinutes: 9 * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
    anchorStartAt: NINE,
    remindMinutesBefore: LEAD_MIN,
    ...over,
  })
  if (!('data' in result)) throw new Error('the series was not created')
  return result.data
}

async function rows() {
  return db
    .select({ startAt: events.startAt, reminderSentAt: events.reminderSentAt })
    .from(events)
    .where(eq(events.userId, OWNER))
    .orderBy(asc(events.startAt))
}

async function starts(): Promise<string[]> {
  return (await rows()).map((row) => row.startAt!.toISOString())
}

async function storedMark(): Promise<string> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
  return row!.generatedThrough!.toISOString()
}

describe('a new series whose first session is today', () => {
  it.each([
    ['has begun', `${TODAY}T09:05:00.000Z`],
    ['has ended', `${TODAY}T20:00:00.000Z`],
  ])('has that session when it %s, with no reminder left to send', async (_name, now) => {
    setNow(now)

    await create()

    const stored = await rows()
    expect(stored[0]!.startAt!.toISOString()).toBe(NINE)
    expect(stored[1]!.startAt!.toISOString()).toBe('2027-03-11T09:00:00.000Z')
    expect(stored[0]!.reminderSentAt!.toISOString()).toBe(now)
    expect(stored.slice(1).every((row) => row.reminderSentAt === null)).toBe(true)
    // Eight weeks from now.
    expect(await storedMark()).toBe(
      new Date(Date.parse(now) + 8 * 7 * 24 * 3_600_000).toISOString(),
    )
  })

  it.each([
    // 00:05 on the 11th in Auckland (UTC+13), still the 10th in UTC.
    ['Pacific/Auckland', 5, '2027-03-10T11:05:00.000Z', '2027-03-10T11:20:00.000Z'],
    // 23:50 on the 9th in Honolulu (UTC-10), already the 10th in UTC.
    ['Pacific/Honolulu', 1430, '2027-03-10T09:50:00.000Z', '2027-03-10T09:55:00.000Z'],
    // The day New York's clock springs forward: 00:30 EST, read at noon EDT.
    ['America/New_York', 30, '2027-03-14T05:30:00.000Z', '2027-03-14T16:00:00.000Z'],
    // The day it falls back: 00:30 EDT, read at noon EST.
    ['America/New_York', 30, '2027-11-07T04:30:00.000Z', '2027-11-07T17:00:00.000Z'],
  ])('reads today in %s (minute %i, %s)', async (timeZone, startMinutes, anchor, now) => {
    setNow(now)

    await create({ timeZone, startMinutes, anchorStartAt: anchor })

    const stored = await starts()
    expect(stored[0]).toBe(anchor)
    expect(Date.parse(stored[1]!)).toBeGreaterThan(Date.parse(now))
  })

  it('has every time of today from the anchor on, and none before it', async () => {
    setNow(`${TODAY}T20:00:00.000Z`)

    await create({
      slots: [
        { slot: 1, startMinutes: 7 * MINUTES_PER_HOUR, durationMin: DURATION_MIN },
        { slot: 2, startMinutes: 18 * MINUTES_PER_HOUR, durationMin: DURATION_MIN },
      ],
    })

    expect((await starts()).slice(0, 3)).toEqual([
      NINE,
      `${TODAY}T18:00:00.000Z`,
      '2027-03-11T07:00:00.000Z',
    ])
  })

  it('invents no session today for a rule that runs on another weekday', async () => {
    setNow(`${TODAY}T10:00:00.000Z`)

    await create({ freq: 'weekly', weekdays: [5] })

    expect((await starts())[0]).toBe('2027-03-12T09:00:00.000Z')
  })

  it('has today’s session when the series ends today', async () => {
    setNow(`${TODAY}T10:00:00.000Z`)
    const until = new Date(`${TODAY}T23:59:59.999Z`)

    await create({ until: until.toISOString() })

    expect(await starts()).toEqual([NINE])
    expect(await storedMark()).toBe(until.toISOString())
  })

  it('is one series with one set of rows when the create is retried under its id', async () => {
    setNow(`${TODAY}T10:00:00.000Z`)
    await create({ id: CLIENT_ID })
    const before = await rows()
    setNow(`${TODAY}T10:01:00.000Z`)

    const retried = await create({ id: CLIENT_ID })

    expect(retried.id).toBe(CLIENT_ID)
    expect(await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))).toHaveLength(1)
    expect(await rows()).toEqual(before)
  })

  it('is neither repeated nor skipped over by the later fill', async () => {
    setNow(`${TODAY}T10:00:00.000Z`)
    await create()
    const created = await starts()
    setNow('2027-03-11T10:00:00.000Z')

    await generateEvents(OWNER)

    const filled = await starts()
    expect(filled.slice(0, created.length)).toEqual(created)
    expect(filled).toHaveLength(created.length + 1)
    expect(new Set(filled).size).toBe(filled.length)
    const gaps = filled.slice(1).map((at, i) => Date.parse(at) - Date.parse(filled[i]!))
    expect(new Set(gaps)).toEqual(new Set([24 * 3_600_000]))
  })
})

describe('a new series whose anchor is not earlier today', () => {
  it('has nothing in the past when the anchor was yesterday', async () => {
    setNow(`${TODAY}T10:00:00.000Z`)

    await create({ anchorStartAt: '2027-03-09T09:00:00.000Z' })

    expect((await starts())[0]).toBe('2027-03-11T09:00:00.000Z')
    expect((await rows())[0]!.reminderSentAt).toBeNull()
  })
})
