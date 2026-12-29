import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { asc, eq } from 'drizzle-orm'

import { db } from '@/db'
import { checkIns, events, eventSeries, seriesMerges, users } from '@/db/schema'
import { updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { mergeSeriesFor } from '@/server/core/series-merge'

import { resetDatabase } from '../e2e/support/database'

const OWNER = '71850000-0000-4000-8000-000000000001'
const DB_TIMEOUT_MS = 120_000
const HALF_HOUR_MS = 1_800_000
/** A Wednesday. */
const NOW = '2027-03-03T12:00:00Z'
const THU = '2027-03-04'
const FRI = '2027-03-05'
const FIRST_ID = '00000000-0000-4000-8000-00000000000a'
const LAST_ID = 'ffffffff-ffff-4fff-bfff-fffffffffffa'

type Level = 'private' | 'busy' | 'friends' | 'public'
type Row = typeof events.$inferSelect

const clock = (iso: string): void => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso) })
}

const rows = (): Promise<Row[]> =>
  db.select().from(events).where(eq(events.userId, OWNER)).orderBy(asc(events.startAt))

const dayOf = (row: Row): string => row.startAt!.toISOString().slice(0, 10)

async function weekly(
  title: string,
  weekdays: number[],
  startMinutes: number,
  visibility: Level = 'public',
): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays,
    startMinutes,
    durationMin: 30,
    timeZone: 'UTC',
    visibility,
  })
  if (!('data' in created)) throw new Error(JSON.stringify(created))
  return created.data!.id
}

/** The one session a series has on a day. */
async function sessionOf(seriesId: string, day: string): Promise<Row> {
  const found = (await rows()).filter((row) => row.seriesId === seriesId && dayOf(row) === day)
  if (found.length !== 1) throw new Error(`${found.length} sessions on ${day}`)
  return found[0]!
}

async function change(id: string, values: Record<string, unknown>): Promise<void> {
  expect(await updateEventFor(OWNER, { id, ...values })).not.toHaveProperty('error')
}

const moveTo = (id: string, iso: string): Promise<void> =>
  change(id, {
    startAt: new Date(iso).toISOString(),
    endAt: new Date(new Date(iso).getTime() + HALF_HOUR_MS).toISOString(),
  })

async function done(id: string): Promise<void> {
  await db
    .insert(checkIns)
    .values({ userId: OWNER, eventId: id, occurredAt: new Date(), results: [] })
  await db.update(events).set({ status: 'completed' }).where(eq(events.id, id))
}

async function merge(target: string, source: string): Promise<string> {
  const merged = await mergeSeriesFor(OWNER, { seriesIds: [target, source], title: 'Both' })
  if (!('data' in merged)) throw new Error(JSON.stringify(merged))
  return merged.data!.seriesId
}

async function save(id: string, values: Record<string, unknown>): Promise<void> {
  expect(await updateSeriesFor(OWNER, { id, ...values })).not.toHaveProperty('error')
}

/** The levels of the sessions one series still has to come on a day. */
async function toCome(seriesId: string, day: string): Promise<Level[]> {
  return (await rows())
    .filter((r) => r.seriesId === seriesId && dayOf(r) === day && r.status === 'pending')
    .map((r) => r.visibility as Level)
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-family@example.test', name: 'M', username: 'pg-family' })
}, DB_TIMEOUT_MS)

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

describe('two sessions at one start', () => {
  it.each([
    ['first', FIRST_ID, LAST_ID],
    ['last', LAST_ID, FIRST_ID],
  ])(
    'give a rebuilt day the same details when the changed one sorts %s',
    async (_name, changed, plain) => {
      const created = await createSeriesFor(OWNER, {
        title: 'Stretch',
        freq: 'daily',
        startMinutes: 540,
        durationMin: 30,
        timeZone: 'UTC',
        slots: [{ slot: 1, startMinutes: 1080, durationMin: 30 }],
        visibility: 'public',
      })
      if (!('data' in created)) throw new Error(JSON.stringify(created))
      const { id } = created.data!
      const evening = (await rows()).find(
        (row) => dayOf(row) === FRI && row.startAt!.getUTCHours() === 18,
      )!
      await db.delete(events).where(eq(events.id, evening.id))
      await db.insert(events).values([
        { ...evening, id: changed, visibility: 'private' },
        { ...evening, id: plain },
      ])

      const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
      await save(id, {
        durationMin: 45,
        expectedSlots: series!.slots,
        slots: [{ slot: 1, startMinutes: 1080, durationMin: 45 }],
      })

      const levels = await toCome(id, FRI)
      expect(levels.length).toBeGreaterThan(1)
      expect(new Set(levels)).toEqual(new Set(['private']))
    },
    DB_TIMEOUT_MS,
  )
})

describe('a series with another merged into it', () => {
  it(
    'plans a day with the details set on a session of the other series',
    async () => {
      const target = await weekly('Swim', [1, 3, 5], 1080)
      const source = await weekly('Laps', [5], 600)
      const session = await sessionOf(source, FRI)
      await change(session.id, { visibility: 'private' })
      await done(session.id)
      const id = await merge(target, source)

      await save(id, { durationMin: 45 })

      const levels = await toCome(id, FRI)
      expect(levels.length).toBeGreaterThan(0)
      expect(new Set(levels)).toEqual(new Set(['private']))
    },
    DB_TIMEOUT_MS,
  )

  it(
    'counts one that was moved to the day',
    async () => {
      const target = await weekly('Swim', [1, 4], 1080)
      const source = await weekly('Laps', [5], 600)
      const session = await sessionOf(source, FRI)
      await change(session.id, { visibility: 'private' })
      await moveTo(session.id, `${THU}T10:00:00Z`)
      await done(session.id)
      const id = await merge(target, source)

      await save(id, { durationMin: 45 })

      expect(await toCome(id, THU)).toEqual(['private'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'counts one of a series merged earlier into the merged one',
    async () => {
      const target = await weekly('Swim', [1, 5], 1080)
      const middle = await weekly('Laps', [2], 600)
      const inner = await weekly('Drills', [5], 660)
      const session = await sessionOf(inner, FRI)
      await change(session.id, { visibility: 'friends' })
      await done(session.id)
      const id = await merge(target, await merge(middle, inner))

      await save(id, { durationMin: 45 })

      const levels = await toCome(id, FRI)
      expect(levels.length).toBeGreaterThan(0)
      expect(new Set(levels)).toEqual(new Set(['friends']))
    },
    DB_TIMEOUT_MS,
  )

  it(
    'takes nothing from one that has the details of its own series',
    async () => {
      const target = await weekly('Swim', [1, 5], 1080)
      const source = await weekly('Laps', [5], 600)
      await done((await sessionOf(source, FRI)).id)
      const id = await merge(target, source)
      const before = await toCome(id, FRI)

      await save(id, { durationMin: 45 })

      expect(await toCome(id, FRI)).toEqual(before)
      expect(new Set(before)).toEqual(new Set(['public']))
    },
    DB_TIMEOUT_MS,
  )

  it(
    'keeps them through a save of who sees the series',
    async () => {
      const target = await weekly('Swim', [1, 3, 5], 1080)
      const source = await weekly('Laps', [5], 600)
      const session = await sessionOf(source, FRI)
      await change(session.id, { visibility: 'private' })
      await done(session.id)
      const id = await merge(target, source)

      await save(id, { visibility: 'friends' })

      expect(await toCome(id, FRI)).toEqual(['friends'])
      expect((await rows()).find((row) => row.id === session.id)!.visibility).toBe('private')
    },
    DB_TIMEOUT_MS,
  )
})

/** From the most open to the strictest. */
const LEVELS: readonly Level[] = ['public', 'friends', 'busy', 'private']
const strictness = (level: string): number => LEVELS.indexOf(level as Level)
const FAMILIES = 60
/** Thursday to the Wednesday after it. */
const DAYS = 7
const DAY_MS = 86_400_000
const START_TIMES = [540, 600, 660, 1080]
const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6]

/** The same rolls for the same seed (mulberry32). */
function dice(seedNumber: number) {
  let state = Math.imul(seedNumber + 1, 0x9e3779b9)
  const below = (limit: number): number => {
    state = (state + 0x9e3779b9) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * limit)
  }
  return { below, pick: <T>(items: readonly T[]): T => items[below(items.length)]! }
}

describe('families of merged series, at random', () => {
  it(
    'plans each day with the details set by hand on that day',
    async () => {
      let heededOwn = 0
      let heededMerged = 0
      const wrong: string[] = []
      for (let seed = 0; seed < FAMILIES; seed += 1) {
        const { below, pick } = dice(seed)
        await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
        await db.delete(events).where(eq(events.userId, OWNER))
        await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
        await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))

        const levelOf = new Map<string, Level>()
        // A merge takes no two series that start at one time of a weekday.
        const free = [...START_TIMES]
        const some = (): number[] => WEEKDAYS.filter(() => below(2) === 0)
        const add = async (title: string): Promise<string> => {
          const weekdays = some()
          const level = pick(['public', 'public', 'friends'] as const)
          const id = await weekly(
            title,
            weekdays.length > 0 ? weekdays : [5],
            free.splice(below(free.length), 1)[0]!,
            level,
          )
          levelOf.set(id, level)
          return id
        }
        /** The sessions given a level by hand that their own series doesn't have. */
        const byHand = new Set<string>()
        const touch = async (seriesId: string, times: number): Promise<void> => {
          for (let step = 0; step < times; step += 1) {
            const week = (await rows()).filter(
              (row) =>
                row.seriesId === seriesId &&
                row.status === 'pending' &&
                row.startAt!.getTime() < Date.parse(`${THU}T00:00:00Z`) + DAYS * DAY_MS,
            )
            if (week.length === 0) return
            const { id } = pick(week)
            const roll = below(4)
            if (roll > 0) {
              const level = pick(LEVELS)
              await change(id, { visibility: level })
              if (strictness(level) > strictness(levelOf.get(seriesId)!)) byHand.add(id)
              else byHand.delete(id)
            }
            if (roll < 2) {
              const day = new Date(Date.parse(`${THU}T00:00:00Z`) + below(DAYS) * DAY_MS)
              const at = new Date(day.getTime() + pick(START_TIMES) * 60_000)
              await moveTo(id, at.toISOString())
            }
            if (below(2) === 0) await done(id)
          }
        }

        const target = await add('Swim')
        await touch(target, below(3))
        const sources = 1 + below(3)
        let id = target
        let middle: string | null = null
        for (let number = 0; number < sources; number += 1) {
          const source = await add(`Laps ${number}`)
          await touch(source, 1 + below(3))
          // Some go in through another series, merged earlier.
          if (middle === null && number + 1 < sources && below(2) === 0) middle = source
          else {
            id = await merge(id, middle === null ? source : await merge(middle, source))
            middle = null
          }
        }

        const before = await rows()
        const stood = new Set(before.map((row) => row.id))
        await save(id, { durationMin: 45 })

        const planned = (await rows()).filter((row) => row.seriesId === id && !stood.has(row.id))
        for (const row of planned) {
          for (const old of before) {
            if (!byHand.has(old.id) || dayOf(old) !== dayOf(row)) continue
            // The series' own session at another time stays as it is and counts for that one.
            const own = old.seriesId === id
            const counts =
              !own ||
              old.seriesSlot === row.seriesSlot ||
              old.startAt!.getTime() === row.startAt!.getTime()
            if (!counts) continue
            if (own) heededOwn += 1
            else heededMerged += 1
            if (strictness(row.visibility) < strictness(old.visibility)) {
              wrong.push(`${seed} ${dayOf(row)} ${own ? 'own' : 'merged'}`)
            }
          }
        }
      }
      expect(wrong).toEqual([])
      expect(heededOwn).toBeGreaterThan(FAMILIES / 4)
      expect(heededMerged).toBeGreaterThan(FAMILIES / 4)
    },
    DB_TIMEOUT_MS * 4,
  )
})
