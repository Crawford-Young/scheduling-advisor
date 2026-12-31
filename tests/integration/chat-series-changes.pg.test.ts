import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Cy's series cards against a real Postgres: what a card says and what its
// Confirm leaves stored must agree, so every test reads both.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))
vi.mock('@/server/chat-event-writes', () => ({ countChatConfirm: async () => true }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import type { SeriesChangeCard, SeriesChangeRequest } from '@/lib/chat/series-change'
import { createTurnRefs } from '@/lib/chat/turn-refs'
import { confirmSeriesChanges, proposeChatSeriesChanges } from '@/server/chat-series-changes'
import { createSeriesFor } from '@/server/core/series'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '97000000-0000-4000-8000-000000000097'
const MONDAY = 1
const WEDNESDAY = 3
const SEVEN = 420
const SIX = 360
const SEVEN_PM = 1140
const MS_PER_DAY = 86_400_000
const UPCOMING = 'Applies to upcoming sessions.'
const DONE = { results: [{ done: true }] }

type Change = Omit<SeriesChangeRequest, 'ref' | 'expectedTitle'>

async function makeSeries(extra: object = {}): Promise<string> {
  const made = await createSeriesFor(OWNER, {
    title: 'Kites',
    freq: 'weekly',
    weekdays: [MONDAY, WEDNESDAY],
    startMinutes: SEVEN,
    durationMin: 60,
    timeZone: 'UTC',
    ...extra,
  })
  if (!('data' in made)) throw new Error(JSON.stringify(made))
  return made.data.id
}

async function draw(id: string, change: Change): Promise<SeriesChangeCard> {
  const refs = createTurnRefs()
  const request = { ref: refs.series.refFor(id), expectedTitle: 'Kites', ...change }
  const drawn = await proposeChatSeriesChanges(
    OWNER,
    { changes: [request] },
    { refs, timeZone: 'UTC', now: new Date(), confirmed: [], drawn: new Set() },
  )
  if (!('cards' in drawn)) throw new Error(drawn.error)
  return drawn.cards[0]!
}

const confirm = ({ seriesId, version, changes }: SeriesChangeCard) =>
  confirmSeriesChanges(OWNER, [{ seriesId, version, changes }])

async function storedSeries(id: string) {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row!
}

const sessions = (id: string) =>
  db
    .select()
    .from(events)
    .where(and(eq(events.seriesId, id), gt(events.startAt, new Date())))
    .orderBy(asc(events.startAt))

const minuteOf = (at: Date | null): number => at!.getUTCHours() * 60 + at!.getUTCMinutes()

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-cy@example.test', name: 'Owner', username: 'pg_cy' })
})

beforeEach(async () => {
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

describe('a series card and what its Confirm stores', () => {
  it('names what goes with a dropped weekday, and exactly that goes', async () => {
    const details = [{ id: 'n', kind: 'note', text: 'Bring wax', shared: false }]
    const own = { weekday: WEDNESDAY, startMinutes: SEVEN_PM, title: 'Loops', details }
    const id = await makeSeries({
      slots: [{ slot: 1, startMinutes: 1260, durationMin: 30, weekdays: [WEDNESDAY] }],
      dayVariants: [{ weekday: MONDAY, title: 'Hills' }, own],
    })
    const before = await storedSeries(id)
    expect(before.dayVariants).toHaveLength(2)
    expect(before.slots).toHaveLength(1)

    const card = await draw(id, { weekdays: ['Mon', 'Thu'] })
    expect(card.lines).toEqual(['Days: Mon, Wed → Mon, Thu'])
    expect(card.notes).toEqual([
      UPCOMING,
      "Wed's own time, title and plan go.",
      'The 21:00 extra time ran only on Wed, so it goes.',
    ])
    expect(await confirm(card)).toEqual(DONE)

    const after = await storedSeries(id)
    expect(after.dayVariants).toEqual([before.dayVariants[0]])
    expect(after.slots).toEqual([])
    const left = await sessions(id)
    expect(new Set(left.map(({ startAt }) => startAt!.getUTCDay()))).toEqual(new Set([MONDAY, 4]))
    // Thursday takes over nothing of Wednesday's.
    expect(new Set(left.map(({ startAt }) => minuteOf(startAt)))).toEqual(new Set([SEVEN]))
    expect(new Set(left.map(({ title }) => title))).toEqual(new Set(['Hills', 'Kites']))
  })

  it('counts the session fixed on its own, and it alone keeps its time', async () => {
    const id = await makeSeries()
    const [first] = await sessions(id)
    await db.update(events).set({ fixed: true }).where(eq(events.id, first!.id))

    const card = await draw(id, { start: '06:00' })
    expect(card.lines).toEqual(['Start: 07:00 → 06:00'])
    expect(card.notes).toEqual([UPCOMING, '1 occurrence is kept.'])
    expect(await confirm(card)).toEqual(DONE)

    const after = await sessions(id)
    expect(after.filter(({ startAt }) => minuteOf(startAt) !== SIX)).toEqual([
      expect.objectContaining({ id: first!.id, startAt: first!.startAt, fixed: true }),
    ])
    expect(after.length).toBeGreaterThan(1)
  })

  it('says the habit going off reaches past sessions not done, and leaves the done ones', async () => {
    const id = await makeSeries({ tracked: true, weeklyTarget: 2 })
    const startAt = new Date(Date.now() - 3 * MS_PER_DAY)
    const past = { userId: OWNER, seriesId: id, title: 'Kites', startAt, endAt: startAt }
    const added = await db
      .insert(events)
      .values([
        { ...past, tracked: true },
        { ...past, tracked: true, status: 'completed' as const },
      ])
      .returning({ id: events.id })

    const card = await draw(id, { habit: { on: false } })
    expect(card.lines).toEqual(['Habit: on, 2 a week → off'])
    expect(card.notes).toEqual([
      UPCOMING,
      'The habit change also reaches past sessions not marked done.',
    ])
    expect(await confirm(card)).toEqual(DONE)

    expect((await storedSeries(id)).tracked).toBe(false)
    expect((await sessions(id)).every(({ tracked }) => !tracked)).toBe(true)
    const trackedNow = await Promise.all(
      added.map(async (row) => {
        const [event] = await db.select().from(events).where(eq(events.id, row.id))
        return event!.tracked
      }),
    )
    expect(trackedNow).toEqual([false, true])
  })

  it('answers a second Confirm as done and writes nothing more', async () => {
    const id = await makeSeries()
    const card = await draw(id, { start: '06:00', minutes: 45 })
    expect(card.lines).toEqual(['Start: 07:00 → 06:00', 'Length: 60 → 45 min'])
    expect(card.notes).toEqual([UPCOMING])
    expect(await confirm(card)).toEqual(DONE)
    const once = { series: await storedSeries(id), sessions: await sessions(id) }
    expect(once.series).toMatchObject({ startMinutes: SIX, durationMin: 45 })

    expect(await confirm(card)).toEqual(DONE)
    expect({ series: await storedSeries(id), sessions: await sessions(id) }).toEqual(once)
  })
})
