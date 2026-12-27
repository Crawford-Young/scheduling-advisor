import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A session a person moved and then did stands for the day it was planned on, against
// a real Postgres (docs/agents/series-and-habits.md, "A moved session that was done"): no later fill
// of its series puts a second one there, whichever write does the filling.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events, eventSeries, seriesMerges, users } from '@/db/schema'
import { updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { mergeSeriesFor, undoSeriesMergeFor } from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '71830000-0000-4000-8000-000000000001'
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const DB_TIMEOUT_MS = 60_000
const RANDOM_TIMEOUT_MS = 600_000
const SEEDS = 60
const STEPS = 7
const TWICE_SEEDS = 40
const NEAR_DAYS = 4
const MON_WED_FRI = [1, 3, 5]
/** A Wednesday: Monday's session is over, today's 18:00 one and Friday's are ahead. */
const NOW = '2027-03-03T12:00:00Z'
const WED = '2027-03-03'
const THU = '2027-03-04'
const FRI = '2027-03-05'
const SAT = '2027-03-06'
const NEXT_SUN = '2027-03-07'
const NEXT_MON = '2027-03-08'
const NEXT_FRI = '2027-03-12'

type Row = typeof events.$inferSelect

function clock(iso: string | number): void {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso) })
}

function dayOf(at: Date | null): string {
  return at!.toISOString().slice(0, 10)
}

/** The day a session was planned on, wherever it stands now. */
function plannedDay({ movedFromAt, startAt }: Row): string {
  return dayOf(movedFromAt ?? startAt)
}

async function rows(): Promise<Row[]> {
  return db.select().from(events).where(eq(events.userId, OWNER)).orderBy(asc(events.startAt))
}

async function standingFor(day: string): Promise<Row[]> {
  return (await rows()).filter((row) => plannedDay(row) === day)
}

async function seed(title = 'Swim', weekdays = MON_WED_FRI, startMinutes = 1080): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays,
    startMinutes,
    durationMin: 30,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error(JSON.stringify(created))
  return created.data.id
}

/** A daily series at 09:00 and, on the same days, at 18:00. */
async function seedTwice(visibility?: 'public'): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Stretch',
    freq: 'daily',
    startMinutes: 540,
    durationMin: 30,
    timeZone: 'UTC',
    slots: [{ slot: 1, startMinutes: 1080, durationMin: 30 }],
    ...(visibility !== undefined && { visibility }),
  })
  if (!('data' in created)) throw new Error(JSON.stringify(created))
  return created.data.id
}

/** Saves a new time for the evening session of `seedTwice`'s series. */
async function saveEvening(id: string, startMinutes: number): Promise<void> {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  const saved = await updateSeriesFor(OWNER, {
    id,
    expectedSlots: series!.slots,
    slots: [{ slot: 1, startMinutes, durationMin: 30 }],
  })
  expect(saved).toHaveProperty('data')
}

async function sessionOn(day: string): Promise<Row> {
  const found = (await rows()).filter(({ startAt }) => dayOf(startAt) === day)
  expect(found).toHaveLength(1)
  return found[0]!
}

function span(start: number): { readonly startAt: string; readonly endAt: string } {
  return {
    startAt: new Date(start).toISOString(),
    endAt: new Date(start + HOUR_MS / 2).toISOString(),
  }
}

/** That hour of a day, in UTC. */
function at(day: string, hour: number): number {
  return Date.parse(`${day}T00:00:00Z`) + hour * HOUR_MS
}

async function move({ id }: Row, to: string): Promise<void> {
  const result = await updateEventFor(OWNER, { id, ...span(Date.parse(to)) })
  expect(result).toHaveProperty('data')
}

async function done({ id }: Row): Promise<void> {
  await db
    .insert(checkIns)
    .values({ userId: OWNER, eventId: id, occurredAt: new Date(), results: [] })
  await db.update(events).set({ status: 'completed' }).where(eq(events.id, id))
}

/** Every write that fills a series' days, each changing its time or running the sweep. */
const FILLS = {
  'the series form': async (id: string): Promise<unknown> =>
    updateSeriesFor(OWNER, { id, startMinutes: 1140 }),
  'the series form, at the same time': async (id: string): Promise<unknown> =>
    updateSeriesFor(OWNER, { id, durationMin: 45 }),
  'All in series': async (): Promise<unknown> => {
    const { id, startAt } = await sessionOn(NEXT_FRI)
    return updateSeriesOccurrencesFor(OWNER, {
      eventId: id,
      fields: {},
      ...span(startAt!.getTime() + HOUR_MS),
    })
  },
  'Every Friday': async (): Promise<unknown> => {
    const { id, startAt } = await sessionOn(NEXT_FRI)
    return updateSeriesDayFor(OWNER, { eventId: id, ...span(startAt!.getTime() + HOUR_MS) })
  },
  'the nightly fill': async (id: string): Promise<unknown> => {
    await db.update(eventSeries).set({ generatedThrough: null }).where(eq(eventSeries.id, id))
    return { data: await generateEvents(OWNER) }
  },
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-moved-day@example.test', name: 'M', username: 'pg-moved-day' })
})

beforeEach(async () => {
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  clock(NOW)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('a session moved and then done', () => {
  describe.each(Object.entries(FILLS))('then %s', (_name, fill) => {
    it.each([
      ['earlier, now over', `${WED}T10:00:00Z`],
      ['earlier, still ahead', `${THU}T09:00:00Z`],
      ['later', `${SAT}T09:00:00Z`],
      ['onto another session’s day', '2027-03-08T09:00:00Z'],
      ['within its day', `${FRI}T07:00:00Z`],
    ])(
      'leaves its planned day to it: %s',
      async (_where, to) => {
        const id = await seed()
        const friday = await sessionOn(FRI)
        await move(friday, to)
        await done(friday)
        expect(await fill(id)).toHaveProperty('data')
        expect((await standingFor(FRI)).map((row) => row.id)).toEqual([friday.id])
        // Every other planned day still has its own.
        for (const day of [WED, '2027-03-08', '2027-03-10', NEXT_FRI]) {
          expect(await standingFor(day), day).toHaveLength(1)
        }
      },
      DB_TIMEOUT_MS,
    )
  })

  it(
    'still gives a weekday the rule moves to its own session',
    async () => {
      const id = await seed()
      const friday = await sessionOn(FRI)
      await move(friday, `${WED}T10:00:00Z`)
      await done(friday)
      const saved = await updateSeriesFor(OWNER, { id, weekdays: [1, 3, 6] })
      expect(saved).toHaveProperty('data')
      expect(await standingFor(SAT)).toHaveLength(1)
    },
    DB_TIMEOUT_MS,
  )

  it.each([
    ['before the merge', true],
    ['after the merge', false],
  ])(
    'keeps its day through a merge and its Undo, moved %s',
    async (_when, before) => {
      const target = await seed('Swim', [1])
      const source = await seed('Row', [5])
      const friday = await sessionOn(FRI)
      const go = async (): Promise<void> => {
        await move(friday, `${WED}T10:00:00Z`)
        await done(friday)
      }
      if (before) await go()
      const merged = await mergeSeriesFor(OWNER, { seriesIds: [target, source], title: 'Both' })
      if (!('data' in merged)) throw new Error(JSON.stringify(merged))
      if (!before) await go()
      await generateEvents(OWNER)
      expect((await standingFor(FRI)).map((row) => row.id)).toEqual([friday.id])
      expect(await undoSeriesMergeFor(OWNER, { mergeId: merged.data.mergeId })).toHaveProperty(
        'data',
      )
      await generateEvents(OWNER)
      expect((await standingFor(FRI)).map((row) => row.id)).toEqual([friday.id])
      expect(await standingFor(NEXT_FRI)).toHaveLength(1)
    },
    DB_TIMEOUT_MS,
  )

  it.each([
    ['before the merge', true],
    ['after the merge', false],
  ])(
    'keeps its day when the merged series is saved, moved %s',
    async (_when, before) => {
      const target = await seed('Swim', [1])
      const source = await seed('Row', [5])
      const friday = await sessionOn(FRI)
      const go = async (): Promise<void> => {
        await move(friday, `${WED}T10:00:00Z`)
        await done(friday)
      }
      if (before) await go()
      const merged = await mergeSeriesFor(OWNER, { seriesIds: [target, source], title: 'Both' })
      if (!('data' in merged)) throw new Error(JSON.stringify(merged))
      if (!before) await go()
      const changed = await updateSeriesFor(OWNER, { id: merged.data.seriesId, durationMin: 45 })
      expect(changed).toHaveProperty('data')
      expect((await standingFor(FRI)).map((row) => row.id)).toEqual([friday.id])
      expect(await standingFor(NEXT_FRI)).toHaveLength(1)
    },
    DB_TIMEOUT_MS,
  )

  it.each([
    ['within its day', `${FRI}T07:00:00Z`],
    ['earlier, still ahead', `${THU}T09:00:00Z`],
  ])(
    'keeps its day when "All in series" is saved from the session itself: %s',
    async (_where, to) => {
      await seed()
      const friday = await sessionOn(FRI)
      await move(friday, to)
      await done(friday)
      const saved = await updateSeriesOccurrencesFor(OWNER, {
        eventId: friday.id,
        fields: { title: 'Laps' },
      })
      expect(saved).toHaveProperty('data')
      await db.update(eventSeries).set({ generatedThrough: null })
      await generateEvents(OWNER)
      const next = await sessionOn(NEXT_FRI)
      const again = await updateSeriesOccurrencesFor(OWNER, {
        eventId: next.id,
        fields: {},
        ...span(next.startAt!.getTime() + HOUR_MS),
      })
      expect(again).toHaveProperty('data')
      expect((await standingFor(FRI)).map((row) => row.id)).toEqual([friday.id])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'keeps its day when "All in series" gives every session a new time from the session itself',
    async () => {
      const id = await seed()
      const friday = await sessionOn(FRI)
      await move(friday, `${FRI}T07:00:00Z`)
      await done(friday)
      const saved = await updateSeriesOccurrencesFor(OWNER, {
        eventId: friday.id,
        fields: {},
        ...span(Date.parse(`${FRI}T08:00:00Z`)),
      })
      expect(saved).toHaveProperty('data')
      expect(await updateSeriesFor(OWNER, { id, startMinutes: 1200 })).toHaveProperty('data')
      expect((await standingFor(FRI)).map((row) => row.id)).toEqual([friday.id])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'leaves the day it was done on its own session, even at the very same start',
    async () => {
      const id = await seed()
      const friday = await sessionOn(FRI)
      await move(friday, `${NEXT_MON}T18:00:00Z`)
      await done(friday)
      expect(await updateSeriesFor(OWNER, { id, durationMin: 45 })).toHaveProperty('data')
      expect((await standingFor(FRI)).map((row) => row.id)).toEqual([friday.id])
      expect(await standingFor(NEXT_MON)).toHaveLength(1)
    },
    DB_TIMEOUT_MS,
  )

  it(
    'keeps both times of a day apart when another day’s session was moved onto it',
    async () => {
      const id = await seedTwice()
      const all = await rows()
      const evening = (day: string): Row =>
        all.find(({ startAt }) => startAt!.toISOString() === `${day}T18:00:00.000Z`)!
      const friday = evening(FRI)
      await move(friday, `${THU}T18:00:00Z`)
      await done(friday)
      await move(evening(SAT), `${FRI}T20:00:00Z`)
      await saveEvening(id, 1140)
      const left = (await rows()).filter(({ startAt }) => dayOf(startAt) === FRI)
      expect(left.map(({ seriesSlot }) => seriesSlot)).toEqual([0])
      expect(await standingFor(FRI)).toHaveLength(2)
      expect(await standingFor(SAT)).toHaveLength(2)
    },
    DB_TIMEOUT_MS,
  )
})

describe('a session moved onto another day with its details changed', () => {
  const MORNING = '2027-03-03T07:00:00Z'
  const NOON = '2027-03-03T12:00:00Z'

  /** The step a person takes in the edit form: a new time, and who can see it. */
  async function moveAs(day: string, to: string, visibility?: 'private'): Promise<Row> {
    const row = (await rows()).find(
      ({ startAt }) => startAt!.toISOString() === new Date(`${day}Z`).toISOString(),
    )!
    const result = await updateEventFor(OWNER, {
      id: row.id,
      ...span(Date.parse(`${to}Z`)),
      ...(visibility !== undefined && { visibility }),
    })
    expect(result).toHaveProperty('data')
    return row
  }

  /** Saves the series with its first session at 18:00, and the given second one. */
  async function saveAtSix(id: string, second?: number): Promise<void> {
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    const saved = await updateSeriesFor(OWNER, {
      id,
      expectedSlots: series!.slots,
      startMinutes: 1080,
      slots: second === undefined ? [] : [{ slot: 1, startMinutes: second, durationMin: 30 }],
    })
    expect(saved).toHaveProperty('data')
  }

  async function levelAt(start: string): Promise<string[]> {
    const at = new Date(`${start}Z`).getTime()
    return (await rows())
      .filter(({ startAt }) => startAt!.getTime() === at)
      .map(({ visibility }) => visibility)
  }

  let id = ''
  beforeEach(async () => {
    clock(MORNING)
    id = await seedTwice('public')
  })

  it.each([
    ['one time is left', undefined, [`${THU}T18:00:00`]],
    ['both times move', 1200, [`${THU}T18:00:00`, `${THU}T20:00:00`]],
  ])(
    'gives its new day’s sessions what was set on it when %s',
    async (_name, second, starts) => {
      await done(await moveAs(`${FRI}T18:00:00`, `${THU}T19:00:00`, 'private'))
      await saveAtSix(id, second)
      for (const start of starts) expect(await levelAt(start)).toEqual(['private'])
      expect(await levelAt(`${SAT}T18:00:00`)).toEqual(['public'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'does so for one done earlier today',
    async () => {
      await done(await moveAs(`${FRI}T18:00:00`, `${WED}T10:00:00`, 'private'))
      clock(NOON)
      await saveAtSix(id)
      expect(await levelAt(`${WED}T18:00:00`)).toEqual(['private'])
      expect(await levelAt(`${THU}T18:00:00`)).toEqual(['public'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'changes nothing on that day when only its time was changed',
    async () => {
      await done(await moveAs(`${FRI}T18:00:00`, `${THU}T19:00:00`))
      await saveAtSix(id)
      expect(await levelAt(`${THU}T18:00:00`)).toEqual(['public'])
    },
    DB_TIMEOUT_MS,
  )

  // Three runs of the random walk, kept as they were found.
  it(
    'does so beside another session done on its own day',
    async () => {
      await done(await moveAs(`${FRI}T18:00:00`, `${WED}T19:00:00`, 'private'))
      await done((await rows()).find(({ startAt }) => startAt!.getTime() === at(THU, 18))!)
      await saveAtSix(id)
      expect(await levelAt(`${WED}T18:00:00`)).toEqual(['private'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'does so for a Fixed one, beside another moved session',
    async () => {
      const moved = await moveAs(`${WED}T18:00:00`, `${FRI}T19:00:00`, 'private')
      await done(moved)
      await db.update(events).set({ fixed: true }).where(eq(events.id, moved.id))
      await done(await moveAs(`${THU}T18:00:00`, `${SAT}T11:00:00`))
      await saveAtSix(id)
      expect(await levelAt(`${FRI}T18:00:00`)).toEqual(['private'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'does so for one at the start of the day’s own session',
    async () => {
      const own = (await rows()).find(({ startAt }) => startAt!.getTime() === at(SAT, 9))!
      await moveAs(`${FRI}T18:00:00`, `${FRI}T09:00:00`, 'private')
      await moveAs(`${THU}T18:00:00`, `${NEXT_SUN}T11:00:00`, 'private')
      await done(await moveAs(`${NEXT_SUN}T18:00:00`, `${SAT}T09:00:00`, 'private'))
      const saved = await updateEventFor(OWNER, { id: own.id, ...span(at(SAT, 9)) })
      expect(saved).toHaveProperty('data')
      await saveAtSix(id)
      expect(await levelAt(`${SAT}T18:00:00`)).toEqual(['private'])
    },
    DB_TIMEOUT_MS,
  )
})

describe('a Fixed session still to come', () => {
  it(
    'leaves its own day open once it was made all-day on another',
    async () => {
      const id = await seed()
      const friday = await sessionOn(FRI)
      const moved = await updateEventFor(OWNER, {
        id: friday.id,
        fixed: true,
        allDay: true,
        startAt: `${SAT}T00:00:00.000Z`,
        endAt: `${NEXT_SUN}T00:00:00.000Z`,
      })
      expect(moved).toHaveProperty('data')
      expect(await updateSeriesFor(OWNER, { id, startMinutes: 1140 })).toHaveProperty('data')
      const standing = await rows()
      expect(standing.some((row) => row.id === friday.id)).toBe(true)
      expect(standing.filter(({ startAt }) => dayOf(startAt) === FRI)).toHaveLength(1)
    },
    DB_TIMEOUT_MS,
  )
})

interface Dice {
  readonly below: (limit: number) => number
  readonly pick: <T>(items: readonly T[]) => T
}

function dice(seedNumber: number): Dice {
  let state = Math.imul(seedNumber + 1, 0x9e3779b9)
  const below = (limit: number): number => {
    state = (state + 0x9e3779b9) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * limit)
  }
  return { below, pick: (items) => items[below(items.length)]! }
}

const ACTS = ['move', 'move', 'move', 'form', 'all', 'day', 'sweep', 'later', 'merge'] as const
const TWICE_ACTS = ['done', 'done', 'move', 'morning', 'evening', 'sweep', 'later'] as const
const UNSAVED_ACTS = ['move', 'sweep', 'later', 'merge'] as const

describe('any order of moves, check-ins and saves', () => {
  it(
    'never fills a day twice for one session, nor leaves a planned day empty',
    async () => {
      const failures: string[] = []
      let moves = 0
      let saves = 0
      let undos = 0
      for (let number = 0; number < SEEDS; number += 1) {
        const { below, pick } = dice(number)
        await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
        await db.delete(events).where(eq(events.userId, OWNER))
        await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
        await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
        clock(NOW)
        let id = await seed()
        let mergeId: string | undefined
        let undoneNow = false
        const trail: string[] = []
        for (let step = 0; step < STEPS; step += 1) {
          const now = Date.now()
          const near = (await rows()).filter(
            ({ startAt, status }) =>
              status === 'pending' &&
              startAt!.getTime() > now &&
              startAt!.getTime() < now + 14 * DAY_MS,
          )
          // A saved merged series can't be undone, so half the walks leave it unsaved.
          const unsaved = mergeId !== undefined && number % 2 === 1
          const act = pick(unsaved ? UNSAVED_ACTS : ACTS)
          trail.push(act)
          if (act === 'move') {
            const row = pick(near)
            // Its own time of day, apart from every rule time, so no two starts coincide.
            const to = Math.floor(now / DAY_MS) * DAY_MS + below(12) * DAY_MS
            await move(row, new Date(to + 7 * HOUR_MS + below(180) * 60_000).toISOString())
            await done(row)
            moves += 1
          } else if (act === 'form') {
            const startMinutes = 1080 + below(5) * 30
            expect(await updateSeriesFor(OWNER, { id, startMinutes })).toHaveProperty('data')
          } else if (act === 'all' || act === 'day') {
            const row = pick(near.filter(({ movedFromAt }) => movedFromAt === null))
            const start = Math.floor(row.startAt!.getTime() / DAY_MS) * DAY_MS
            const at = span(start + (18 + below(5)) * HOUR_MS)
            const saved =
              act === 'all'
                ? await updateSeriesOccurrencesFor(OWNER, { eventId: row.id, fields: {}, ...at })
                : await updateSeriesDayFor(OWNER, { eventId: row.id, ...at })
            expect(saved).toHaveProperty('data')
          } else if (act === 'sweep') {
            await db.update(eventSeries).set({ generatedThrough: null })
            await generateEvents(OWNER)
          } else if (act === 'later') {
            clock(now + (1 + below(3)) * DAY_MS)
            await generateEvents(OWNER)
          } else if (mergeId === undefined) {
            const other = await seed('Row', [2])
            const merged = await mergeSeriesFor(OWNER, { seriesIds: [id, other], title: 'Both' })
            if (!('data' in merged)) throw new Error(JSON.stringify(merged))
            mergeId = merged.data.mergeId
            id = merged.data.seriesId
          } else {
            // A refused Undo changes nothing, so the walk goes on.
            const undone = await undoSeriesMergeFor(OWNER, { mergeId })
            if ('data' in undone) {
              undos += 1
              undoneNow = true
            }
          }
          saves += act === 'move' ? 0 : 1
          const after = await rows()
          const what = `seed ${number}: ${trail.join(' ')}`
          const byDay = Map.groupBy(after, plannedDay)
          for (const [day, on] of byDay) {
            if (on.length > 1) failures.push(`${what}: ${day} filled ${on.length} times`)
          }
          for (let ahead = 1; ahead < 28; ahead += 1) {
            const day = new Date(Date.now() + ahead * DAY_MS)
            if (!MON_WED_FRI.includes(day.getUTCDay())) continue
            if (!byDay.has(dayOf(day))) failures.push(`${what}: ${dayOf(day)} left empty`)
          }
          if (undoneNow) break
        }
      }
      expect(failures.slice(0, 12)).toEqual([])
      expect(moves).toBeGreaterThan(SEEDS)
      expect(saves).toBeGreaterThan(SEEDS)
      expect(undos).toBeGreaterThan(0)
    },
    RANDOM_TIMEOUT_MS,
  )

  it(
    'keeps both times of every day, with sessions moved onto each other’s starts',
    async () => {
      const failures: string[] = []
      let finished = 0
      let saves = 0
      for (let number = 0; number < TWICE_SEEDS; number += 1) {
        const { below, pick } = dice(1000 + number)
        await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
        await db.delete(events).where(eq(events.userId, OWNER))
        await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
        clock(NOW)
        const id = await seedTwice()
        const trail: string[] = []
        for (let step = 0; step < STEPS; step += 1) {
          const now = Date.now()
          const near = (await rows()).filter(
            ({ startAt, status }) =>
              status === 'pending' &&
              startAt!.getTime() > now &&
              startAt!.getTime() < now + NEAR_DAYS * DAY_MS,
          )
          const act = pick(TWICE_ACTS)
          trail.push(act)
          if (act === 'done' || act === 'move') {
            const row = pick(near)
            // Onto another session's very start, or a little after it.
            const to = pick(near).startAt!.getTime() + below(2) * 2 * HOUR_MS
            await move(row, new Date(to).toISOString())
            if (act === 'done') {
              await done(row)
              finished += 1
            }
          } else if (act === 'morning') {
            const fields = { startMinutes: 510 + below(3) * 30, durationMin: 30 + below(3) * 5 }
            expect(await updateSeriesFor(OWNER, { id, ...fields })).toHaveProperty('data')
          } else if (act === 'evening') {
            await saveEvening(id, 1050 + below(3) * 30)
          } else {
            if (act === 'later') clock(now + (1 + below(2)) * DAY_MS)
            else await db.update(eventSeries).set({ generatedThrough: null })
            await generateEvents(OWNER)
          }
          saves += act === 'morning' || act === 'evening' ? 1 : 0
          const byDay = Map.groupBy(await rows(), plannedDay)
          const what = `seed ${number}: ${trail.join(' ')}`
          for (const [day, on] of byDay) {
            // One moved but not done gives its day back to a save, so it doesn't count here.
            const held = on.filter((row) => row.status === 'completed' || row.movedFromAt === null)
            if (held.length > 2) failures.push(`${what}: ${day} filled ${held.length} times`)
          }
          for (let ahead = 1; ahead < 28; ahead += 1) {
            const day = dayOf(new Date(Date.now() + ahead * DAY_MS))
            const on = byDay.get(day)?.length ?? 0
            if (on < 2) failures.push(`${what}: ${day} has ${on}`)
          }
        }
      }
      expect(failures.slice(0, 12)).toEqual([])
      expect(finished).toBeGreaterThan(TWICE_SEEDS)
      expect(saves).toBeGreaterThan(TWICE_SEEDS)
    },
    RANDOM_TIMEOUT_MS,
  )
})
