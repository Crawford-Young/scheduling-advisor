import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Undo of a series merge against a real Postgres (cybond-specs#57,
// docs/agents/series-and-habits.md): the sessions the merged series made
// itself, past what a source had made, and the sharing they come back with.
// Every test generates again after Undo, as the next visit does. Only
// `next/cache`, `server-only` and the limiter are mocked. Invented fixtures.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { and, asc, eq, gt } from 'drizzle-orm'
import type { z } from 'zod'
import { db } from '@/db'
import { events, eventSeries, seriesMerges, users } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { updateEventSchema } from '@/lib/schemas/event'
import { localWeekday, zonedWallClock } from '@/lib/series-generation'
import { updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { mergeSeriesFor, undoSeriesMergeFor } from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

type EventRow = (typeof events)['$inferSelect']
type UpdateEventInput = Omit<z.input<typeof updateEventSchema>, 'id'>
type Sharing = Pick<EventRow, 'visibility' | 'locationVisible' | 'descriptionVisible'>

const OWNER = '57000000-0000-4000-8000-000000000157'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const START_MINUTES = 540
const DURATION_MIN = 30
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR
const WEEKS_MADE = 3
/** Past every session a merge moved or made: a series is made 8 weeks ahead. */
const WEEKS_PAST_MERGE = 9
const DAYS_PER_WEEK = 7
const BLOCK = '57b10c00-0000-4000-8000-000000000001'
const SHOWN: Sharing = { visibility: 'public', locationVisible: true, descriptionVisible: true }

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'late@example.com', username: 'late' })
})

beforeEach(async () => {
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

afterEach(() => {
  vi.useRealTimers()
})

async function rowsOf(seriesId: string): Promise<EventRow[]> {
  return db
    .select()
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    .orderBy(asc(events.startAt), asc(events.id))
}

async function markOf(seriesId: string): Promise<Date | null> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  return row!.generatedThrough
}

/** Takes back what `id` has made past the first few weeks, its mark with it. */
async function behind(id: string): Promise<void> {
  const mark = new Date(Date.now() + WEEKS_MADE * DAYS_PER_WEEK * MS_PER_DAY)
  await db.delete(events).where(and(eq(events.seriesId, id), gt(events.startAt, mark)))
  await db.update(eventSeries).set({ generatedThrough: mark }).where(eq(eventSeries.id, id))
}

/** Moves the clock on some weeks, so what is made next goes past every mark. */
function weeksOn(): void {
  const later = Date.now() + WEEKS_MADE * DAYS_PER_WEEK * MS_PER_DAY
  vi.useFakeTimers({ toFake: ['Date'], now: later })
}

/** A weekly series on one weekday, generated only a few weeks ahead. */
async function seed(
  title: string,
  weekday: number,
  sharing: Sharing = SHOWN,
  details: readonly DetailBlock[] = [],
): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays: [weekday],
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: ZONE,
    location: 'North hall',
    description: `${title} notes`,
    details,
    ...sharing,
  })
  if (!('data' in created)) throw new Error(JSON.stringify(created))
  const { id } = created.data
  await behind(id)
  return id
}

interface Merged {
  readonly push: string
  readonly pull: string
  readonly target: string
  readonly mergeId: string
  /** The merged series' own late sessions, by source, in start order. */
  readonly latePush: EventRow[]
  readonly latePull: EventRow[]
}

async function mergePair(push: string, pull: string): Promise<Merged> {
  const before = new Set([...(await rowsOf(push)), ...(await rowsOf(pull))].map((row) => row.id))
  const result = await mergeSeriesFor(OWNER, { seriesIds: [push, pull], title: 'Gym' })
  if (!('data' in result)) throw new Error(JSON.stringify(result))
  const target = result.data.seriesId
  const late = (await rowsOf(target)).filter((row) => !before.has(row.id))
  const on = (weekday: number): EventRow[] =>
    late.filter((row) => {
      const day = zonedWallClock(ZONE, row.startAt!)
      return localWeekday(day.year, day.month, day.day) === weekday
    })
  return {
    push,
    pull,
    target,
    mergeId: result.data.mergeId,
    latePush: on(MONDAY),
    latePull: on(TUESDAY),
  }
}

/** Changes one session by itself, as the app does. */
async function edit(row: EventRow, values: UpdateEventInput): Promise<void> {
  expect(await updateEventFor(OWNER, { id: row.id, ...values })).toHaveProperty('data')
}

/** Changes the merged series, then changes it back, which makes its sessions again twice. */
async function changedAndBack(
  { target }: Merged,
  field: 'startMinutes' | 'durationMin',
  [changed, back]: readonly [number, number],
): Promise<void> {
  for (const value of [changed, back]) {
    expect(await updateSeriesFor(OWNER, { id: target, [field]: value })).toHaveProperty('data')
  }
}

async function undone({ mergeId }: Merged): Promise<void> {
  expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')
  await generateEvents(OWNER)
}

/** The series' sessions starting exactly when `row` did. */
async function sessionsAt(seriesId: string, row: EventRow): Promise<EventRow[]> {
  return (await rowsOf(seriesId)).filter(
    (event) => event.startAt!.getTime() === row.startAt!.getTime(),
  )
}

/** The series' only session starting exactly when `row` did. */
async function sessionAt(seriesId: string, row: EventRow): Promise<EventRow> {
  const found = await sessionsAt(seriesId, row)
  expect(found).toHaveLength(1)
  return found[0]!
}

function shiftedBy(
  row: EventRow,
  ms: number,
): { readonly startAt: string; readonly endAt: string } {
  return {
    startAt: new Date(row.startAt!.getTime() + ms).toISOString(),
    endAt: new Date(row.endAt!.getTime() + ms).toISOString(),
  }
}

function block(shared: boolean): DetailBlock {
  return { id: BLOCK, kind: 'note', text: 'Bring a mat', shared }
}

describe('late sessions after Undo on Postgres (cybond-specs#57)', () => {
  it('keeps the sharing a person set on one, once, and leaves the others as their series', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [closed, noPlace, noNote, ...rest] = m.latePush
    await edit(closed!, { visibility: 'private' })
    await edit(noPlace!, { locationVisible: false })
    await edit(noNote!, { descriptionVisible: false })

    await undone(m)

    expect(await sessionAt(m.push, closed!)).toMatchObject({ ...SHOWN, visibility: 'private' })
    expect(await sessionAt(m.push, noPlace!)).toMatchObject({ ...SHOWN, locationVisible: false })
    expect(await sessionAt(m.push, noNote!)).toMatchObject({ ...SHOWN, descriptionVisible: false })
    expect(rest.length).toBeGreaterThan(0)
    for (const row of rest) expect(await sessionAt(m.push, row)).toMatchObject(SHOWN)
    for (const row of m.latePull) expect(await sessionAt(m.pull, row)).toMatchObject(SHOWN)
  })

  it('keeps a detail block a person stopped sharing on one off', async () => {
    const push = await seed('Push', MONDAY, SHOWN, [block(true)])
    const m = await mergePair(push, await seed('Pull', TUESDAY))
    const [row, next] = m.latePush
    await edit(row!, { details: [block(false)], detailsSharedChanged: [BLOCK] })

    await undone(m)

    expect((await sessionAt(push, row!)).details[0]).toMatchObject({ shared: false })
    expect((await sessionAt(push, next!)).details[0]).toMatchObject({ shared: true })
  })

  it('takes the stricter of a session opened up by hand and its series', async () => {
    const push = await seed('Push', MONDAY)
    const m = await mergePair(
      push,
      await seed('Pull', TUESDAY, { ...SHOWN, visibility: 'private' }),
    )
    const [row, next] = m.latePush
    await edit(row!, { visibility: 'friends' })

    await undone(m)

    expect((await sessionAt(push, row!)).visibility).toBe('friends')
    expect((await sessionAt(push, next!)).visibility).toBe('public')
  })

  it('holds the day of one moved to another time that day', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [row, next] = m.latePush
    await edit(row!, { visibility: 'private', ...shiftedBy(row!, MS_PER_HOUR) })

    await undone(m)

    expect((await sessionAt(m.push, row!)).visibility).toBe('private')
    expect((await sessionAt(m.push, next!)).visibility).toBe('public')
  })

  it('holds the empty day of one moved to another day', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [row, next] = m.latePush
    await edit(row!, { visibility: 'private', ...shiftedBy(row!, 2 * MS_PER_DAY) })

    await undone(m)

    expect((await sessionAt(m.push, row!)).visibility).toBe('private')
    expect((await sessionAt(m.push, next!)).visibility).toBe('public')
  })

  it('holds both days of two that swapped places', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [push, nextPush] = m.latePush
    const [pull, nextPull] = m.latePull
    await edit(push!, { visibility: 'private', ...shiftedBy(pull!, 0) })
    await edit(pull!, shiftedBy(push!, 0))

    await undone(m)

    expect((await sessionAt(m.push, push!)).visibility).toBe('private')
    expect((await sessionAt(m.pull, pull!)).visibility).toBe('private')
    expect((await sessionAt(m.push, nextPush!)).visibility).toBe('public')
    expect((await sessionAt(m.pull, nextPull!)).visibility).toBe('public')
  })

  it('holds the empty day of one moved by exactly a week, onto the next one', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [row, next, ...rest] = m.latePush
    await edit(row!, { visibility: 'private', ...shiftedBy(next!, 0) })

    await undone(m)

    expect((await sessionAt(m.push, row!)).visibility).toBe('private')
    expect((await sessionAt(m.push, next!)).visibility).toBe('private')
    for (const other of rest) expect((await sessionAt(m.push, other)).visibility).toBe('public')
    for (const other of m.latePull) {
      expect((await sessionAt(m.pull, other)).visibility).toBe('public')
    }
  })

  it('holds the empty day of one moved onto a day of the other series, their titles alike', async () => {
    const m = await mergePair(await seed('Gym', MONDAY), await seed('Gym', TUESDAY))
    const [row, next] = m.latePush
    const [pull, nextPull] = m.latePull
    await edit(row!, { visibility: 'private', ...shiftedBy(pull!, 0) })

    await undone(m)

    expect((await sessionAt(m.push, row!)).visibility).toBe('private')
    expect((await sessionAt(m.pull, pull!)).visibility).toBe('private')
    expect((await sessionAt(m.push, next!)).visibility).toBe('public')
    expect((await sessionAt(m.pull, nextPull!)).visibility).toBe('public')
  })

  it('holds the day of one moved away when another was moved into its place', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [row, next, ...rest] = m.latePush
    await edit(row!, { visibility: 'private', ...shiftedBy(row!, 2 * MS_PER_DAY) })
    await edit(next!, shiftedBy(row!, 0))

    await undone(m)

    expect((await sessionAt(m.push, row!)).visibility).toBe('private')
    expect((await sessionAt(m.push, next!)).visibility).toBe('private')
    for (const other of rest) expect((await sessionAt(m.push, other)).visibility).toBe('public')
  })

  it.each([
    ['time', 'startMinutes', [START_MINUTES + 60, START_MINUTES]],
    ['length', 'durationMin', [DURATION_MIN + 15, DURATION_MIN]],
  ] as const)(
    'holds the day of one made again when the merged series’ %s changed and changed back, the merge’s own sessions past',
    async (_name, field, values) => {
      const push = await seed('Push', MONDAY, SHOWN, [block(true)])
      const m = await mergePair(push, await seed('Pull', TUESDAY))
      // Before then, sessions made again close Undo (series-merge-rebuild.pg.test.ts).
      const later = Date.now() + WEEKS_PAST_MERGE * DAYS_PER_WEEK * MS_PER_DAY
      vi.useFakeTimers({ toFake: ['Date'], now: later })
      await generateEvents(OWNER)
      const [closed, unshared, noPlace, next] = (await rowsOf(m.target)).filter(
        (row) => row.title === 'Push' && row.startAt!.getTime() > later,
      )
      await edit(closed!, { visibility: 'private' })
      await edit(unshared!, { details: [block(false)], detailsSharedChanged: [BLOCK] })
      await edit(noPlace!, { locationVisible: false })
      await changedAndBack(m, field, values)

      await undone(m)

      expect((await sessionAt(push, closed!)).visibility).toBe('private')
      const held = await sessionAt(push, unshared!)
      expect(held.details[0]).toMatchObject({ shared: false })
      expect((await sessionAt(push, noPlace!)).locationVisible).toBe(false)
      const own = await sessionAt(push, next!)
      expect(own).toMatchObject(SHOWN)
      expect(own.details[0]).toMatchObject({ shared: true })
    },
  )

  it('holds a deleted one’s day too while an edited one is kept, but no untouched day', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [row, gone, ...rest] = m.latePush
    await edit(row!, { visibility: 'private' })
    await db.delete(events).where(eq(events.id, gone!.id))

    await undone(m)

    // Nothing says which of the two days the kept one was made for.
    expect((await sessionAt(m.push, row!)).visibility).toBe('private')
    expect((await sessionAt(m.push, gone!)).visibility).toBe('private')
    for (const other of rest) expect((await sessionAt(m.push, other)).visibility).toBe('public')
  })

  it('leaves the day a done one was moved from empty', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [row] = m.latePush
    const moved = shiftedBy(row!, 2 * MS_PER_DAY)
    await edit(row!, { visibility: 'private', status: 'completed', ...moved })

    await undone(m)

    const startsOn = (await rowsOf(m.push)).map((e) => e.startAt!.getTime())
    expect(startsOn).not.toContain(row!.startAt!.getTime())
    expect(await sessionAt(m.push, { ...row!, startAt: new Date(moved.startAt) })).toMatchObject({
      id: row!.id,
      status: 'completed',
      visibility: 'private',
    })
  })

  it('gives a day its own session beside one the merge moved, once moved there', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [row, next] = m.latePush
    const early = (await rowsOf(m.target)).find((event) => event.title === 'Push')!
    await edit(row!, { visibility: 'private' })
    await edit(early, shiftedBy(next!, 0))

    await undone(m)

    const there = await sessionsAt(m.push, next!)
    expect(there.map((event) => event.id === early.id).sort()).toEqual([false, true])
    expect((await sessionAt(m.push, row!)).visibility).toBe('private')
  })

  it('counts a done session for the day it came from, through a merge, a move and a nightly fill', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [row, next, other] = m.latePush
    await edit(row!, { status: 'completed', visibility: 'friends', ...shiftedBy(next!, 0) })
    weeksOn()
    await generateEvents(OWNER)
    await edit(other!, { locationVisible: false })

    await undone(m)

    const there = await sessionsAt(m.push, next!)
    expect(there.map((event) => event.id === row!.id).sort()).toEqual([false, true])
    for (const event of there) expect(event.visibility).toBe('friends')
    expect(await sessionsAt(m.push, row!)).toEqual([])
    expect(await sessionAt(m.push, other!)).toMatchObject({ locationVisible: false })
    // Once more changes nothing.
    const before = await rowsOf(m.push)
    await generateEvents(OWNER)
    expect(await rowsOf(m.push)).toEqual(before)
  })

  it('matches every edited one where a session of the other series was moved onto a later start', async () => {
    const [push, pull] = [await seed('Push', MONDAY), await seed('Pull', TUESDAY)]
    const [taken] = await rowsOf(pull)
    const m = await mergePair(push, pull)
    const onto = shiftedBy(m.latePush.at(-1)!, DAYS_PER_WEEK * MS_PER_DAY)
    await edit(taken!, onto)
    await edit(m.latePush[0]!, { visibility: 'private' })
    await edit(m.latePush[1]!, { visibility: 'friends' })
    weeksOn()
    await generateEvents(OWNER)

    await undone(m)

    const levels = new Map(
      (await rowsOf(m.push)).map((row) => [row.startAt!.toISOString(), row.visibility]),
    )
    const held = [m.latePush[0]!, m.latePush[1]!].map((row) => row.startAt!.toISOString())
    expect([...held, onto.startAt].map((start) => levels.get(start))).toEqual([
      'private',
      'private',
      'private',
    ])
    expect(levels.get(m.latePush[2]!.startAt!.toISOString())).toBe(SHOWN.visibility)
  })

  it('leaves a day already made its own when a session of the other series is moved onto its start', async () => {
    const pull = await seed('Pull', TUESDAY, { ...SHOWN, visibility: 'busy' })
    const [taken] = await rowsOf(pull)
    const m = await mergePair(await seed('Push', MONDAY), pull)
    const [moved, stoodOn, ...rest] = m.latePush
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + MS_PER_HOUR })
    await edit(moved!, shiftedBy(moved!, 2 * MS_PER_DAY))
    await edit(taken!, shiftedBy(stoodOn!, 0))

    await undone(m)

    expect(await sessionAt(m.push, moved!)).toMatchObject({ ...SHOWN, visibility: 'busy' })
    expect(rest.length).toBeGreaterThan(0)
    for (const row of [stoodOn!, ...rest]) {
      expect(await sessionAt(m.push, row)).toMatchObject(SHOWN)
    }
  })

  it('holds no other day to a session made beside a moved one, but to one a person changed', async () => {
    const push = await seed('Push', MONDAY)
    const [taken, ...own] = await rowsOf(push)
    const onto = shiftedBy(own.at(-1)!, DAYS_PER_WEEK * MS_PER_DAY)
    await edit(taken!, { visibility: 'busy', ...onto })
    const m = await mergePair(push, await seed('Pull', TUESDAY))
    const [beside, moved, ...rest] = m.latePush
    expect(beside).toMatchObject({ startAt: new Date(onto.startAt), visibility: 'busy' })
    expect([beside!, moved!].map((row) => row.madeBesideMoved)).toEqual([true, false])
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + MS_PER_HOUR })
    await edit(moved!, shiftedBy(moved!, 2 * MS_PER_DAY))

    await undone(m)

    expect(rest.length).toBeGreaterThan(0)
    for (const row of [moved!, ...rest]) {
      expect(await sessionAt(m.push, row)).toMatchObject(SHOWN)
    }
  })

  it('makes the whole of a held series’ late sessions, so its mark moves on, and only its', async () => {
    const push = await seed('Push', MONDAY)
    const pull = await seed('Pull', TUESDAY)
    const pullMark = await markOf(pull)
    const m = await mergePair(push, pull)
    const through = await markOf(m.target)
    await edit(m.latePush[0]!, { visibility: 'private' })

    expect(await undoSeriesMergeFor(OWNER, { mergeId: m.mergeId })).toHaveProperty('data')

    expect(await markOf(push)).toEqual(through)
    expect(await markOf(pull)).toEqual(pullMark)
    for (const row of m.latePush) await sessionAt(push, row)
  })

  it('takes what was set through the merged series since on those it makes', async () => {
    const set: Sharing = { ...SHOWN, visibility: 'friends', descriptionVisible: false }
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY, set))
    const [row, ...rest] = m.latePush
    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: row!.id,
        fields: { visibility: 'friends', descriptionVisible: false },
      }),
    ).toHaveProperty('data')
    await edit(row!, { visibility: 'private' })

    await undone(m)

    expect(await sessionAt(m.push, row!)).toMatchObject({ ...set, visibility: 'private' })
    for (const other of rest) {
      expect(await sessionAt(m.push, other)).toMatchObject(set)
    }
  })

  it('keeps it for a merge recorded without its events’ sharing', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const [record] = await db.select().from(seriesMerges).where(eq(seriesMerges.id, m.mergeId))
    const sources = record!.sources.map((source) => ({ ...source, sharingBefore: undefined }))
    await db.update(seriesMerges).set({ sources }).where(eq(seriesMerges.id, m.mergeId))
    await edit(m.latePush[0]!, { visibility: 'private' })

    await undone(m)

    expect((await sessionAt(m.push, m.latePush[0]!)).visibility).toBe('private')
  })

  it('holds the day of one a later visit made', async () => {
    const m = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const merged = new Set((await rowsOf(m.target)).map((event) => event.id))
    weeksOn()
    await generateEvents(OWNER)
    const [row, next] = (await rowsOf(m.target)).filter(
      (event) => event.title === 'Push' && !merged.has(event.id),
    )
    await edit(row!, { visibility: 'private' })

    await undone(m)

    expect((await sessionAt(m.push, row!)).visibility).toBe('private')
    expect((await sessionAt(m.push, next!)).visibility).toBe('public')
  })

  it('holds the day again when an earlier merge is undone after it', async () => {
    const first = await mergePair(await seed('Push', MONDAY), await seed('Pull', TUESDAY))
    const legs = await seed('Legs', WEDNESDAY)
    const again = await mergeSeriesFor(OWNER, { seriesIds: [first.target, legs], title: 'All' })
    if (!('data' in again)) throw new Error(JSON.stringify(again))
    const [row, next] = first.latePush
    const [now] = (await rowsOf(again.data.seriesId)).filter(
      (event) => event.startAt!.getTime() === row!.startAt!.getTime(),
    )
    await edit(now!, { visibility: 'private' })

    await undone({ ...first, mergeId: again.data.mergeId })
    expect((await sessionAt(first.target, row!)).visibility).toBe('private')
    await undone(first)

    expect((await sessionAt(first.push, row!)).visibility).toBe('private')
    expect((await sessionAt(first.push, next!)).visibility).toBe('public')
  })

  it('holds a day the later merge made, when both merges are undone', async () => {
    const first = await mergeSeriesFor(OWNER, {
      seriesIds: [await seed('Push', MONDAY), await seed('Pull', TUESDAY)],
      title: 'Gym',
    })
    if (!('data' in first)) throw new Error(JSON.stringify(first))
    const { seriesId, mergeId } = first.data
    weeksOn()
    const [push] = (await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId)))[0]!
      .sources
    const legs = await seed('Legs', WEDNESDAY)
    const m = await mergePair(seriesId, legs)
    const [row, next] = m.latePush
    await edit(row!, { visibility: 'private' })

    await undone(m)
    expect((await sessionAt(seriesId, row!)).visibility).toBe('private')
    await undone({ ...m, mergeId })

    expect((await sessionAt(push!.seriesId, row!)).visibility).toBe('private')
    expect((await sessionAt(push!.seriesId, next!)).visibility).toBe('public')
  })

  it.each<readonly [string, UpdateEventInput]>([
    ['opened up to friends', { visibility: 'friends' }],
    ['renamed', { title: 'Touched' }],
    ['closed', { visibility: 'private' }],
  ])('keeps the earlier merge’s sharing on a day %s in the later one', async (_name, values) => {
    // The merged series is already private, so the edit makes this day no stricter than it.
    const pull = await seed('Pull', TUESDAY, { ...SHOWN, visibility: 'private' })
    const first = await mergePair(await seed('Push', MONDAY), pull)
    weeksOn()
    const m = await mergePair(first.target, await seed('Legs', WEDNESDAY))
    const [row, next] = m.latePush
    await edit(row!, values)
    // The clock stands still once moved: an Undo is never at the instant of its merge.
    vi.advanceTimersByTime(MS_PER_HOUR)

    await undone(m)
    expect((await sessionAt(first.target, row!)).visibility).toBe('private')
    await undone(first)

    expect((await sessionAt(first.push, row!)).visibility).toBe('private')
    expect((await sessionAt(first.push, next!)).visibility).toBe('public')
  })

  it('leaves the other days their own when a source’s mark was older than the merge', async () => {
    const push = await seed('Push', MONDAY)
    const pull = await seed('Pull', TUESDAY)
    const past = new Date(Date.now() - 20 * MS_PER_DAY)
    for (const id of [push, pull]) {
      await db.delete(events).where(eq(events.seriesId, id))
      await db
        .update(eventSeries)
        .set({ generatedThrough: past, startsAt: past })
        .where(eq(eventSeries.id, id))
    }
    const m = await mergePair(push, pull)
    await edit(m.latePush[0]!, { visibility: 'private' })
    await edit(m.latePush[1]!, { locationVisible: false })

    await undone(m)

    expect(await sessionAt(push, m.latePush[0]!)).toMatchObject({
      ...SHOWN,
      visibility: 'private',
    })
    expect(await sessionAt(push, m.latePush[1]!)).toMatchObject({
      ...SHOWN,
      locationVisible: false,
    })
  })
})

// Which of two sessions on one start was there first is stored on the one the
// series made (`madeBesideMoved`), so nothing that happens to either changes it.
describe('Undo where a moved session stands on a late start (cybond-specs#57)', () => {
  type Tweak = (row: EventRow) => Promise<void>
  const read = async ({ id }: EventRow): Promise<EventRow> => {
    const [row] = await db.select().from(events).where(eq(events.id, id))
    return row!
  }
  const thenBack =
    (there: UpdateEventInput, back: (row: EventRow) => UpdateEventInput): Tweak =>
    async (row) => {
      const before = await read(row)
      await edit(row, there)
      hourOn()
      await edit(row, back(before))
    }
  const tweaks: readonly (readonly [string, Tweak])[] = [
    ['left alone', async () => {}],
    ['given a reminder', (row) => edit(row, { remindMinutesBefore: 30 })],
    ['renamed and back', thenBack({ title: 'Legs' }, ({ title }) => ({ title }))],
    ['done and not', thenBack({ status: 'completed' }, () => ({ status: 'pending' }))],
    ['fixed and not', thenBack({ fixed: true }, () => ({ fixed: false }))],
    [
      'shared less and back',
      thenBack({ visibility: 'private' }, () => ({ visibility: 'friends' })),
    ],
    ['fixed', (row) => edit(row, { fixed: true })],
    ['renamed', (row) => edit(row, { title: 'Legs' })],
    ['somewhere else', (row) => edit(row, { location: 'South hall' })],
    ['done', (row) => edit(row, { status: 'completed' })],
    [
      'moved away and back',
      async (row) => {
        const there = await read(row)
        await edit(row, shiftedBy(there, 2 * MS_PER_DAY + MS_PER_HOUR))
        hourOn()
        await edit(row, shiftedBy(there, 0))
      },
    ],
    ['moved away', async (row) => edit(row, shiftedBy(await read(row), 2 * MS_PER_DAY))],
  ]

  function hourOn(): void {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + MS_PER_HOUR })
  }

  /** The level a public series' late start has after Undo, a friends series' session moved there. */
  async function levelAfterUndo(order: 'first' | 'after', tweak: Tweak): Promise<string[]> {
    const pull = await seed('Pull', TUESDAY, { ...SHOWN, visibility: 'friends' })
    const [taken] = await rowsOf(pull)
    const m = await mergePair(await seed('Push', MONDAY), pull)
    const onto = shiftedBy(m.latePush.at(-1)!, DAYS_PER_WEEK * MS_PER_DAY)
    const slot = { ...taken!, startAt: new Date(onto.startAt) }
    if (order === 'first') await edit(taken!, onto)
    weeksOn()
    await generateEvents(OWNER)
    hourOn()
    if (order === 'after') await edit(taken!, onto)
    hourOn()
    await tweak(taken!)
    hourOn()
    await edit(m.latePush[1]!, shiftedBy(m.latePush[1]!, 2 * MS_PER_DAY))
    hourOn()

    await undone(m)
    hourOn()
    await generateEvents(OWNER)
    return (await sessionsAt(m.push, slot)).map((row) => row.visibility)
  }

  it.each(tweaks)('holds the day of one made beside it, once %s', async (_name, tweak) => {
    expect(await levelAfterUndo('first', tweak)).toEqual(['friends'])
  })

  it.each(tweaks)(
    'leaves the day of one there before it its own, once %s',
    async (_name, tweak) => {
      expect(await levelAfterUndo('after', tweak)).toEqual(['public'])
    },
  )

  it('takes a day without the mark for one made beside it', async () => {
    const unmark: Tweak = async () => {
      await db.update(events).set({ madeBesideMoved: null, sharingByHand: null })
    }

    expect(await levelAfterUndo('first', unmark)).toEqual(['friends'])
    expect(await levelAfterUndo('after', unmark)).toEqual(['friends'])
  })
})
