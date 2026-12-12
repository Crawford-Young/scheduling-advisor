import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The Events table's "when" order (#757) against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). The order is
// a union's ORDER BY over SQL-computed columns, so only Postgres can answer
// it: each case reads the titles `getEventTable` returns, with `now` passed
// in. Only the session (auth()) is mocked.

vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { auth } from '@/auth'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { DEFAULT_EVENTS_VIEW, type EventsView } from '@/lib/events-view'
import { getEventTable } from '@/server/queries/event-table'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '7a000000-0000-4000-8000-00000000007a'
const STRANGER = '7b000000-0000-4000-8000-00000000007b'
const ALL_PAST = '7c000000-0000-4000-8000-00000000007c'
const NOW = new Date('2030-03-12T12:00:00.000Z')
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const HALF_HOUR_MIN = 30
const NINE_AM_MINUTES = 9 * 60
const TIE_HOURS = 5

function at(offsetMs: number): Date {
  return new Date(NOW.getTime() + offsetMs)
}

function signedInAs(userId: string): void {
  vi.mocked(auth).mockResolvedValue({ user: { id: userId } } as never)
}

async function titles(userId: string, view: Partial<EventsView> = {}): Promise<string[]> {
  signedInAs(userId)
  const { entries } = await getEventTable({ ...DEFAULT_EVENTS_VIEW, ...view }, NOW)
  return entries.map((entry) => (entry.kind === 'series' ? entry.series.title : entry.event.title))
}

async function series(userId: string, title: string): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId,
      title,
      freq: 'daily',
      startMinutes: NINE_AM_MINUTES,
      durationMin: HALF_HOUR_MIN,
      timeZone: 'UTC',
      generatedThrough: at(DAY_MS),
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

interface EventSeed {
  readonly userId: string
  readonly title: string
  readonly startAt: Date | null
  readonly seriesId?: string
  readonly status?: 'pending' | 'completed'
}

async function event(seed: EventSeed): Promise<void> {
  await db.insert(events).values({
    userId: seed.userId,
    seriesId: seed.seriesId ?? null,
    title: seed.title,
    startAt: seed.startAt,
    endAt:
      seed.startAt === null ? null : new Date(seed.startAt.getTime() + HALF_HOUR_MIN * MINUTE_MS),
    status: seed.status ?? 'pending',
  })
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values(
    [OWNER, STRANGER, ALL_PAST].map((id, index) => ({
      id,
      email: `pg-event-order-${index}@example.test`,
      name: `User ${index}`,
      username: `pg_eo_${index}`,
    })),
  )

  // A series sorts by its next occurrence, not its first or its last.
  const run = await series(OWNER, 'Run')
  await event({ userId: OWNER, seriesId: run, title: 'Run', startAt: at(-DAY_MS) })
  await event({ userId: OWNER, seriesId: run, title: 'Run', startAt: at(HOUR_MS) })
  await event({ userId: OWNER, seriesId: run, title: 'Run', startAt: at(3 * DAY_MS) })
  await event({ userId: OWNER, title: 'Dentist', startAt: at(2 * HOUR_MS) })

  // Three at the same instant, a series among them: title order, case aside.
  await event({ userId: OWNER, title: 'Beta', startAt: at(TIE_HOURS * HOUR_MS) })
  await event({ userId: OWNER, title: 'alpha', startAt: at(TIE_HOURS * HOUR_MS) })
  const yoga = await series(OWNER, 'Yoga')
  await event({ userId: OWNER, seriesId: yoga, title: 'Yoga', startAt: at(TIE_HOURS * HOUR_MS) })

  // Done ahead of time: not upcoming, though it starts after now.
  await event({
    userId: OWNER,
    title: 'Completed call',
    startAt: at(HALF_HOUR_MIN * MINUTE_MS),
    status: 'completed',
  })
  // Starting right now is no longer upcoming.
  await event({ userId: OWNER, title: 'Starts now', startAt: NOW })
  await event({ userId: OWNER, title: 'Past lunch', startAt: at(-HOUR_MS) })
  // A series with no future occurrence is past as of its latest one. Another
  // user's row naming it must not make it upcoming.
  const swim = await series(OWNER, 'Swim')
  await event({ userId: OWNER, seriesId: swim, title: 'Swim', startAt: at(-5 * DAY_MS) })
  await event({ userId: OWNER, seriesId: swim, title: 'Swim', startAt: at(-2 * HOUR_MS) })
  await event({ userId: STRANGER, seriesId: swim, title: 'Planted', startAt: at(MINUTE_MS) })
  // Nothing to place in time: last, by title.
  await event({ userId: OWNER, title: 'No time', startAt: null })
  await series(OWNER, 'Empty series')

  await event({ userId: ALL_PAST, title: 'Last month', startAt: at(-30 * DAY_MS) })
  await event({ userId: ALL_PAST, title: 'Yesterday', startAt: at(-DAY_MS) })
  await event({
    userId: ALL_PAST,
    title: 'Done last week',
    startAt: at(-7 * DAY_MS),
    status: 'completed',
  })
  const old = await series(ALL_PAST, 'Old habit')
  await event({ userId: ALL_PAST, seriesId: old, title: 'Old habit', startAt: at(-3 * DAY_MS) })
})

beforeEach(() => {
  vi.mocked(auth).mockReset()
})

describe('the Events table, sorted by when', () => {
  it('opens on upcoming items by next start, then past and completed ones, then the timeless', async () => {
    expect(await titles(OWNER)).toEqual([
      'Run',
      'Dentist',
      'alpha',
      'Beta',
      'Yoga',
      'Completed call',
      'Starts now',
      'Past lunch',
      'Swim',
      'Empty series',
      'No time',
    ])
  })

  it('latest first reverses only the upcoming items; the rest still follow', async () => {
    expect(await titles(OWNER, { dir: 'desc' })).toEqual([
      'alpha',
      'Beta',
      'Yoga',
      'Dentist',
      'Run',
      'Completed call',
      'Starts now',
      'Past lunch',
      'Swim',
      'Empty series',
      'No time',
    ])
  })

  it('with nothing upcoming, lists the most recent first', async () => {
    expect(await titles(ALL_PAST)).toEqual([
      'Yesterday',
      'Old habit',
      'Done last week',
      'Last month',
    ])
  })

  it('keeps the order under the type filters', async () => {
    expect(await titles(OWNER, { type: 'repeating' })).toEqual([
      'Run',
      'Yoga',
      'Swim',
      'Empty series',
    ])
    expect(await titles(OWNER, { type: 'one-off' })).toEqual([
      'Dentist',
      'alpha',
      'Beta',
      'Completed call',
      'Starts now',
      'Past lunch',
      'No time',
    ])
  })

  it("never lists another user's rows", async () => {
    expect(await titles(STRANGER)).toEqual([])
  })
})
