import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// What a change to a series' time, days, length or end date does to the session
// plans a person edited by hand, against a real Postgres: a session that stays
// on the schedule keeps its plan, and one that would go away is named first,
// with nothing written until the save names it back. Only `next/cache`,
// `server-only` and the session reads are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))

import { and, asc, eq, gt, ne } from 'drizzle-orm'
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
import { EDITED_PLANS_ERROR, editedPlansOf } from '@/lib/edited-plans'
import { findExerciseBlock, type DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'
import { OCCURRENCES_UPDATE_ERROR } from '@/lib/schemas/event-bulk'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
import { saveSessionPlanFor } from '@/server/core/session-plan'
import { createMcpServer } from '@/server/mcp/server'
import { connectTo, type ToolCallReply } from '../mocks/mcp-connection'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '64000000-0000-4000-8000-000000000064'
const CALENDAR = 'cal-replaced'
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
const START_MINUTES = 540
const MOVED_START_MINUTES = 600
const LATER_START_MINUTES = 660
const DURATION_MIN = 60
const LONGER_MIN = 90
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const ISO_DATE_LENGTH = 10
const HAND_WRITTEN = 'Written by hand'
const TITLE = 'Core session'
const SERIES_UPDATE = 'update "event_series"'

function item(id: string, name: string, holdSec = 30): SessionItem {
  return { id, name, dose: { kind: 'hold', holds: 3, holdSec }, cues: [] }
}

function planOf(...items: SessionItem[]): SessionPlan {
  return { routes: [{ id: 'main', name: 'Main', items }] } as SessionPlan
}

const PLANK = item('plank', 'Plank')
const BRIDGE = item('bridge', 'Bridge')
const SERIES_PLAN = planOf(PLANK, BRIDGE)
const HAND_PLAN = planOf({ ...PLANK, name: HAND_WRITTEN }, BRIDGE)

function exercise(plan: SessionPlan, shared = false): DetailBlock[] {
  return [{ id: 'ex', kind: 'exercise', plan, shared }]
}

const inDays = (days: number): Date => new Date(Date.now() + days * MS_PER_DAY)
const dateOf = (at: Date): string => at.toISOString().slice(0, ISO_DATE_LENGTH)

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

afterEach(() => {
  restoreFetch()
})

/** A series on every day of the week, with its upcoming sessions generated. */
async function addSeries(details: DetailBlock[] = exercise(SERIES_PLAN)): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: TITLE,
      freq: 'weekly',
      weekdays: EVERY_DAY,
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      details,
    })
    .returning({ id: eventSeries.id })
  const id = row!.id
  expect(await updateSeriesFor(OWNER, { id, startMinutes: MOVED_START_MINUTES })).toHaveProperty(
    'data',
  )
  return id
}

interface Session {
  readonly id: string
  readonly startAt: Date
}

/** The series' sessions from two days out, so none starts while the test runs. */
async function upcoming(seriesId: string): Promise<Session[]> {
  const rows = await db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, inDays(2))))
    .orderBy(asc(events.startAt), asc(events.id))
  return rows.map(({ id, startAt }) => ({ id, startAt: startAt! }))
}

/** The session of the series on that date. */
async function onDate(seriesId: string, date: string) {
  const rows = await db.select().from(events).where(eq(events.seriesId, seriesId))
  return rows.filter((row) => dateOf(row.startAt!) === date)
}

async function storedRows(seriesId: string) {
  return db.select().from(events).where(eq(events.seriesId, seriesId)).orderBy(asc(events.id))
}

async function seriesRow(id: string) {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row!
}

async function writeByHand(eventId: string, plan = HAND_PLAN): Promise<void> {
  const saved = await saveSessionPlanFor(OWNER, { eventId, base: SERIES_PLAN, plan })
  expect(saved).toEqual({ data: { success: true } })
}

function itemsOf(details: unknown): SessionItem[] {
  return [...findExerciseBlock(details as DetailBlock[])!.plan.routes[0]!.items]
}

/** The names on the one session of that date, and which of them are marked. */
async function namesOn(seriesId: string, date: string): Promise<string[]> {
  const rows = await onDate(seriesId, date)
  expect(rows).toHaveLength(1)
  return itemsOf(rows[0]!.details).map(({ name, edited }) => (edited ? `${name}*` : name))
}

const KEPT = [`${HAND_WRITTEN}*`, 'Bridge']
const PLAIN = ['Plank', 'Bridge']

const save = (id: string, change: object) => updateSeriesFor(OWNER, { id, ...change })

const STAYING = [
  ['time', { startMinutes: LATER_START_MINUTES }],
  ['length', { durationMin: LONGER_MIN }],
  ['end date, past every edited session', { until: inDays(20) }],
] as const

describe('a session that stays on the schedule keeps its edited plan', () => {
  it.each(STAYING)('through a new %s, and through a second change', async (_name, change) => {
    const seriesId = await addSeries()
    const [edited, other] = await upcoming(seriesId)
    await writeByHand(edited!.id)

    expect(await save(seriesId, change)).toHaveProperty('data')

    expect(await namesOn(seriesId, dateOf(edited!.startAt))).toEqual(KEPT)
    expect(await namesOn(seriesId, dateOf(other!.startAt))).toEqual(PLAIN)
    expect(await save(seriesId, { startMinutes: START_MINUTES })).toHaveProperty('data')
    expect(await namesOn(seriesId, dateOf(edited!.startAt))).toEqual(KEPT)
  })

  it('through a new set of days that still has its day', async () => {
    const seriesId = await addSeries()
    const [edited] = await upcoming(seriesId)
    await writeByHand(edited!.id)

    const weekdays = [edited!.startAt.getUTCDay()]
    expect(await save(seriesId, { weekdays })).toHaveProperty('data')

    expect(await namesOn(seriesId, dateOf(edited!.startAt))).toEqual(KEPT)
  })

  it.each([
    ['an exercise removed', planOf(PLANK), ['Plank']],
    ['the exercises reordered', planOf(BRIDGE, PLANK), ['Bridge', 'Plank']],
  ])('with %s, which leaves no mark', async (_name, plan, names) => {
    const seriesId = await addSeries()
    const [edited] = await upcoming(seriesId)
    await writeByHand(edited!.id, plan)

    for (const startMinutes of [LATER_START_MINUTES, START_MINUTES]) {
      expect(await save(seriesId, { startMinutes })).toHaveProperty('data')
      expect(await namesOn(seriesId, dateOf(edited!.startAt))).toEqual(names)
    }
  })

  it('as it stops being fixed with its series', async () => {
    const seriesId = await addSeries()
    expect(await save(seriesId, { fixed: true })).toHaveProperty('data')
    const [edited] = await upcoming(seriesId)
    await writeByHand(edited!.id)

    const change = { fixed: false, startMinutes: LATER_START_MINUTES }
    expect(await save(seriesId, change)).toHaveProperty('data')

    expect(await namesOn(seriesId, dateOf(edited!.startAt))).toEqual(KEPT)
  })

  it('never more shared than it was', async () => {
    const seriesId = await addSeries(exercise(SERIES_PLAN, true))
    const [edited] = await upcoming(seriesId)
    await writeByHand(edited!.id)
    const [row] = await db.select().from(events).where(eq(events.id, edited!.id))
    await db
      .update(events)
      .set({ details: row!.details.map((block) => ({ ...block, shared: false })) })
      .where(eq(events.id, edited!.id))

    expect(await save(seriesId, { startMinutes: LATER_START_MINUTES })).toHaveProperty('data')

    const [kept] = await onDate(seriesId, dateOf(edited!.startAt))
    expect(kept!.details.map((block) => block.shared)).toEqual([false])
    expect(await namesOn(seriesId, dateOf(edited!.startAt))).toEqual(KEPT)
  })
})

describe('what is not an edit by hand', () => {
  it('a session made from an older series plan takes the new one', async () => {
    const seriesId = await addSeries()
    const rows = await upcoming(seriesId)
    const grown = exercise(planOf(PLANK, BRIDGE, item('hang', 'Hang')))
    expect(await save(seriesId, { details: grown })).toHaveProperty('data')

    expect(await save(seriesId, { weekdays: [rows[0]!.startAt.getUTCDay()] })).toHaveProperty(
      'data',
    )

    expect(await namesOn(seriesId, dateOf(rows[0]!.startAt))).toEqual(['Plank', 'Bridge', 'Hang'])
  })

  it('a dose a check-in stepped is not one', async () => {
    const seriesId = await addSeries()
    const [stepped] = await upcoming(seriesId)
    await db
      .update(events)
      .set({ details: exercise(planOf(item('plank', 'Plank', 35), BRIDGE)) })
      .where(eq(events.id, stepped!.id))

    expect(await save(seriesId, { until: inDays(1) })).toHaveProperty('data')

    expect(await onDate(seriesId, dateOf(stepped!.startAt))).toEqual([])
  })
})

describe('a session that would go away is named first', () => {
  /** Two edited sessions on days a change to Mondays alone would drop, and one that stays. */
  async function threeEdited() {
    const seriesId = await addSeries()
    const [kept, first, second] = await upcoming(seriesId)
    for (const { id } of [kept!, first!, second!]) await writeByHand(id)
    const weekdays = [kept!.startAt.getUTCDay()]
    return { seriesId, kept: kept!, first: first!, second: second!, weekdays }
  }

  const named = (...sessions: Session[]) =>
    sessions.map(({ id, startAt }) => ({ id, title: TITLE, date: dateOf(startAt) }))

  it('by new days: nothing is written until the save names exactly them', async () => {
    const { seriesId, kept, first, second, weekdays } = await threeEdited()
    const before = [await seriesRow(seriesId), await storedRows(seriesId)]

    const refused = await save(seriesId, { weekdays })

    expect(refused).toEqual({ error: EDITED_PLANS_ERROR, editedPlans: named(first, second) })
    expect([await seriesRow(seriesId), await storedRows(seriesId)]).toEqual(before)

    const short = await save(seriesId, { weekdays, replaceEditedPlans: [first.id] })
    expect(editedPlansOf(short)).toEqual(named(first, second))
    expect([await seriesRow(seriesId), await storedRows(seriesId)]).toEqual(before)

    const agreed = await save(seriesId, { weekdays, replaceEditedPlans: [first.id, second.id] })
    expect(agreed).toHaveProperty('data')
    expect(await onDate(seriesId, dateOf(first.startAt))).toEqual([])
    expect(await namesOn(seriesId, dateOf(kept.startAt))).toEqual(KEPT)
  })

  it('by an end date before it, and never a kept session', async () => {
    const seriesId = await addSeries()
    const [plain, checkedIn, linked, fixed, completed] = await upcoming(seriesId)
    for (const { id } of [plain!, checkedIn!, linked!, fixed!, completed!]) await writeByHand(id)
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checkedIn!.id,
      seriesId,
      occurredAt: new Date(),
      results: [],
    })
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CALENDAR,
      googleEventId: linked!.id,
      kind: 'event',
      eventId: linked!.id,
      etag: 'etag',
    })
    await db.update(events).set({ fixed: true }).where(eq(events.id, fixed!.id))
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, completed!.id))

    const refused = await save(seriesId, { until: inDays(1) })

    expect(editedPlansOf(refused)).toEqual(named(plain!))
    const change = { until: inDays(1), replaceEditedPlans: [plain!.id] }
    expect(await save(seriesId, change)).toHaveProperty('data')
    const left = await db.select({ id: events.id }).from(events).where(ne(events.id, plain!.id))
    expect(left.map(({ id }) => id)).toEqual(
      expect.arrayContaining([checkedIn!.id, linked!.id, fixed!.id, completed!.id]),
    )
  })

  /** A session dragged onto the next one's day: that day holds one planned row for two plans. */
  async function twoOnOneDay() {
    const seriesId = await addSeries()
    const [first, second] = await upcoming(seriesId)
    await writeByHand(first!.id)
    await writeByHand(second!.id)
    const startAt = new Date(first!.startAt.getTime() + MS_PER_HOUR)
    const endAt = new Date(startAt.getTime() + MS_PER_HOUR)
    await db.update(events).set({ startAt, endAt }).where(eq(events.id, second!.id))
    return { seriesId, first: first!, second: { id: second!.id, startAt } }
  }

  it('by "Every <Weekday>", which takes the same agreed ids', async () => {
    const { seriesId, first, second } = await twoOnOneDay()
    const start = first.startAt.getTime() + 7 * MS_PER_DAY
    const [edited] = await onDate(seriesId, dateOf(new Date(start)))
    const input = {
      eventId: edited!.id,
      startAt: new Date(start + 30 * MS_PER_MINUTE).toISOString(),
      endAt: new Date(start + MS_PER_HOUR + 30 * MS_PER_MINUTE).toISOString(),
    }
    const before = await storedRows(seriesId)

    const refused = await updateSeriesDayFor(OWNER, input)

    expect(editedPlansOf(refused)).toEqual(named(second))
    expect(await storedRows(seriesId)).toEqual(before)
    const agreed = await updateSeriesDayFor(OWNER, { ...input, replaceEditedPlans: [second.id] })
    expect(agreed).toHaveProperty('data')
    expect(await namesOn(seriesId, dateOf(first.startAt))).toEqual(KEPT)
  })

  it('refuses ids that are not ids', async () => {
    const seriesId = await addSeries()
    const change = { startMinutes: LATER_START_MINUTES, replaceEditedPlans: ['all'] }
    expect(await save(seriesId, change)).toHaveProperty('error')
    expect((await seriesRow(seriesId)).startMinutes).toBe(MOVED_START_MINUTES)
  })
})

describe('a session changed between the read and the write fails the save', () => {
  it.each([
    ['its plan edited', 0],
    ['another session edited, which held no plan of its own', 1],
  ])('%s', async (_name, raced) => {
    const seriesId = await addSeries()
    const rows = await upcoming(seriesId)
    await writeByHand(rows[0]!.id)
    const later = planOf({ ...PLANK, name: 'Later' }, BRIDGE)
    const ran = justBefore(SERIES_UPDATE, () =>
      db
        .update(events)
        .set({ details: exercise(later) })
        .where(eq(events.id, rows[raced]!.id)),
    )

    const answer = await save(seriesId, { startMinutes: LATER_START_MINUTES })

    expect(ran()).toBe(true)
    expect(answer).toEqual({ error: OCCURRENCES_UPDATE_ERROR })
    expect((await seriesRow(seriesId)).startMinutes).toBe(MOVED_START_MINUTES)
    const [row] = await db.select().from(events).where(eq(events.id, rows[raced]!.id))
    expect(itemsOf(row!.details)[0]!.name).toBe('Later')
  })

  it('its time moved', async () => {
    const seriesId = await addSeries()
    const [first] = await upcoming(seriesId)
    await writeByHand(first!.id)
    const moved = new Date(first!.startAt.getTime() + MS_PER_DAY)
    const ran = justBefore(SERIES_UPDATE, () =>
      db.update(events).set({ startAt: moved }).where(eq(events.id, first!.id)),
    )

    const answer = await save(seriesId, { startMinutes: LATER_START_MINUTES })

    expect(ran()).toBe(true)
    expect(answer).toEqual({ error: OCCURRENCES_UPDATE_ERROR })
    const [row] = await db.select().from(events).where(eq(events.id, first!.id))
    expect(row!.startAt).toEqual(moved)
  })
})

describe('a change made by a connected app', () => {
  it('moves the sessions where they are, edited plans with them', async () => {
    const seriesId = await addSeries()
    const [first, edited] = await upcoming(seriesId)
    await writeByHand(edited!.id)
    const server = createMcpServer(
      {
        userId: OWNER,
        grantId: 'pg-grant',
        clientName: 'pg-client',
        scopes: ['cybond.read', 'cybond.write'],
        timeZone: 'UTC',
        planActive: true,
      },
      { writeHooks: { beforeWrite: async () => 'allow', afterWrite: async () => undefined } },
    )
    const connection = await connectTo(server)
    const start = first!.startAt.getTime() + MS_PER_HOUR

    const reply = await connection.request('tools/call', {
      name: 'update_event',
      arguments: {
        id: first!.id,
        scope: 'series',
        startAt: new Date(start).toISOString(),
        endAt: new Date(start + 2 * MS_PER_HOUR).toISOString(),
      },
    })

    expect((reply.result as ToolCallReply).isError).not.toBe(true)
    const [row] = await db.select().from(events).where(eq(events.id, edited!.id))
    expect(row!.startAt!.getTime()).toBe(edited!.startAt.getTime() + MS_PER_HOUR)
    expect(itemsOf(row!.details)[0]!.name).toBe(HAND_WRITTEN)
  })
})
