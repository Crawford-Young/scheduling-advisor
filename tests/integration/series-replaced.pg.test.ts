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
import { SERIES_CHANGED } from '@/lib/refusals'
import { findExerciseBlock, type DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { saveSessionPlanFor } from '@/server/core/session-plan'
import { generateEvents } from '@/server/generation'
import { createMcpServer } from '@/server/mcp/server'
import { connectTo, type ToolCallReply } from '../mocks/mcp-connection'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch, statementsOf } from './support/race'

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
  vi.useRealTimers()
})

/** A series on every day of the week, with its upcoming sessions generated. */
async function addSeries(
  details: DetailBlock[] = exercise(SERIES_PLAN),
  dayVariants: DayVariant[] = [],
  timeZone = 'UTC',
): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: TITLE,
      freq: 'weekly',
      weekdays: EVERY_DAY,
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone,
      details,
      dayVariants,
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
    sessions.map(({ id, startAt }) => ({
      id,
      title: TITLE,
      date: dateOf(startAt),
      startAt: startAt.toISOString(),
    }))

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

  it('by "Every <Weekday>", which takes the same agreed ids', async () => {
    const seriesId = await addSeries()
    const [first] = await upcoming(seriesId)
    // The next week's session dragged onto this one's day: one planned row for two plans.
    const from = new Date(first!.startAt.getTime() + 7 * MS_PER_DAY)
    const [dragged] = await onDate(seriesId, dateOf(from))
    await writeByHand(first!.id)
    await writeByHand(dragged!.id)
    const startAt = new Date(first!.startAt.getTime() + MS_PER_HOUR)
    const endAt = new Date(startAt.getTime() + MS_PER_HOUR)
    const move = { startAt, endAt, movedFromAt: from }
    await db.update(events).set(move).where(eq(events.id, dragged!.id))
    const second = { id: dragged!.id, startAt }
    const start = from.getTime() + 7 * MS_PER_DAY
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
    expect(await namesOn(seriesId, dateOf(first!.startAt))).toEqual(KEPT)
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
    expect(answer).toEqual({ error: SERIES_CHANGED })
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
    expect(answer).toEqual({ error: SERIES_CHANGED })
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

const DEADBUG = item('deadbug', 'Deadbug')
const THREE = planOf(PLANK, BRIDGE, DEADBUG)
const SIXTY = item('plank', 'Plank', 60)

async function detailsOf(eventId: string): Promise<readonly DetailBlock[]> {
  const [row] = await db.select().from(events).where(eq(events.id, eventId))
  return row!.details
}

const flagOf = async (eventId: string) => findExerciseBlock(await detailsOf(eventId))?.ownPlan

/** The exercises on the one session of that date, as `id:hold seconds`. */
async function holdsOn(seriesId: string, date: string): Promise<string[]> {
  const rows = await onDate(seriesId, date)
  expect(rows).toHaveLength(1)
  return itemsOf(rows[0]!.details).map(
    ({ id, dose }) => `${id}:${dose.kind === 'hold' ? dose.holdSec : ''}`,
  )
}

async function editPlan(eventId: string, base: SessionPlan, plan: SessionPlan): Promise<void> {
  const saved = await saveSessionPlanFor(OWNER, { eventId, base, plan })
  expect(saved).toEqual({ data: { success: true } })
}

/** A second weekday for the series, `plan` being its own. */
const variantOn = (weekday: number, plan: SessionPlan): DayVariant => ({
  weekday,
  details: exercise(plan),
})

/** A session two or more days out on a weekday other than `weekday`. */
async function sessionOff(seriesId: string, weekday: number): Promise<Session> {
  const rows = await upcoming(seriesId)
  return rows.find(({ startAt }) => startAt.getUTCDay() !== weekday)!
}

const VARIANT_DAY = inDays(1).getUTCDay()

describe('a plan saved on one session is recorded as its own', () => {
  it('keeps the same exercise removed on two sessions', async () => {
    const seriesId = await addSeries(exercise(THREE))
    const [first, second] = await upcoming(seriesId)
    for (const { id } of [first!, second!]) await editPlan(id, THREE, SERIES_PLAN)

    expect(await save(seriesId, { startMinutes: LATER_START_MINUTES })).toHaveProperty('data')

    for (const { startAt } of [first!, second!]) {
      expect(await holdsOn(seriesId, dateOf(startAt))).toEqual(['plank:30', 'bridge:30'])
    }
  })

  it("keeps a removal that leaves another weekday's plan", async () => {
    const seriesId = await addSeries(exercise(THREE), [variantOn(VARIANT_DAY, SERIES_PLAN)])
    const edited = await sessionOff(seriesId, VARIANT_DAY)
    await editPlan(edited.id, THREE, SERIES_PLAN)

    expect(await save(seriesId, { startMinutes: LATER_START_MINUTES })).toHaveProperty('data')

    expect(await holdsOn(seriesId, dateOf(edited.startAt))).toEqual(['plank:30', 'bridge:30'])
  })

  it("keeps a changed dose that matches another weekday's", async () => {
    const theirs = planOf(SIXTY, BRIDGE)
    const seriesId = await addSeries(exercise(SERIES_PLAN), [variantOn(VARIANT_DAY, theirs)])
    const edited = await sessionOff(seriesId, VARIANT_DAY)
    await editPlan(edited.id, SERIES_PLAN, theirs)

    expect(await save(seriesId, { startMinutes: LATER_START_MINUTES })).toHaveProperty('data')

    expect(await holdsOn(seriesId, dateOf(edited.startAt))).toEqual(['plank:60', 'bridge:30'])
  })

  it('reads a mark with no record against its own weekday alone', async () => {
    const theirs = planOf(SIXTY, BRIDGE)
    const seriesId = await addSeries(exercise(SERIES_PLAN), [variantOn(VARIANT_DAY, theirs)])
    const edited = await sessionOff(seriesId, VARIANT_DAY)
    const marked = planOf({ ...SIXTY, edited: true }, BRIDGE)
    await db
      .update(events)
      .set({ details: exercise(marked) })
      .where(eq(events.id, edited.id))

    expect(await save(seriesId, { startMinutes: LATER_START_MINUTES })).toHaveProperty('data')

    expect(await holdsOn(seriesId, dateOf(edited.startAt))).toEqual(['plank:60', 'bridge:30'])
  })

  it('takes no row on an older series layout for an edit', async () => {
    const seriesId = await addSeries(exercise(THREE))
    const [left] = await upcoming(seriesId)
    expect(await save(seriesId, { details: exercise(SERIES_PLAN) })).toHaveProperty('data')
    await db
      .update(events)
      .set({ details: exercise(SERIES_PLAN) })
      .where(and(eq(events.seriesId, seriesId), ne(events.id, left!.id)))

    expect(await save(seriesId, { startMinutes: LATER_START_MINUTES })).toHaveProperty('data')

    expect(await holdsOn(seriesId, dateOf(left!.startAt))).toEqual(['plank:30', 'bridge:30'])
  })

  it('records a single-event dialog save, not a title alone or a sent record', async () => {
    const seriesId = await addSeries()
    const [edited, renamed] = await upcoming(seriesId)
    const sent = exercise(SERIES_PLAN).map((block) => ({ ...block, ownPlan: true }))

    await updateEventFor(OWNER, { id: renamed!.id, title: 'Renamed', details: sent })
    await updateEventFor(OWNER, { id: edited!.id, details: exercise(planOf(PLANK)) })

    expect(await flagOf(renamed!.id)).toBeUndefined()
    expect(await flagOf(edited!.id)).toBe(true)
    await updateEventFor(OWNER, { id: edited!.id, title: 'Renamed too', details: sent })
    expect(await flagOf(edited!.id)).toBe(true)
  })

  it('records a change that another write had already stored', async () => {
    const seriesId = await addSeries()
    const [edited] = await upcoming(seriesId)
    const gone = planOf(BRIDGE)
    await db
      .update(events)
      .set({ details: exercise(gone) })
      .where(eq(events.id, edited!.id))

    await editPlan(edited!.id, SERIES_PLAN, gone)

    expect(await flagOf(edited!.id)).toBe(true)
  })

  it('is never held by the series, and clears as "All in series" writes the plan', async () => {
    const seriesId = await addSeries()
    const [edited, from] = await upcoming(seriesId)
    await writeByHand(edited!.id)
    const newer = planOf(PLANK, BRIDGE, item('hang', 'Hang'))
    const sent = exercise(newer).map((block) => ({ ...block, ownPlan: true }))

    expect(
      await updateSeriesOccurrencesFor(OWNER, { eventId: from!.id, fields: { details: sent } }),
    ).toHaveProperty('data')

    expect(await flagOf(edited!.id)).toBeUndefined()
    expect(await flagOf(from!.id)).toBeUndefined()
    expect(findExerciseBlock((await seriesRow(seriesId)).details)?.ownPlan).toBeUndefined()

    const newest = planOf(PLANK, item('hang', 'Hang'))
    expect(await save(seriesId, { details: exercise(newest) })).toHaveProperty('data')
    expect(await save(seriesId, { startMinutes: LATER_START_MINUTES })).toHaveProperty('data')
    expect(await holdsOn(seriesId, dateOf(edited!.startAt))).toEqual(['plank:30', 'hang:30'])
  })

  it('stays on a session whose plan "All in series" leaves as it is', async () => {
    const seriesId = await addSeries()
    const [edited, from] = await upcoming(seriesId)
    await writeByHand(edited!.id, planOf(PLANK))
    const note = { id: 'note', kind: 'note', text: 'Bring a mat', shared: false } as const

    const fields = { details: [...exercise(SERIES_PLAN), note] }
    await updateSeriesOccurrencesFor(OWNER, { eventId: from!.id, fields })

    expect(await flagOf(edited!.id)).toBe(true)
  })

  it('never reaches a connected app', async () => {
    const seriesId = await addSeries()
    const [edited] = await upcoming(seriesId)
    await writeByHand(edited!.id)
    const server = createMcpServer(
      {
        userId: OWNER,
        grantId: 'pg-grant',
        clientName: 'pg-client',
        scopes: ['cybond.read'],
        timeZone: 'UTC',
        planActive: true,
      },
      { writeHooks: { beforeWrite: async () => 'allow', afterWrite: async () => undefined } },
    )
    const connection = await connectTo(server)

    const reply = await connection.request('tools/call', {
      name: 'get_event',
      arguments: { id: edited!.id },
    })

    expect(JSON.stringify(reply.result)).toContain(HAND_WRITTEN)
    expect(JSON.stringify(reply.result)).not.toContain('ownPlan')
  })
})

describe('a plan first written while the series is being changed', () => {
  it.each([
    ['on a session of a series with no plan', [], SERIES_PLAN],
    ['as a route rename, which marks no exercise', exercise(SERIES_PLAN), RENAMED_ROUTE()],
  ])('%s fails the save', async (_name, details, plan) => {
    const seriesId = await addSeries(details)
    const [first] = await upcoming(seriesId)
    const base = findExerciseBlock(details)?.plan ?? null
    const ran = justBefore(SERIES_UPDATE, () =>
      saveSessionPlanFor(OWNER, { eventId: first!.id, base, plan }),
    )

    // An end date: nothing is planned, so the plan guard is the only one.
    const answer = await save(seriesId, { until: inDays(1) })

    expect(ran()).toBe(true)
    expect(answer).toEqual({ error: SERIES_CHANGED })
    expect(await flagOf(first!.id)).toBe(true)
  })
})

function RENAMED_ROUTE(): SessionPlan {
  return { routes: [{ ...SERIES_PLAN.routes[0]!, name: 'Renamed' }] }
}

describe('the last session, moved past the generation window the same day', () => {
  const HORIZON_DAYS = 56
  const AFTERNOON = 13 * 60

  async function lastSession() {
    const today = new Date().toISOString().slice(0, ISO_DATE_LENGTH)
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T12:00:00.000Z`) })
    const seriesId = await addSeries()
    const last = (await upcoming(seriesId)).at(-1)!
    expect(last.startAt.getTime()).toBeGreaterThan(Date.now() + (HORIZON_DAYS - 1) * MS_PER_DAY)
    await writeByHand(last.id)
    return { seriesId, date: dateOf(last.startAt) }
  }

  it('keeps its edited plan, and the sweep makes no second one', async () => {
    const { seriesId, date } = await lastSession()

    expect(await save(seriesId, { startMinutes: AFTERNOON })).toHaveProperty('data')

    expect(await namesOn(seriesId, date)).toEqual(KEPT)
    vi.setSystemTime(inDays(7))
    await generateEvents(OWNER)
    expect(await namesOn(seriesId, date)).toEqual(KEPT)
  })

  it('is still named when an end date falls before it', async () => {
    const { seriesId } = await lastSession()

    const refused = await save(seriesId, { startMinutes: AFTERNOON, until: inDays(20) })

    expect(editedPlansOf(refused)).toHaveLength(1)
  })
})

const HORIZON_WEEKS_AHEAD = 8

/** The first instant past the local day the 8-week horizon ends on. */
function pastHorizonDay(): Date {
  const end = inDays(HORIZON_WEEKS_AHEAD * 7 + 1)
  return new Date(`${dateOf(end)}T00:00:00.000Z`)
}

/** Saves `plan` on a session, moving it to `startAt`, as the event dialog does. */
async function moveWithPlan(eventId: string, startAt: Date, plan = HAND_PLAN): Promise<void> {
  const saved = await updateEventFor(OWNER, {
    id: eventId,
    startAt: startAt.toISOString(),
    endAt: new Date(startAt.getTime() + MS_PER_HOUR).toISOString(),
    details: exercise(plan),
  })
  expect(saved).toHaveProperty('data')
}

const pastTheHorizon = async (seriesId: string) =>
  (await storedRows(seriesId)).filter((row) => row.startAt! >= pastHorizonDay())

describe('a session with its own plan, moved past the 8-week horizon', () => {
  it.each([140, 701, 4000])('%i days ahead is asked about, and adds no row', async (days) => {
    const seriesId = await addSeries()
    const [far] = await upcoming(seriesId)
    const startAt = new Date(far!.startAt.getTime() + days * MS_PER_DAY)
    await moveWithPlan(far!.id, startAt)

    const change = { startMinutes: LATER_START_MINUTES }
    const refused = await save(seriesId, change)

    expect(editedPlansOf(refused)).toEqual([
      { id: far!.id, title: TITLE, date: dateOf(startAt), startAt: startAt.toISOString() },
    ])
    const agreed = await save(seriesId, { ...change, replaceEditedPlans: [far!.id] })
    expect(agreed).toHaveProperty('data')
    expect(await pastTheHorizon(seriesId)).toEqual([])
    expect((await seriesRow(seriesId)).generatedThrough!.getTime()).toBeLessThan(
      pastHorizonDay().getTime(),
    )
  })

  it('leaves a session deleted afterwards deleted', async () => {
    const seriesId = await addSeries()
    const [far] = await upcoming(seriesId)
    await moveWithPlan(far!.id, new Date(far!.startAt.getTime() + 140 * MS_PER_DAY))
    const change = { startMinutes: LATER_START_MINUTES, replaceEditedPlans: [far!.id] }
    expect(await save(seriesId, change)).toHaveProperty('data')
    const last = (await upcoming(seriesId)).at(-1)!

    await db.delete(events).where(eq(events.id, last.id))
    vi.useFakeTimers({ toFake: ['Date'], now: inDays(7) })
    await generateEvents(OWNER)

    expect(await onDate(seriesId, dateOf(last.startAt))).toEqual([])
  })

  it('is asked about by "Every <Weekday>" too', async () => {
    const seriesId = await addSeries()
    const rows = await upcoming(seriesId)
    const far = rows[0]!
    await moveWithPlan(far.id, new Date(far.startAt.getTime() + 140 * MS_PER_DAY))
    const { generatedThrough } = await seriesRow(seriesId)
    const start = rows[7]!.startAt.getTime() + MS_PER_HOUR
    const input = {
      eventId: rows[7]!.id,
      startAt: new Date(start).toISOString(),
      endAt: new Date(start + MS_PER_HOUR).toISOString(),
    }

    const refused = await updateSeriesDayFor(OWNER, input)

    expect(editedPlansOf(refused)?.map(({ id }) => id)).toEqual([far.id])
    const agreed = await updateSeriesDayFor(OWNER, { ...input, replaceEditedPlans: [far.id] })
    expect(agreed).toHaveProperty('data')
    expect(await pastTheHorizon(seriesId)).toEqual([])
    expect((await seriesRow(seriesId)).generatedThrough).toEqual(generatedThrough)
  })
})

describe('"Every <Weekday>" reaching past the stored mark for a session with its own plan', () => {
  const HORIZON_WEEKS_LATER = 7
  const MOVED_FAR_DAYS = 49
  const AFTERNOON_HOUR = 13

  /** Sets the clock to `hour` today, UTC. */
  function atHourToday(hour: number): void {
    vi.useRealTimers()
    const today = new Date().toISOString().slice(0, ISO_DATE_LENGTH)
    const now = new Date(`${today}T${hour}:00:00.000Z`)
    vi.useFakeTimers({ toFake: ['Date'], now })
  }

  const daysFrom = (at: Date, days: number): string =>
    dateOf(new Date(at.getTime() + days * MS_PER_DAY))

  /** "Every <Weekday>" from the series' session on `date`, to `hour` UTC on its day. */
  async function moveWeekdayOf(seriesId: string, date: string, hour: number) {
    const [earlier] = await onDate(seriesId, date)
    const start = new Date(`${date}T${hour}:00:00.000Z`)
    const saved = await updateSeriesDayFor(OWNER, {
      eventId: earlier!.id,
      startAt: start.toISOString(),
      endAt: new Date(start.getTime() + MS_PER_HOUR).toISOString(),
    })
    expect(saved).toHaveProperty('data')
  }

  /** "Every <Weekday>" from the session a week before `last`, to 13:00 on its day. */
  const moveWeekdayToAfternoon = (seriesId: string, last: Session) =>
    moveWeekdayOf(seriesId, daysFrom(last.startAt, -7), AFTERNOON_HOUR)

  /**
   * The session on the horizon day is at 10:00 and the mark at 12:00; the save
   * moves its weekday to 13:00.
   */
  async function savedOnTheHorizonDay({ own }: { own: boolean }) {
    atHourToday(12)
    const seriesId = await addSeries()
    const last = (await upcoming(seriesId)).at(-1)!
    if (own) await writeByHand(last.id)
    const { generatedThrough } = await seriesRow(seriesId)
    await moveWeekdayToAfternoon(seriesId, last)
    return { seriesId, date: dateOf(last.startAt), mark: generatedThrough! }
  }

  async function sweepAt(now: Date): Promise<void> {
    vi.setSystemTime(now)
    await generateEvents(OWNER)
  }

  const twoHoursOn = (): Date => new Date(Date.now() + 2 * MS_PER_HOUR)

  it('leaves the session it made deleted once deleted', async () => {
    const { seriesId, date } = await savedOnTheHorizonDay({ own: true })
    expect(await namesOn(seriesId, date)).toEqual(KEPT)
    const [made] = await onDate(seriesId, date)

    await db.delete(events).where(eq(events.id, made!.id))
    await sweepAt(twoHoursOn())

    expect(await onDate(seriesId, date)).toEqual([])
  })

  it('makes no second one of a session moved afterwards', async () => {
    const { seriesId, date } = await savedOnTheHorizonDay({ own: true })
    const [made] = await onDate(seriesId, date)
    const start = made!.startAt!.getTime() + 3 * MS_PER_HOUR
    await moveWithPlan(made!.id, new Date(start))

    await sweepAt(twoHoursOn())

    expect(await onDate(seriesId, date)).toHaveLength(1)
  })

  it('leaves the next sweep making every other session exactly once', async () => {
    const startsAfterSweep = async (own: boolean): Promise<string[]> => {
      await db.delete(events).where(eq(events.userId, OWNER))
      await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
      const { seriesId } = await savedOnTheHorizonDay({ own })
      await sweepAt(inDays(HORIZON_WEEKS_LATER))
      return (await storedRows(seriesId)).map((row) => row.startAt!.toISOString()).sort()
    }

    const plain = await startsAfterSweep(false)
    const withOwn = await startsAfterSweep(true)

    expect(withOwn).toEqual(plain)
    expect(new Set(withOwn.map((start) => start.slice(0, ISO_DATE_LENGTH))).size).toBe(
      withOwn.length,
    )
  })

  it('writes nothing past a stale mark, and asks about a session moved further out', async () => {
    const seriesId = await addSeries()
    const stale = inDays(14)
    await db.delete(events).where(and(eq(events.seriesId, seriesId), gt(events.startAt, stale)))
    await db
      .update(eventSeries)
      .set({ generatedThrough: stale })
      .where(eq(eventSeries.id, seriesId))
    const [far, , , , , , , sameWeekday] = await upcoming(seriesId)
    await moveWithPlan(far!.id, new Date(far!.startAt.getTime() + MOVED_FAR_DAYS * MS_PER_DAY))
    const start = sameWeekday!.startAt.getTime() + MS_PER_HOUR
    const input = {
      eventId: sameWeekday!.id,
      startAt: new Date(start).toISOString(),
      endAt: new Date(start + MS_PER_HOUR).toISOString(),
    }

    const refused = await updateSeriesDayFor(OWNER, input)

    expect(editedPlansOf(refused)?.map(({ id }) => id)).toEqual([far!.id])
    const agreed = await updateSeriesDayFor(OWNER, { ...input, replaceEditedPlans: [far!.id] })
    expect(agreed).toHaveProperty('data')
    expect((await storedRows(seriesId)).filter((row) => row.startAt! > stale)).toEqual([])
    expect((await seriesRow(seriesId)).generatedThrough).toEqual(stale)
  })

  it('leaves the mark where it was when no session has its own plan', async () => {
    const { seriesId, date, mark } = await savedOnTheHorizonDay({ own: false })

    expect((await seriesRow(seriesId)).generatedThrough).toEqual(mark)
    expect(await onDate(seriesId, date)).toEqual([])
  })

  describe('and a second save after it', () => {
    const TWO_MINUTES = 2 * MS_PER_MINUTE
    const ANOTHER_WEEKDAY = -17
    const SAME_WEEKDAY = -14

    type Undo = 'deleted' | 'moved a week earlier'
    const UNDONE: readonly Undo[] = ['deleted', 'moved a week earlier']

    /** Takes the session the first save made off its day. */
    async function undo(seriesId: string, date: string, how: Undo): Promise<void> {
      const [made] = await onDate(seriesId, date)
      if (how === 'deleted') {
        await db.delete(events).where(eq(events.id, made!.id))
        return
      }
      const earlier = daysFrom(made!.startAt!, -7)
      const [there] = await onDate(seriesId, earlier)
      await db.delete(events).where(eq(events.id, there!.id))
      const start = new Date(`${earlier}T${AFTERNOON_HOUR}:00:00.000Z`)
      const moved = await updateEventFor(OWNER, {
        id: made!.id,
        startAt: start.toISOString(),
        endAt: new Date(start.getTime() + MS_PER_HOUR).toISOString(),
      })
      expect(moved).toHaveProperty('data')
    }

    async function startsOn(seriesId: string, date: string): Promise<string[]> {
      return (await onDate(seriesId, date)).map((row) => row.startAt!.toISOString()).sort()
    }

    const markOf = async (seriesId: string): Promise<Date> =>
      (await seriesRow(seriesId)).generatedThrough!

    async function savedThenUndone(how: Undo) {
      const { seriesId, date } = await savedOnTheHorizonDay({ own: true })
      const mark = await markOf(seriesId)
      await undo(seriesId, date, how)
      vi.setSystemTime(new Date(Date.now() + TWO_MINUTES))
      const at = new Date(`${date}T12:00:00.000Z`)
      return { seriesId, date, mark, at }
    }

    const SWEEP_AFTER_MS = 8 * MS_PER_HOUR
    const eveningSweep = () => sweepAt(new Date(Date.now() + SWEEP_AFTER_MS))

    it.each(UNDONE)('on another weekday, the session stays %s', async (how) => {
      const { seriesId, date, mark, at } = await savedThenUndone(how)

      await moveWeekdayOf(seriesId, daysFrom(at, ANOTHER_WEEKDAY), AFTERNOON_HOUR + 1)
      await eveningSweep()

      expect(await startsOn(seriesId, date)).toEqual([])
      expect(await startsOn(seriesId, daysFrom(at, -7))).toHaveLength(1)
      expect(await markOf(seriesId)).toEqual(mark)
    })

    it.each(UNDONE.flatMap((how) => [[how, 'later', 15] as const, [how, 'earlier', 11] as const]))(
      'on the same weekday, %s and %s, the sweep adds nothing',
      async (how, _when, hour) => {
        const { seriesId, date, mark, at } = await savedThenUndone(how)

        await moveWeekdayOf(seriesId, daysFrom(at, SAME_WEEKDAY), hour)
        const saved = await startsOn(seriesId, date)
        await eveningSweep()

        expect(saved).toEqual([`${date}T${hour}:00:00.000Z`])
        expect(await startsOn(seriesId, date)).toEqual(saved)
        expect(await markOf(seriesId)).toEqual(mark)
      },
    )

    it('in a series that ends on that day, the session stays deleted', async () => {
      atHourToday(12)
      const seriesId = await addSeries()
      const last = (await upcoming(seriesId)).at(-1)!
      const date = dateOf(last.startAt)
      const until = new Date(`${date}T23:00:00.000Z`)
      expect(await save(seriesId, { until })).toHaveProperty('data')
      const [kept] = await onDate(seriesId, date)
      await writeByHand(kept!.id)
      await moveWeekdayToAfternoon(seriesId, last)
      expect(await markOf(seriesId)).toEqual(until)
      await undo(seriesId, date, 'deleted')
      vi.setSystemTime(new Date(Date.now() + TWO_MINUTES))

      const earlier = daysFrom(last.startAt, ANOTHER_WEEKDAY)
      await moveWeekdayOf(seriesId, earlier, AFTERNOON_HOUR + 1)
      await eveningSweep()

      expect(await startsOn(seriesId, date)).toEqual([])
      expect(await markOf(seriesId)).toEqual(until)
    })

    it('where the clocks changed in between, the session stays deleted', async () => {
      const zone = 'America/New_York'
      // Noon in New York, eight weeks before 14 March 2027, the day clocks go forward.
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-17T17:00:00.000Z') })
      const date = '2027-03-14'
      const seriesId = await addSeries(exercise(SERIES_PLAN), [], zone)
      const [last] = await onDate(seriesId, date)
      await writeByHand(last!.id)
      // 14:00 in New York: past the horizon, which is at 13:00 on that day.
      await moveWeekdayOf(seriesId, '2027-03-07', 19)
      expect(await startsOn(seriesId, date)).toEqual([`${date}T18:00:00.000Z`])
      const endOfDay = new Date('2027-03-15T03:59:59.999Z')
      expect(await markOf(seriesId)).toEqual(endOfDay)
      await undo(seriesId, date, 'deleted')
      vi.setSystemTime(new Date(Date.now() + TWO_MINUTES))

      await moveWeekdayOf(seriesId, '2027-02-25', 20)
      await sweepAt(new Date('2027-01-18T03:00:00.000Z'))

      expect(await startsOn(seriesId, date)).toEqual([])
      expect(await markOf(seriesId)).toEqual(endOfDay)
    })
  })

  it('rebuilds the weekday at once through a mark well past the horizon', async () => {
    atHourToday(12)
    const seriesId = await addSeries()
    const now = new Date()
    await sweepAt(inDays(21))
    vi.setSystemTime(now)
    const mark = (await seriesRow(seriesId)).generatedThrough!
    const before = await storedRows(seriesId)
    const [source] = await upcoming(seriesId)
    const weekday = source!.startAt.getUTCDay()

    await moveWeekdayOf(seriesId, dateOf(source!.startAt), AFTERNOON_HOUR)

    const after = await storedRows(seriesId)
    expect(after).toHaveLength(before.length)
    const moved = after.filter(
      (row) => row.startAt! >= source!.startAt && row.startAt!.getUTCDay() === weekday,
    )
    const furthest = Math.max(...moved.map((row) => row.startAt!.getTime()))
    expect(furthest).toBeGreaterThan(inDays(70).getTime())
    expect(new Set(moved.map((row) => row.startAt!.getUTCHours()))).toEqual(
      new Set([AFTERNOON_HOUR]),
    )
    expect((await seriesRow(seriesId)).generatedThrough).toEqual(mark)
  })

  describe('through a mark years out', () => {
    const FAR_WEEKS = 4000
    const FAR_TIMEOUT_MS = 90_000
    const EVENTS_INSERT = 'insert into "events"'

    /** How many `events` inserts each request that has one carries. */
    function countInsertStatements(): number[] {
      const counts: number[] = []
      const send = globalThis.fetch
      globalThis.fetch = (input, init) => {
        const inserts = statementsOf(init).filter((text) => text.startsWith(EVENTS_INSERT))
        if (inserts.length > 0) counts.push(inserts.length)
        return send(input, init)
      }
      return counts
    }

    it(
      'writes every week in one batch, keeps the edited plan, and saves again',
      async () => {
        atHourToday(12)
        const seriesId = await addSeries()
        const sessions = await upcoming(seriesId)
        const source = sessions[0]!
        const edited = sessions[7]!
        await writeByHand(edited.id)
        const mark = inDays(FAR_WEEKS * 7)
        await db
          .update(eventSeries)
          .set({ generatedThrough: mark })
          .where(eq(eventSeries.id, seriesId))
        const counts = countInsertStatements()
        /** The hour of each session of the saved weekday, one per date. */
        const hoursOfTheWeekday = async (): Promise<number[]> => {
          const starts = (await storedRows(seriesId))
            .map((row) => row.startAt!)
            .filter((at) => at >= source.startAt && at.getUTCDay() === source.startAt.getUTCDay())
          expect(new Set(starts.map(dateOf)).size).toBe(starts.length)
          return starts.map((at) => at.getUTCHours())
        }

        for (const hour of [AFTERNOON_HOUR, AFTERNOON_HOUR + 1]) {
          await moveWeekdayOf(seriesId, dateOf(source.startAt), hour)

          const hours = await hoursOfTheWeekday()
          expect(hours.length).toBeGreaterThanOrEqual(FAR_WEEKS - 1)
          expect(new Set(hours)).toEqual(new Set([hour]))
          expect(await namesOn(seriesId, dateOf(edited.startAt))).toEqual(KEPT)
        }
        expect(counts).toHaveLength(2)
        expect(Math.min(...counts)).toBeGreaterThan(1)
        expect((await seriesRow(seriesId)).generatedThrough!.getTime()).toBeGreaterThanOrEqual(
          mark.getTime(),
        )
      },
      FAR_TIMEOUT_MS,
    )
  })

  it('writes no session and keeps a mark that is in the past', async () => {
    atHourToday(12)
    const seriesId = await addSeries()
    const past = inDays(-3)
    await db.delete(events).where(eq(events.seriesId, seriesId))
    await db.update(eventSeries).set({ generatedThrough: past }).where(eq(eventSeries.id, seriesId))
    const [row] = await db
      .insert(events)
      .values({
        userId: OWNER,
        seriesId,
        title: TITLE,
        startAt: new Date(`${daysFrom(new Date(), 3)}T10:00:00.000Z`),
        endAt: new Date(`${daysFrom(new Date(), 3)}T11:00:00.000Z`),
      })
      .returning({ startAt: events.startAt })

    await moveWeekdayOf(seriesId, dateOf(row!.startAt!), AFTERNOON_HOUR)

    expect((await seriesRow(seriesId)).generatedThrough).toEqual(past)
    expect((await storedRows(seriesId)).map((stored) => stored.startAt)).toEqual([
      new Date(`${daysFrom(new Date(), 3)}T${AFTERNOON_HOUR}:00:00.000Z`),
    ])
  })
})

describe('a session moved by hand onto the day of another', () => {
  const MOVED_HERE = planOf({ ...PLANK, name: 'Moved here' }, BRIDGE)
  const STAYS = planOf({ ...PLANK, name: 'Stays' }, BRIDGE)

  /** The first of two sessions on neighbouring days, dragged onto the second's day. */
  async function dragged(dayVariants: (second: Session) => DayVariant[], offsetMs: number) {
    const probe = await addSeries()
    const day = (await upcoming(probe))[1]!
    await db.delete(events).where(eq(events.userId, OWNER))
    const seriesId = await addSeries(exercise(SERIES_PLAN), dayVariants(day))
    const [first, second] = await upcoming(seriesId)
    await moveWithPlan(first!.id, new Date(second!.startAt.getTime() + offsetMs), MOVED_HERE)
    return { seriesId, first: first!, second: second! }
  }

  it.each([
    ['earlier that day', -2 * MS_PER_HOUR],
    ['later that day', 2 * MS_PER_HOUR],
    ['at its very time', 0],
  ])('%s, the one that stood there keeps its plan on its day', async (_name, offsetMs) => {
    const { seriesId, first, second } = await dragged(() => [], offsetMs)
    if (offsetMs !== 0) await writeByHand(second.id, STAYS)
    const stays = offsetMs === 0 ? 'Plank' : 'Stays*'

    const change = { startMinutes: LATER_START_MINUTES }
    const refused = await save(seriesId, change)

    expect(editedPlansOf(refused)?.map(({ id }) => id)).toEqual([first.id])
    const agreed = await save(seriesId, { ...change, replaceEditedPlans: [first.id] })
    expect(agreed).toHaveProperty('data')
    expect(await namesOn(seriesId, dateOf(second.startAt))).toEqual([stays, 'Bridge'])
    expect(await namesOn(seriesId, dateOf(first.startAt))).toEqual(PLAIN)
  })

  it('that was not edited, it takes none of its plan', async () => {
    const squat = planOf(item('squat', 'Squat'))
    const variant = (day: Session): DayVariant[] => [
      { weekday: day.startAt.getUTCDay(), details: exercise(squat) },
    ]
    const { seriesId, first, second } = await dragged(variant, 0)

    const change = { startMinutes: LATER_START_MINUTES }
    const refused = await save(seriesId, change)

    expect(editedPlansOf(refused)?.map(({ id }) => id)).toEqual([first.id])
    const agreed = await save(seriesId, { ...change, replaceEditedPlans: [first.id] })
    expect(agreed).toHaveProperty('data')
    expect(await namesOn(seriesId, dateOf(second.startAt))).toEqual(['Squat'])
  })
})

describe('a session un-fixed between the read and the write fails the save', () => {
  it.each([
    ['its exercises reordered', planOf(BRIDGE, PLANK), ['Bridge', 'Plank']],
    ['one removed', planOf(PLANK), ['Plank']],
  ])('with %s, which leaves no mark', async (_name, plan, names) => {
    const seriesId = await addSeries()
    const [edited] = await upcoming(seriesId)
    await writeByHand(edited!.id, plan)
    await db.update(events).set({ fixed: true }).where(eq(events.id, edited!.id))
    const ran = justBefore(SERIES_UPDATE, () =>
      db.update(events).set({ fixed: false }).where(eq(events.id, edited!.id)),
    )

    const answer = await save(seriesId, { startMinutes: LATER_START_MINUTES })

    expect(ran()).toBe(true)
    expect(answer).toEqual({ error: SERIES_CHANGED })
    expect((await seriesRow(seriesId)).startMinutes).toBe(MOVED_START_MINUTES)
    expect(await namesOn(seriesId, dateOf(edited!.startAt))).toEqual(names)
  })
})
