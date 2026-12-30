import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// "Every <Weekday>" reaches the upcoming sessions of that weekday alone, against a real
// Postgres (docs/agents/series-and-habits.md, "One weekday's rebuild"). Every other
// weekday's rows are compared whole, ids included, before and after the save.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events, eventSeries, users } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '71850000-0000-4000-8000-000000000001'
const MINUTE_MS = 60_000
const DB_TIMEOUT_MS = 60_000
const WEEKDAYS = [1, 2, 3, 4, 5]
const FRIDAY = 5
const EVENING = 1080
/** A Wednesday, before that day's session. */
const NOW = '2027-03-03T12:00:00Z'
const WED = '2027-03-03'
const THU = '2027-03-04'
const FRI = '2027-03-05'
const SAT = '2027-03-06'
const MON = '2027-03-08'
const TUE = '2027-03-09'
const NEXT_WED = '2027-03-10'
const NEXT_THU = '2027-03-11'
const NEXT_FRI = '2027-03-12'
const NEXT_SAT = '2027-03-13'
const LATER_MON = '2027-03-15'
const LATER_TUE = '2027-03-16'
const LATER_FRI = '2027-03-19'

type Row = typeof events.$inferSelect

function dayOf(at: Date | null): string {
  return at!.toISOString().slice(0, 10)
}

function span(day: string, time: string, minutes = 30): { startAt: string; endAt: string } {
  const start = Date.parse(`${day}T${time}:00Z`)
  return {
    startAt: new Date(start).toISOString(),
    endAt: new Date(start + minutes * MINUTE_MS).toISOString(),
  }
}

function plan(holdSec: number): DetailBlock[] {
  const dose = { kind: 'hold', holds: 3, holdSec } as const
  const items = [{ id: 'plank', name: 'Plank', dose, cues: ['Brace'] }]
  const routes = [{ id: 'main', name: 'Main', items }]
  return [{ id: 'ex', kind: 'exercise', shared: false, plan: { routes } }]
}

async function rows(): Promise<Row[]> {
  return db
    .select()
    .from(events)
    .where(eq(events.userId, OWNER))
    .orderBy(asc(events.startAt), asc(events.id))
}

/** The rows standing on any weekday but Friday, whole. */
async function besides(...left: readonly string[]): Promise<Row[]> {
  return (await rows()).filter(
    (row) => row.startAt!.getUTCDay() !== FRIDAY && !left.includes(dayOf(row.startAt)),
  )
}

/** Each session standing on `day`, as its time, minutes and title. */
async function on(day: string): Promise<string[]> {
  return (await rows())
    .filter(({ startAt }) => dayOf(startAt) === day)
    .map(({ startAt, endAt, title }) => {
      const minutes = (endAt!.getTime() - startAt!.getTime()) / MINUTE_MS
      return `${startAt!.toISOString().slice(11, 16)} ${minutes} ${title}`
    })
}

async function sessionOn(day: string, slot = 0): Promise<Row> {
  const found = (await rows()).filter(
    (row) => dayOf(row.startAt) === day && row.seriesSlot === slot,
  )
  expect(found).toHaveLength(1)
  return found[0]!
}

async function edit(day: string, fields: object, slot = 0): Promise<Row> {
  const row = await sessionOn(day, slot)
  expect(await updateEventFor(OWNER, { id: row.id, ...fields })).toHaveProperty('data')
  return row
}

async function checkIn({ id }: Row): Promise<void> {
  await db
    .insert(checkIns)
    .values({ userId: OWNER, eventId: id, occurredAt: new Date(), results: [] })
}

async function seed(fields: object = {}): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Swim',
    freq: 'weekly',
    weekdays: WEEKDAYS,
    startMinutes: EVENING,
    durationMin: 30,
    timeZone: 'UTC',
    visibility: 'friends',
    details: plan(30),
    ...fields,
  })
  if (!('data' in created)) throw new Error(JSON.stringify(created))
  return created.data.id
}

/** "Every Friday" from Friday's session, an hour later unless told otherwise. */
async function saveFriday(fields: object = span(FRI, '19:00'), slot = 0): Promise<object> {
  const { id } = await sessionOn(FRI, slot)
  return updateSeriesDayFor(OWNER, { eventId: id, ...fields })
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-scope@example.test', name: 'S', username: 'pg-scope' })
})

beforeEach(async () => {
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) })
})

afterEach(() => {
  restoreFetch()
  vi.useRealTimers()
})

describe('"Every Friday" and the other weekdays', () => {
  /** What a person did to sessions of the other weekdays. */
  async function editOthers(): Promise<void> {
    const { id } = await sessionOn(MON)
    expect(await deleteEventFor(OWNER, { id })).toHaveProperty('data')
    await edit(TUE, { title: 'Relay', location: 'Hall' })
    await edit(NEXT_THU, { details: plan(90) })
    await edit(LATER_TUE, { visibility: 'private' })
    await checkIn(await sessionOn(LATER_MON))
  }

  const MOVES: readonly (readonly [string, () => Promise<unknown>])[] = [
    ['another time of its day', () => edit(NEXT_WED, span(NEXT_WED, '19:30'))],
    ['a longer time', () => edit(NEXT_WED, span(NEXT_WED, '18:00', 75))],
    ['a day the series leaves out', () => edit(THU, span(SAT, '10:00'))],
    ['a day the series runs', () => edit(THU, span(NEXT_WED, '10:00'))],
    [
      'another day, with no record of where from',
      async () => {
        const { id } = await edit(THU, span(SAT, '10:00'))
        await db.update(events).set({ movedFromAt: null }).where(eq(events.id, id))
      },
    ],
  ]

  describe.each(MOVES)('with a session on %s', (_name, move) => {
    it.each([
      ['start', span(FRI, '19:00'), '19:00 30 Swim'],
      ['length', span(FRI, '18:00', 45), '18:00 45 Swim'],
      ['title', { title: 'Laps' }, '18:00 30 Laps'],
      ['start and title', { ...span(FRI, '19:00'), title: 'Laps' }, '19:00 30 Laps'],
    ])(
      'leaves them as they are when it saves a new %s',
      async (_field, fields, friday) => {
        await seed()
        await editOthers()
        await move()
        const before = await besides()
        expect(await saveFriday(fields)).toHaveProperty('data')
        expect(await besides()).toEqual(before)
        for (const day of [FRI, NEXT_FRI, LATER_FRI]) expect(await on(day)).toEqual([friday])
        await generateEvents(OWNER)
        expect(await besides()).toEqual(before)
      },
      DB_TIMEOUT_MS,
    )
  })

  it(
    'keeps the sessions a person put past the end of the series',
    async () => {
      await seed({ until: '2027-03-31T00:00:00.000Z' })
      await edit(LATER_TUE, span('2027-04-06', '18:00'))
      const late = await edit(LATER_MON, span('2027-04-05', '18:00'))
      await checkIn(late)
      const before = await besides()
      expect(await saveFriday()).toHaveProperty('data')
      expect(await besides()).toEqual(before)
    },
    DB_TIMEOUT_MS,
  )

  it(
    'leaves them as they are when the series form gives that weekday alone a new time',
    async () => {
      const id = await seed()
      await editOthers()
      await edit(THU, span(SAT, '10:00'))
      const before = await besides()
      const saved = await updateSeriesFor(OWNER, {
        id,
        dayVariants: [{ weekday: FRIDAY, startMinutes: EVENING + 60 }],
      })
      expect(saved).toHaveProperty('data')
      expect(await besides()).toEqual(before)
      expect(await on(NEXT_FRI)).toEqual(['19:00 30 Swim'])
    },
    DB_TIMEOUT_MS,
  )
})

describe('a session moved onto a Friday from another weekday', () => {
  it.each([
    ['start', span(FRI, '19:00'), '19:00 30 Swim'],
    ['title', { title: 'Laps' }, '18:00 30 Laps'],
    ['start and title', { ...span(FRI, '19:00'), title: 'Laps' }, '19:00 30 Laps'],
  ])(
    'stays as it is beside that Friday’s own when "Every Friday" saves a new %s',
    async (_field, fields, friday) => {
      await seed()
      const { id } = await edit(NEXT_THU, { ...span(NEXT_FRI, '10:00'), title: 'Relay' })
      const read = async (): Promise<Row> => (await rows()).find((row) => row.id === id)!
      const moved = await read()
      expect(await saveFriday(fields)).toHaveProperty('data')
      expect(await read()).toEqual(moved)
      expect(await on(NEXT_FRI)).toEqual(['10:00 30 Relay', friday])
      expect(await on(NEXT_THU)).toEqual([])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'stays when it is Fixed, and takes no place of that Friday’s own',
    async () => {
      await seed()
      await edit(NEXT_THU, { ...span(NEXT_FRI, '10:00'), title: 'Relay', fixed: true })
      expect(await saveFriday()).toHaveProperty('data')
      expect(await on(NEXT_FRI)).toEqual(['10:00 30 Relay', '19:00 30 Swim'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'stays beside that Friday’s own when nothing says where it came from',
    async () => {
      await seed()
      const { id } = await edit(NEXT_THU, { ...span(NEXT_FRI, '10:00'), title: 'Relay' })
      await db.update(events).set({ movedFromAt: null }).where(eq(events.id, id))
      const read = async (): Promise<Row> => (await rows()).find((row) => row.id === id)!
      const moved = await read()
      expect(await saveFriday({ ...span(FRI, '19:00'), title: 'Laps' })).toHaveProperty('data')
      expect(await read()).toEqual(moved)
      expect(await on(NEXT_FRI)).toEqual(['10:00 30 Relay', '19:00 30 Laps'])
      expect(await on(NEXT_THU)).toEqual([])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'is that Friday’s session when it is the only one there and nothing says otherwise',
    async () => {
      await seed()
      const own = await sessionOn(NEXT_FRI)
      expect(await deleteEventFor(OWNER, { id: own.id })).toHaveProperty('data')
      const { id } = await edit(NEXT_THU, span(NEXT_FRI, '10:00'))
      await db.update(events).set({ movedFromAt: null }).where(eq(events.id, id))
      expect(await saveFriday()).toHaveProperty('data')
      expect(await on(NEXT_FRI)).toEqual(['19:00 30 Swim'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'gives the day it left a session again when the save is made from it',
    async () => {
      await seed()
      const own = await sessionOn(NEXT_FRI)
      expect(await deleteEventFor(OWNER, { id: own.id })).toHaveProperty('data')
      const { id } = await edit(NEXT_THU, span(NEXT_FRI, '10:00'))
      await edit(TUE, { title: 'Relay' })
      const before = await besides()
      const fields = span(NEXT_FRI, '11:00')
      expect(await updateSeriesDayFor(OWNER, { eventId: id, ...fields })).toHaveProperty('data')
      expect(await besides(NEXT_THU)).toEqual(before)
      expect(await on(NEXT_THU)).toEqual(['18:00 30 Swim'])
      expect(await on(NEXT_FRI)).toEqual(['11:00 30 Swim'])
      expect(await on(FRI)).toEqual(['11:00 30 Swim'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'gives the day it left no session when that day is over',
    async () => {
      await seed()
      const { id } = await edit(WED, span(FRI, '10:00'))
      vi.setSystemTime(new Date(`${THU}T12:00:00Z`))
      const fields = span(FRI, '11:00')
      expect(await updateSeriesDayFor(OWNER, { eventId: id, ...fields })).toHaveProperty('data')
      expect(await on(WED)).toEqual([])
      expect(await on(FRI)).toEqual(['11:00 30 Swim'])
    },
    DB_TIMEOUT_MS,
  )
})

describe('a session moved off a Friday', () => {
  it.each([
    ['', {}],
    [' and Fixed', { fixed: true }],
  ])(
    'stays%s, and that Friday gets no second one',
    async (_name, more) => {
      await seed()
      await edit(NEXT_FRI, { ...span(NEXT_SAT, '10:00'), title: 'Relay', ...more })
      const before = await besides()
      expect(await saveFriday()).toHaveProperty('data')
      expect(await besides()).toEqual(before)
      expect(await on(NEXT_FRI)).toEqual([])
      expect(await on(LATER_FRI)).toEqual(['19:00 30 Swim'])
      await generateEvents(OWNER)
      expect(await on(NEXT_FRI)).toEqual([])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'stays beside a session of that Friday when nothing says where it came from',
    async () => {
      await seed()
      const { id } = await edit(NEXT_FRI, span(NEXT_SAT, '10:00'))
      await db.update(events).set({ movedFromAt: null }).where(eq(events.id, id))
      const before = await besides()
      expect(await saveFriday()).toHaveProperty('data')
      expect(await besides()).toEqual(before)
      expect(await on(NEXT_FRI)).toEqual(['19:00 30 Swim'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'leaves the session that has stood on that Friday since',
    async () => {
      const id = await seed()
      await edit(NEXT_FRI, { ...span(NEXT_SAT, '10:00'), fixed: true })
      expect(await updateSeriesFor(OWNER, { id, durationMin: 40 })).toHaveProperty('data')
      expect(await on(NEXT_FRI)).toEqual(['18:00 40 Swim'])
      expect(await saveFriday(span(FRI, '19:00', 40))).toHaveProperty('data')
      expect(await on(NEXT_FRI)).toEqual(['19:00 40 Swim'])
      expect(await on(NEXT_SAT)).toEqual(['10:00 30 Swim'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'counts the times of a day apart',
    async () => {
      await seed({ slots: [{ slot: 1, startMinutes: 480, durationMin: 30 }] })
      await edit(NEXT_FRI, span(NEXT_SAT, '10:00'), 1)
      const before = await besides()
      expect(await saveFriday()).toHaveProperty('data')
      expect(await besides()).toEqual(before)
      expect(await on(NEXT_FRI)).toEqual(['19:00 30 Swim'])
      expect(await on(LATER_FRI)).toEqual(['08:00 30 Swim', '19:00 30 Swim'])
    },
    DB_TIMEOUT_MS,
  )

  it.each([
    ['moved off while the save runs', false],
    ['moved back while the save runs', true],
  ])(
    'refuses the save when one is %s',
    async (_name, back) => {
      await seed()
      const { id } = await sessionOn(NEXT_FRI)
      if (back) await edit(NEXT_FRI, span(NEXT_SAT, '10:00'))
      const to = back ? span(NEXT_FRI, '10:00') : span(NEXT_SAT, '10:00')
      const others = (await rows()).filter((row) => row.id !== id)
      const race = justBefore('update "event_series"', async () => {
        expect(await updateEventFor(OWNER, { id, ...to })).toHaveProperty('data')
      })
      expect(await saveFriday()).toHaveProperty('error')
      expect(race()).toBe(true)
      expect((await rows()).filter((row) => row.id !== id)).toEqual(others)
      expect(await saveFriday()).toHaveProperty('data')
      const moved = (await rows()).filter((row) => row.id === id)
      expect(moved).toHaveLength(back ? 0 : 1)
      expect(await on(NEXT_FRI)).toEqual(back ? ['19:00 30 Swim'] : [])
    },
    DB_TIMEOUT_MS,
  )
})
