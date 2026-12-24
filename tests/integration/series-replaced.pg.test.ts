import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The plan editor's line about its series (cybond-specs#2), against a real
// Postgres: `replacedBySeriesEdit` is read as the session page reads it, then
// the series really is changed, and each session's hand-written plan is looked
// for. The two must agree for every kind of session and every change made in
// the series' own form. The calendar's changes keep some plans the line warns
// about, which is why it says "can"; the last two tests hold which.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))

import { and, asc, eq, gt, inArray } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { saveSessionPlanFor } from '@/server/core/session-plan'
import { getSessionForEvent } from '@/server/queries/sessions'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '64000000-0000-4000-8000-000000000064'
const CALENDAR = 'cal-replaced'
const MONDAY = 1
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
const START_MINUTES = 540
const MOVED_START_MINUTES = 600
const LATER_START_MINUTES = 660
const DURATION_MIN = 60
const LONGER_MIN = 90
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR
const HAND_WRITTEN = 'Written by hand'

function plan(name: string): SessionPlan {
  const item = { id: 'plank', name, dose: { kind: 'hold', holds: 3, holdSec: 30 }, cues: [] }
  return { routes: [{ id: 'main', name: 'Main', items: [item] }] } as SessionPlan
}
const SERIES_PLAN = plan('Plank')
const DETAILS: DetailBlock[] = [{ id: 'ex', kind: 'exercise', plan: SERIES_PLAN, shared: false }]

const inDays = (days: number): Date => new Date(Date.now() + days * MS_PER_DAY)

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({
    id: OWNER,
    email: 'pg-replaced@example.test',
    name: 'Owner',
    username: 'pg_replaced',
  })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CALENDAR,
    summary: 'Imported',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
})

beforeEach(async () => {
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/** A series on every day of the week, with its upcoming sessions generated. */
async function addSeries(fixed = false): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Core session',
      freq: 'weekly',
      weekdays: EVERY_DAY,
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      details: DETAILS,
    })
    .returning({ id: eventSeries.id })
  const id = row!.id
  const generated = await updateSeriesFor(OWNER, { id, startMinutes: MOVED_START_MINUTES })
  expect(generated).toHaveProperty('data')
  if (fixed) expect(await updateSeriesFor(OWNER, { id, fixed: true })).toHaveProperty('data')
  return id
}

/** An event of its own row, a session of `seriesId` or a one-off. */
async function addEvent(seriesId: string | null, startAt: Date): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      seriesId,
      title: 'Core session',
      startAt,
      endAt: new Date(startAt.getTime() + MS_PER_HOUR),
      details: DETAILS,
    })
    .returning({ id: events.id })
  return row!.id
}

type Kind = 'plain' | 'checkedIn' | 'linked' | 'fixed' | 'completed' | 'started' | 'oneOff'

/** One session of each kind, the upcoming ones on days the series really generated. */
async function oneOfEach(seriesId: string): Promise<Readonly<Record<Kind, string>>> {
  // From two days out, so no session starts while the test runs.
  const rows = await db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, inDays(2))))
    .orderBy(asc(events.startAt))
  const [plain, checkedIn, linked, fixed, completed] = rows.map((row) => row.id)
  await db.insert(checkIns).values({
    userId: OWNER,
    eventId: checkedIn!,
    seriesId,
    occurredAt: new Date(),
    results: [],
  })
  await db.insert(googleEventLinks).values({
    userId: OWNER,
    calendarId: CALENDAR,
    googleEventId: linked!,
    kind: 'event',
    eventId: linked!,
    etag: 'etag',
  })
  await db.update(events).set({ fixed: true }).where(eq(events.id, fixed!))
  await db.update(events).set({ status: 'completed' }).where(eq(events.id, completed!))
  return {
    plain: plain!,
    checkedIn: checkedIn!,
    linked: linked!,
    fixed: fixed!,
    completed: completed!,
    started: await addEvent(seriesId, inDays(-1)),
    oneOff: await addEvent(null, inDays(3)),
  }
}

async function writeByHand(eventId: string): Promise<void> {
  const saved = await saveSessionPlanFor(OWNER, {
    eventId,
    base: SERIES_PLAN,
    plan: plan(HAND_WRITTEN),
  })
  expect(saved).toEqual({ data: { success: true } })
}

/** Whether the session page's line shows, read as the page reads it. */
async function saysReplaced(eventId: string): Promise<boolean | undefined> {
  return (await getSessionForEvent(eventId))?.replacedBySeriesEdit
}

/** Whether the plan written by hand is gone, with its session or without. */
async function isLost(eventId: string): Promise<boolean> {
  const view = await getSessionForEvent(eventId)
  return view?.plan?.routes[0]!.items[0]!.name !== HAND_WRITTEN
}

const CHANGES = [
  ['time', { startMinutes: LATER_START_MINUTES }],
  ['days', { weekdays: [MONDAY] }],
  ['length', { durationMin: LONGER_MIN }],
  ['end date, past every session here', { until: inDays(30) }],
  ['end date, before every session here', { until: inDays(1) }],
] as const

describe('replacedBySeriesEdit agrees with what a series change does to a hand-written plan', () => {
  it.each(CHANGES)('a new %s', async (_name, change) => {
    const seriesId = await addSeries()
    const sessions = Object.entries(await oneOfEach(seriesId))
    for (const [, id] of sessions) await writeByHand(id)
    const says = await Promise.all(
      sessions.map(async ([kind, id]) => [kind, await saysReplaced(id)]),
    )

    const input = { id: seriesId, ...change } as Parameters<typeof updateSeriesFor>[1]
    expect(await updateSeriesFor(OWNER, input)).toHaveProperty('data')

    const lost = await Promise.all(sessions.map(async ([kind, id]) => [kind, await isLost(id)]))
    expect(Object.fromEntries(lost)).toEqual({
      plain: true,
      checkedIn: false,
      linked: false,
      fixed: false,
      completed: false,
      started: false,
      oneOff: false,
    })
    expect(says).toEqual(lost)
  })

  it('a fixed series, changed as it stops being fixed, replaces its fixed sessions', async () => {
    const seriesId = await addSeries(true)
    const [row] = await db
      .select({ id: events.id, fixed: events.fixed })
      .from(events)
      .where(and(eq(events.seriesId, seriesId), gt(events.startAt, inDays(2))))
      .limit(1)
    expect(row!.fixed).toBe(true)
    await writeByHand(row!.id)
    expect(await saysReplaced(row!.id)).toBe(true)

    const input = { id: seriesId, fixed: false, startMinutes: LATER_START_MINUTES }
    expect(await updateSeriesFor(OWNER, input)).toHaveProperty('data')

    expect(await isLost(row!.id)).toBe(true)
  })

  it('an event with no start time is replaced by nothing', async () => {
    const id = await addEvent(null, inDays(3))
    await db.update(events).set({ startAt: null, endAt: null }).where(eq(events.id, id))
    expect(await saysReplaced(id)).toBe(false)
  })
})

describe("a change made on the calendar, which is why the line says 'can'", () => {
  /** Four hand-written upcoming sessions: one, the next weekday's, and theirs a week on. */
  async function handWritten(): Promise<readonly { id: string; startAt: Date }[]> {
    const seriesId = await addSeries()
    const rows = await db
      .select({ id: events.id, startAt: events.startAt })
      .from(events)
      .where(and(eq(events.seriesId, seriesId), gt(events.startAt, inDays(2))))
      .orderBy(asc(events.startAt))
    const picked = [0, 1, 7, 8].map((i) => ({ id: rows[i]!.id, startAt: rows[i]!.startAt! }))
    for (const { id } of picked) {
      await writeByHand(id)
      expect(await saysReplaced(id)).toBe(true)
    }
    return picked
  }

  /** The first session an hour later, as a drag on the calendar sends it. */
  function hourLater(row: { id: string; startAt: Date }): object {
    const start = row.startAt.getTime() + MS_PER_HOUR
    return {
      eventId: row.id,
      startAt: new Date(start).toISOString(),
      endAt: new Date(start + MS_PER_HOUR).toISOString(),
    }
  }

  const lostOf = (rows: readonly { id: string }[]): Promise<boolean[]> =>
    Promise.all(rows.map(({ id }) => isLost(id)))

  it('"All in series" moves every session and keeps their plans', async () => {
    const rows = await handWritten()
    const moved = await updateSeriesOccurrencesFor(OWNER, hourLater(rows[0]!))
    expect(moved).toHaveProperty('data')
    const after = await db
      .select({ startAt: events.startAt })
      .from(events)
      .where(
        inArray(
          events.id,
          rows.map(({ id }) => id),
        ),
      )
      .orderBy(asc(events.startAt))
    expect(after.map(({ startAt }) => startAt!.getTime())).toEqual(
      rows.map(({ startAt }) => startAt.getTime() + MS_PER_HOUR),
    )
    expect(await lostOf(rows)).toEqual([false, false, false, false])
  })

  it('"Every <Weekday>" replaces the other sessions of that weekday alone', async () => {
    const rows = await handWritten()
    const moved = await updateSeriesDayFor(OWNER, hourLater(rows[0]!))
    expect(moved).toHaveProperty('data')
    expect(await lostOf(rows)).toEqual([false, false, true, false])
  })
})
