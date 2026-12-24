import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Which plan items carry the mark of a person's own edit, against a real
// Postgres: every write is followed by a read of the stored rows. "All in
// series" has its own file, series-edit-keeps-plan.pg.test.ts.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))

import { and, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import {
  MAX_DETAILS_CHARS,
  MAX_NOTE_TEXT_LENGTH,
  findExerciseBlock,
  parseStoredDetails,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import type { SessionItem } from '@/lib/schemas/session-plan'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { confirmChatAction, eventVersion, readChatTarget } from '@/server/chat-action-writes'
import { createEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '63000000-0000-4000-8000-000000000063'
const MONDAY = 1
const WEDNESDAY = 3
const START_MINUTES = 540
const LATER_START_MINUTES = 600
const DURATION_MIN = 60
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR

const HOLD = 30
const NEW_HOLD = 45

const plank = (holdSec: number): SessionItem => ({
  id: 'plank',
  name: 'Plank',
  dose: { kind: 'hold', holds: 3, holdSec },
  cues: ['Brace'],
})
const squat: SessionItem = {
  id: 'squat',
  name: 'Squat',
  dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 90 },
  cues: [],
}
const marked = (item: SessionItem): SessionItem => ({ ...item, edited: true })
const note = (text: string, id = 'n'): DetailBlock => ({ id, kind: 'note', text, shared: false })

function list(...items: readonly SessionItem[]): DetailBlock[] {
  const plan = { routes: [{ id: 'main', name: 'Main', items: [...items] }] }
  return [note('Bring water'), { id: 'ex', kind: 'exercise', plan, shared: false }]
}

/** The list as a save that changes a session's plan leaves it: the plan its own. */
const owned = (details: readonly DetailBlock[]): DetailBlock[] =>
  details.map((block) => (block.kind === 'exercise' ? { ...block, ownPlan: true } : block))

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-marks@example.test', name: 'Owner', username: 'pg_marks' })
})

beforeEach(async () => {
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

async function addSeries(details: DetailBlock[], dayVariants: DayVariant[] = []): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Core session',
      freq: 'weekly',
      weekdays: [MONDAY, WEDNESDAY],
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      details,
      dayVariants,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

async function addEvent(seriesId: string | null, details: DetailBlock[]): Promise<string> {
  const startAt = new Date(Date.now() + MS_PER_DAY)
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      seriesId,
      title: 'Core session',
      startAt,
      endAt: new Date(startAt.getTime() + MS_PER_HOUR),
      details,
    })
    .returning({ id: events.id })
  return row!.id
}

async function eventDetails(id: string): Promise<unknown> {
  const [row] = await db.select({ details: events.details }).from(events).where(eq(events.id, id))
  return row!.details
}

async function seriesPlans(id: string) {
  const [row] = await db
    .select({ details: eventSeries.details, dayVariants: eventSeries.dayVariants })
    .from(eventSeries)
    .where(eq(eventSeries.id, id))
  return row!
}

async function upcomingRows(seriesId: string) {
  return db
    .select({ id: events.id, startAt: events.startAt, details: events.details })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, new Date())))
}

describe('editing one session of a series', () => {
  it('marks the changed and the new item of that session, and nothing on the series', async () => {
    const seriesId = await addSeries(list(plank(HOLD)))
    const id = await addEvent(seriesId, list(plank(HOLD)))

    const result = await updateEventFor(OWNER, { id, details: list(plank(NEW_HOLD), squat) })

    expect(result).toHaveProperty('data')
    expect(await eventDetails(id)).toEqual(owned(list(marked(plank(NEW_HOLD)), marked(squat))))
    expect((await seriesPlans(seriesId)).details).toEqual(list(plank(HOLD)))
  })

  it('keeps a stored mark and drops a sent one on items that did not change', async () => {
    const seriesId = await addSeries(list(plank(HOLD), squat))
    const id = await addEvent(seriesId, list(marked(plank(HOLD)), squat))

    const result = await updateEventFor(OWNER, { id, details: list(plank(HOLD), marked(squat)) })

    expect(result).toHaveProperty('data')
    expect(await eventDetails(id)).toEqual(list(marked(plank(HOLD)), squat))
  })

  it('leaves the marks alone when the save carries no details', async () => {
    const seriesId = await addSeries(list(plank(HOLD)))
    const id = await addEvent(seriesId, list(marked(plank(HOLD))))

    expect(await updateEventFor(OWNER, { id, title: 'Core' })).toHaveProperty('data')

    expect(await eventDetails(id)).toEqual(list(marked(plank(HOLD))))
  })

  it('stores a list at the size limit so that its plan still reads back', async () => {
    const cues = Array.from({ length: 10 }, () => 'a'.repeat(200))
    const itemsPerRoute = 40
    const heavy = (count: number, padding: number): DetailBlock[] => {
      const items = Array.from({ length: count }, (_, i) => ({ ...plank(HOLD), id: `i${i}`, cues }))
      const routes = []
      for (let at = 0; at < count; at += itemsPerRoute) {
        const id = `r${at}`
        routes.push({ id, name: id, items: items.slice(at, at + itemsPerRoute) })
      }
      const first = Math.min(padding, MAX_NOTE_TEXT_LENGTH)
      return [
        note('b'.repeat(first), 'n1'),
        note(`c${'c'.repeat(padding - first)}`, 'n2'),
        { id: 'ex', kind: 'exercise', plan: { routes }, shared: false },
      ]
    }
    const size = (details: DetailBlock[]): number => JSON.stringify(details).length
    let count = 1
    while (size(heavy(count + 1, 1)) <= MAX_DETAILS_CHARS) count += 1
    const sent = heavy(count, 1 + MAX_DETAILS_CHARS - size(heavy(count, 1)))
    expect(size(sent)).toBe(MAX_DETAILS_CHARS)
    const id = await addEvent(await addSeries([]), [])

    expect(await updateEventFor(OWNER, { id, details: sent })).toHaveProperty('data')

    const stored = parseStoredDetails(await eventDetails(id), 'event')
    expect(findExerciseBlock(stored)?.plan.routes.flatMap((route) => route.items)).toHaveLength(
      count,
    )
  })

  it('stays on that session when its note is then saved for all in the series', async () => {
    const seriesId = await addSeries(list(plank(HOLD)))
    const id = await addEvent(seriesId, list(plank(HOLD)))
    const other = await addEvent(seriesId, list(plank(HOLD)))
    const byHand = list(plank(NEW_HOLD))
    expect(await updateEventFor(OWNER, { id, details: byHand })).toHaveProperty('data')

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: id,
      fields: { details: [note('Bring a towel'), ...byHand.slice(1)] },
    })

    expect(result).toHaveProperty('data')
    const withTowel = (item: SessionItem) => [note('Bring a towel'), ...list(item).slice(1)]
    expect(await eventDetails(id)).toEqual(owned(withTowel(marked(plank(NEW_HOLD)))))
    expect(await eventDetails(other)).toEqual(withTowel(plank(HOLD)))
    expect((await seriesPlans(seriesId)).details).toEqual(withTowel(plank(HOLD)))
  })
})

describe('an event outside a series', () => {
  it('is created without marks', async () => {
    const result = await createEventFor(OWNER, {
      title: 'Core session',
      details: list(marked(plank(HOLD))),
    })

    expect(result).toHaveProperty('data')
    const [row] = await db.select({ details: events.details }).from(events)
    expect(row!.details).toEqual(list(plank(HOLD)))
  })

  it('gets no mark from an edit, and loses one it had', async () => {
    const id = await addEvent(null, list(marked(plank(HOLD)), squat))

    const result = await updateEventFor(OWNER, {
      id,
      details: list(plank(HOLD), marked({ ...squat, name: 'Goblet squat' })),
    })

    expect(result).toHaveProperty('data')
    expect(await eventDetails(id)).toEqual(list(plank(HOLD), { ...squat, name: 'Goblet squat' }))
  })
})

describe('a new series', () => {
  it('stores no mark on its plans or on the sessions it generates', async () => {
    const result = await createSeriesFor(OWNER, {
      title: 'Core session',
      freq: 'weekly',
      weekdays: [MONDAY, WEDNESDAY],
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      details: list(marked(plank(HOLD))),
      dayVariants: [{ weekday: WEDNESDAY, details: list(marked(squat)) }],
    })

    expect(result).toHaveProperty('data')
    const [{ id }] = (await db.select({ id: eventSeries.id }).from(eventSeries)) as [{ id: string }]
    expect(await seriesPlans(id)).toEqual({
      details: list(plank(HOLD)),
      dayVariants: [{ weekday: WEDNESDAY, details: list(squat) }],
    })
    const rows = await upcomingRows(id)
    expect(rows.length).toBeGreaterThan(1)
    expect(JSON.stringify(rows)).not.toContain('edited')
  })
})

describe('editing a series', () => {
  it('marks the changed base item and leaves the weekday that was not sent', async () => {
    const own = [{ weekday: WEDNESDAY, details: list(marked(plank(20))) }]
    const id = await addSeries(list(plank(HOLD), marked(squat)), own)

    const result = await updateSeriesFor(OWNER, { id, details: list(plank(NEW_HOLD), squat) })

    expect(result).toHaveProperty('data')
    expect(await seriesPlans(id)).toEqual({
      details: list(marked(plank(NEW_HOLD)), marked(squat)),
      dayVariants: own,
    })
  })

  it('compares a weekday’s first own plan with the stored base, not the one sent along', async () => {
    const id = await addSeries(list(plank(HOLD), squat))

    const result = await updateSeriesFor(OWNER, {
      id,
      details: list(plank(NEW_HOLD), squat),
      dayVariants: [{ weekday: WEDNESDAY, details: list(plank(NEW_HOLD), squat) }],
    })

    expect(result).toHaveProperty('data')
    const changed = list(marked(plank(NEW_HOLD)), squat)
    expect(await seriesPlans(id)).toEqual({
      details: changed,
      dayVariants: [{ weekday: WEDNESDAY, details: changed }],
    })
  })

  it('marks the series but none of the sessions a new time rebuilds', async () => {
    const id = await addSeries(list(plank(HOLD)), [
      { weekday: WEDNESDAY, details: list(marked(squat)) },
    ])

    const result = await updateSeriesFor(OWNER, {
      id,
      startMinutes: LATER_START_MINUTES,
      details: list(plank(NEW_HOLD)),
    })

    expect(result).toHaveProperty('data')
    expect((await seriesPlans(id)).details).toEqual(list(marked(plank(NEW_HOLD))))
    const rows = await upcomingRows(id)
    expect(rows.length).toBeGreaterThan(1)
    for (const row of rows) {
      const item = row.startAt!.getUTCDay() === WEDNESDAY ? squat : plank(NEW_HOLD)
      expect(row.details).toEqual(list(item))
    }
  })

  it('marks no session a new time puts in the place of one already there', async () => {
    const id = await addSeries(list(marked(plank(HOLD))), [
      { weekday: WEDNESDAY, details: list(marked(squat)) },
    ])
    expect(await updateSeriesFor(OWNER, { id, startMinutes: LATER_START_MINUTES })).toHaveProperty(
      'data',
    )
    const replaced = await upcomingRows(id)
    expect(replaced.length).toBeGreaterThan(1)

    expect(await updateSeriesFor(OWNER, { id, startMinutes: START_MINUTES })).toHaveProperty('data')

    const rows = await upcomingRows(id)
    expect(rows.length).toBeGreaterThan(1)
    const oldIds = new Set(replaced.map((row) => row.id))
    for (const row of rows) {
      expect(oldIds.has(row.id)).toBe(false)
      const item = row.startAt!.getUTCDay() === WEDNESDAY ? squat : plank(HOLD)
      expect(row.details).toEqual(list(item))
    }
    expect((await seriesPlans(id)).details).toEqual(list(marked(plank(HOLD))))
  })

  it('that sends a stored plan back without its marks rebuilds one weekday, not all', async () => {
    const id = await addSeries(list(marked(plank(HOLD))))
    expect(await updateSeriesFor(OWNER, { id, startMinutes: LATER_START_MINUTES })).toHaveProperty(
      'data',
    )
    const mondays = async () =>
      (await upcomingRows(id))
        .filter(({ startAt }) => startAt!.getUTCDay() === MONDAY)
        .map((row) => row.id)
        .sort()
    const before = await mondays()
    expect(before.length).toBeGreaterThan(1)

    const result = await updateSeriesFor(OWNER, {
      id,
      details: list(plank(HOLD)),
      dayVariants: [{ weekday: WEDNESDAY, startMinutes: START_MINUTES }],
    })

    expect(result).toHaveProperty('data')
    expect(await mondays()).toEqual(before)
    expect((await seriesPlans(id)).details).toEqual(list(marked(plank(HOLD))))
  })

  it('keeps a weekday’s stored plan, marks and all, when told only its title and start changed', async () => {
    const own = [
      { weekday: WEDNESDAY, title: 'Easy', details: list(plank(NEW_HOLD), marked(squat)) },
    ]
    const id = await addSeries(list(plank(HOLD)), own)

    const result = await updateSeriesFor(OWNER, {
      id,
      dayVariants: [
        {
          weekday: WEDNESDAY,
          title: 'Easier',
          startMinutes: LATER_START_MINUTES,
          // What an old page would hold: with the instruction beside it, it is not read.
          details: list(plank(HOLD)),
          keepDetails: true,
        },
      ],
    })

    expect(result).toHaveProperty('data')
    expect((await seriesPlans(id)).dayVariants).toStrictEqual([
      { ...own[0], title: 'Easier', startMinutes: LATER_START_MINUTES },
    ])
    const sessions = await upcomingRows(id)
    const wednesdays = sessions.filter(({ startAt }) => startAt!.getUTCDay() === WEDNESDAY)
    expect(wednesdays.length).toBeGreaterThan(1)
    for (const row of wednesdays) expect(row.details).toEqual(list(plank(NEW_HOLD), squat))
  })

  it('keeps a weekday’s plan when its last other field is cleared', async () => {
    const own = { weekday: WEDNESDAY, details: list(plank(NEW_HOLD)) }
    const id = await addSeries(list(plank(HOLD)), [{ ...own, title: 'Easy' }])
    const sent = [{ weekday: WEDNESDAY, keepDetails: true }]

    expect(await updateSeriesFor(OWNER, { id, dayVariants: sent })).toHaveProperty('data')

    expect((await seriesPlans(id)).dayVariants).toStrictEqual([own])
  })

  it('stores no plan of its own on a weekday told to keep one it does not have', async () => {
    const id = await addSeries(list(plank(HOLD)))
    const sent = [
      { weekday: MONDAY, keepDetails: true },
      { weekday: WEDNESDAY, title: 'Easy', keepDetails: true },
    ]

    expect(await updateSeriesFor(OWNER, { id, dayVariants: sent })).toHaveProperty('data')

    expect((await seriesPlans(id)).dayVariants).toStrictEqual([
      { weekday: WEDNESDAY, title: 'Easy' },
    ])
  })

  it('still clears a weekday’s own plan when the weekday is sent without one', async () => {
    const own = { weekday: WEDNESDAY, title: 'Easy', details: list(plank(NEW_HOLD)) }
    const id = await addSeries(list(plank(HOLD)), [own])
    const sent = [{ weekday: WEDNESDAY, title: 'Easy' }]

    expect(await updateSeriesFor(OWNER, { id, dayVariants: sent })).toHaveProperty('data')

    expect((await seriesPlans(id)).dayVariants).toStrictEqual(sent)
  })
})

describe('a plan Cy adds to an event', () => {
  const [, added] = list(marked(plank(HOLD)))

  async function confirmAdd(id: string): Promise<void> {
    const target = await readChatTarget(OWNER, id)
    const result = await confirmChatAction(OWNER, {
      operation: 'update',
      entityId: id,
      version: eventVersion(target!),
      changes: { addDetails: [added] },
    })
    expect(result).not.toHaveProperty('refused')
  }

  it('is marked like any other edit on a session of a series', async () => {
    const id = await addEvent(await addSeries([]), [note('Bring water')])

    await confirmAdd(id)

    expect(await eventDetails(id)).toEqual(owned(list(marked(plank(HOLD)))))
  })

  it('has no mark on an event outside a series, whatever the card sent', async () => {
    const id = await addEvent(null, [note('Bring water')])

    await confirmAdd(id)

    expect(await eventDetails(id)).toEqual(list(plank(HOLD)))
  })
})
