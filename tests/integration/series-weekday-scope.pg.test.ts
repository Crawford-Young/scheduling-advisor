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
import type { UpcomingSharing } from '@/lib/schemas/upcoming-sharing'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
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
const LATER_THU = '2027-03-18'
const LATER_FRI = '2027-03-19'
const LAST_FRI = '2027-03-26'
const NEVER = new Date(0)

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

function plan(holdSec: number, shared = false): DetailBlock[] {
  const dose = { kind: 'hold', holds: 3, holdSec } as const
  const items = [{ id: 'plank', name: 'Plank', dose, cues: ['Brace'] }]
  const routes = [{ id: 'main', name: 'Main', items }]
  return [{ id: 'ex', kind: 'exercise', shared, plan: { routes } }]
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

/** What a session shows, in one line. */
function levelOf(row: Row): string {
  const flags = [row.locationVisible, row.descriptionVisible, row.details.some((one) => one.shared)]
  return [row.visibility, ...flags.map((on) => (on ? 'on' : 'off'))].join(' ')
}

/** The upcoming sessions, each as the day it stands on and what it shows. */
async function levels(): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {}
  for (const row of await rows()) (found[dayOf(row.startAt)] ??= []).push(levelOf(row))
  return found
}

describe('the level set on a session', () => {
  const LOOSER = {
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    details: plan(30, true),
    detailsSharedChanged: ['ex'],
  }
  const STRICTER = {
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
  }

  it.each([
    ['looser', LOOSER],
    ['stricter', STRICTER],
  ])(
    'is kept on another weekday when it is %s than the series',
    async (_name, own) => {
      await seed({ locationVisible: false, descriptionVisible: false })
      await edit(TUE, own)
      await edit(NEXT_WED, span(NEXT_WED, '19:30'))
      await edit(NEXT_THU, { ...own, ...span(NEXT_FRI, '10:00') })
      await edit(LATER_FRI, { ...own, ...span('2027-03-20', '10:00') })
      const before = await besides()
      const moved = (await rows()).filter((row) => dayOf(row.movedFromAt ?? NEVER) === NEXT_THU)
      expect(moved).toHaveLength(1)
      expect(await saveFriday()).toHaveProperty('data')
      expect(await besides()).toEqual(before)
      expect((await rows()).filter(({ id }) => id === moved[0]!.id)).toEqual(moved)
    },
    DB_TIMEOUT_MS,
  )

  it(
    'does not pass to a session the save makes, unless it is the stricter one',
    async () => {
      await seed({ locationVisible: false, descriptionVisible: false })
      // Friday's own, Thursday's moved there, and one that left with no record of where from.
      await edit(NEXT_FRI, LOOSER)
      await edit(LATER_FRI, STRICTER)
      await edit(LATER_THU, { ...LOOSER, ...span(LATER_FRI, '10:00') })
      const { id } = await edit(LAST_FRI, { ...LOOSER, ...span('2027-03-27', '10:00') })
      await db.update(events).set({ movedFromAt: null }).where(eq(events.id, id))
      expect(await saveFriday()).toHaveProperty('data')
      const after = await levels()
      const series = 'friends off off off'
      expect(after[NEXT_FRI]).toEqual([series])
      expect(after[LATER_FRI]).toEqual(['public on on on', 'private off off off'])
      expect(after[LAST_FRI]).toEqual([series])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'does not pass to the session made again on the day the edited one left',
    async () => {
      await seed({ locationVisible: false, descriptionVisible: false })
      const { id } = await edit(NEXT_THU, { ...LOOSER, ...span(NEXT_FRI, '10:00') })
      const fields = span(NEXT_FRI, '11:00')
      expect(await updateSeriesDayFor(OWNER, { eventId: id, ...fields })).toHaveProperty('data')
      expect((await levels())[NEXT_THU]).toEqual(['friends off off off'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'is not sent with "Every Friday"',
    async () => {
      await seed()
      const before = await rows()
      expect(await saveFriday({ ...span(FRI, '19:00'), visibility: 'busy' })).toHaveProperty(
        'error',
      )
      expect(await rows()).toEqual(before)
    },
    DB_TIMEOUT_MS,
  )
})

describe('the sharing of a session a save makes, and of one it leaves alone', () => {
  const SHOWN = { locationVisible: true, descriptionVisible: true, details: plan(30, true) }
  const LOOSER = { visibility: 'public' }
  const STRICTER = {
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    details: plan(30, false),
    detailsSharedChanged: ['ex'],
  }
  const SERIES_LEVEL = 'friends on on on'
  const LOOSER_LEVEL = 'public on on on'
  const STRICTER_LEVEL = 'private off off off'
  const MORNING = 480
  const TWO_TIMES = { ...SHOWN, slots: [{ slot: 1, startMinutes: MORNING, durationMin: 30 }] }
  /** Friday's two times, each an hour later. */
  const BOTH_LATER = [
    { weekday: FRIDAY, startMinutes: EVENING + 60 },
    { weekday: FRIDAY, slot: 1, startMinutes: MORNING + 60 },
  ]

  async function unrecord({ id }: Row): Promise<void> {
    await db.update(events).set({ movedFromAt: null }).where(eq(events.id, id))
  }

  async function only(...kept: readonly Row[]): Promise<Row[]> {
    return (await rows()).filter(({ id }) => kept.some((row) => row.id === id))
  }

  it.each([
    ['the evening', 0, true],
    ['the morning', 1, true],
    ['the evening, with no record of where from', 0, false],
    ['the morning, with no record of where from', 1, false],
  ])(
    'takes the strictest of its day at both times, from a session moved there from %s',
    async (_name, slot, recorded) => {
      const id = await seed(TWO_TIMES)
      const moved = await edit(NEXT_THU, { ...STRICTER, ...span(NEXT_FRI, '12:00') }, slot)
      if (!recorded) await unrecord(moved)
      const before = [await only(moved), await besides()]
      expect(await updateSeriesFor(OWNER, { id, dayVariants: BOTH_LATER })).toHaveProperty('data')
      expect(await on(NEXT_FRI)).toEqual(['09:00 30 Swim', '12:00 30 Swim', '19:00 30 Swim'])
      const after = await levels()
      expect(after[NEXT_FRI]).toEqual([STRICTER_LEVEL, STRICTER_LEVEL, STRICTER_LEVEL])
      expect(after[LATER_FRI]).toEqual([SERIES_LEVEL, SERIES_LEVEL])
      expect([await only(moved), await besides()]).toEqual(before)
    },
    DB_TIMEOUT_MS,
  )

  it(
    'takes it at the time saved, and leaves the other time of the day as it is',
    async () => {
      const id = await seed(TWO_TIMES)
      const moved = await edit(NEXT_THU, { ...STRICTER, ...span(NEXT_FRI, '12:00') }, 1)
      const before = await only(moved, await sessionOn(LATER_FRI, 1))
      const dayVariants = [BOTH_LATER[0]!]
      expect(await updateSeriesFor(OWNER, { id, dayVariants })).toHaveProperty('data')
      expect((await levels())[NEXT_FRI]).toEqual([SERIES_LEVEL, STRICTER_LEVEL, STRICTER_LEVEL])
      expect(await only(...before)).toEqual(before)
    },
    DB_TIMEOUT_MS,
  )

  /** Friday's morning an hour later, from its own dialog or from the series form. */
  const MORNING_SAVES: readonly (readonly [string, (id: string) => Promise<object>])[] = [
    ['"Every Friday"', () => saveFriday(span(FRI, '09:00'), 1)],
    ['the series form', (id) => updateSeriesFor(OWNER, { id, dayVariants: [BOTH_LATER[1]!] })],
  ]

  describe.each(MORNING_SAVES)('saved with %s', (_name, save) => {
    it.each([
      ['', true],
      [' with no record of where from', false],
    ])(
      'takes the stricter one at the start another session was moved to%s',
      async (_how, recorded) => {
        const id = await seed(TWO_TIMES)
        const evening = await edit(NEXT_FRI, STRICTER)
        const moved = await edit(NEXT_WED, span(NEXT_FRI, '18:00'), 1)
        if (!recorded) await unrecord(moved)
        const before = [await only(evening, moved), await besides()]
        expect(await save(id)).toHaveProperty('data')
        const morning = (await rows()).filter(
          (row) => dayOf(row.startAt) === NEXT_FRI && ![evening.id, moved.id].includes(row.id),
        )
        expect(morning.map(levelOf)).toEqual([STRICTER_LEVEL])
        expect((await levels())[LATER_FRI]).toEqual([SERIES_LEVEL, SERIES_LEVEL])
        expect([await only(evening, moved), await besides()]).toEqual(before)
      },
      DB_TIMEOUT_MS,
    )

    it(
      'takes the stricter one of the other time that day, which stays as it is',
      async () => {
        const id = await seed(TWO_TIMES)
        const evening = await edit(NEXT_FRI, STRICTER)
        const before = [await only(evening), await besides()]
        expect(await save(id)).toHaveProperty('data')
        expect((await levels())[NEXT_FRI]).toEqual([STRICTER_LEVEL, STRICTER_LEVEL])
        expect((await levels())[LATER_FRI]).toEqual([SERIES_LEVEL, SERIES_LEVEL])
        expect([await only(evening), await besides()]).toEqual(before)
      },
      DB_TIMEOUT_MS,
    )

    it(
      'is refused when the other time that day is made stricter meanwhile',
      async () => {
        const id = await seed(TWO_TIMES)
        const race = justBefore('update "event_series"', () => edit(NEXT_FRI, STRICTER))
        expect(await save(id)).toHaveProperty('error')
        expect(race()).toBe(true)
        expect(await on(NEXT_FRI)).toEqual(['08:00 30 Swim', '18:00 30 Swim'])
        expect(await save(id)).toHaveProperty('data')
        expect((await levels())[NEXT_FRI]).toEqual([STRICTER_LEVEL, STRICTER_LEVEL])
      },
      DB_TIMEOUT_MS,
    )

    it(
      'goes through when a session of another day is made stricter meanwhile',
      async () => {
        const id = await seed(TWO_TIMES)
        const race = justBefore('update "event_series"', () => edit(NEXT_WED, STRICTER))
        expect(await save(id)).toHaveProperty('data')
        expect(race()).toBe(true)
        expect((await levels())[NEXT_WED]).toEqual([SERIES_LEVEL, STRICTER_LEVEL])
        expect((await levels())[NEXT_FRI]).toEqual([SERIES_LEVEL, SERIES_LEVEL])
      },
      DB_TIMEOUT_MS,
    )

    it(
      'is the series’ own when nobody set a session’s, wherever sessions were moved',
      async () => {
        const id = await seed(TWO_TIMES)
        await edit(NEXT_WED, span(NEXT_FRI, '18:00'), 1)
        await edit(NEXT_THU, span(NEXT_FRI, '12:00'))
        await edit(LATER_THU, span(LATER_FRI, '08:00'))
        await edit(LAST_FRI, span('2027-03-27', '10:00'), 1)
        expect(await save(id)).toHaveProperty('data')
        const shown = Object.values(await levels()).flat()
        expect([...new Set(shown)]).toEqual([SERIES_LEVEL])
      },
      DB_TIMEOUT_MS,
    )
  })

  it.each([
    ['one time', [BOTH_LATER[0]!], SERIES_LEVEL],
    ['both times', BOTH_LATER, STRICTER_LEVEL],
  ])(
    'refuses a save of %s when a session moved there is made stricter meanwhile',
    async (_name, dayVariants, morning) => {
      const id = await seed(TWO_TIMES)
      const moved = await edit(NEXT_THU, span(NEXT_FRI, '12:00'))
      const race = justBefore('update "event_series"', async () => {
        const fields = { id: moved.id, ...STRICTER }
        expect(await updateEventFor(OWNER, fields)).toHaveProperty('data')
      })
      const save = { id, dayVariants }
      expect(await updateSeriesFor(OWNER, save)).toHaveProperty('error')
      expect(race()).toBe(true)
      expect((await levels())[LATER_FRI]).toEqual([SERIES_LEVEL, SERIES_LEVEL])
      expect(await updateSeriesFor(OWNER, save)).toHaveProperty('data')
      expect((await levels())[NEXT_FRI]).toEqual([morning, STRICTER_LEVEL, STRICTER_LEVEL])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'takes the strictest of the day the edited session left',
    async () => {
      await seed(SHOWN)
      const edited = await edit(NEXT_THU, span(NEXT_FRI, '10:00'))
      const beside = await edit(TUE, { ...STRICTER, ...span(NEXT_THU, '12:00') })
      const before = await besides()
      const save = { eventId: edited.id, ...span(NEXT_FRI, '11:00') }
      expect(await updateSeriesDayFor(OWNER, save)).toHaveProperty('data')
      const made = (await rows()).filter(
        (row) => dayOf(row.startAt) === NEXT_THU && row.id !== beside.id,
      )
      expect(made.map(levelOf)).toEqual([STRICTER_LEVEL])
      expect((await besides()).filter(({ id }) => id !== made[0]!.id)).toEqual(before)
    },
    DB_TIMEOUT_MS,
  )

  it(
    'is the stricter one for the session made, and its own for the one beside it',
    async () => {
      await seed(SHOWN)
      await edit(NEXT_FRI, STRICTER)
      const beside = await edit(NEXT_THU, { ...LOOSER, ...span(NEXT_FRI, '10:00') })
      const before = await only(beside)
      expect(await saveFriday()).toHaveProperty('data')
      expect(await on(NEXT_FRI)).toEqual(['10:00 30 Swim', '19:00 30 Swim'])
      expect((await levels())[NEXT_FRI]).toEqual([LOOSER_LEVEL, STRICTER_LEVEL])
      expect(await only(beside)).toEqual(before)
    },
    DB_TIMEOUT_MS,
  )

  it(
    'stays its own on another weekday beside a stricter one',
    async () => {
      await seed(TWO_TIMES)
      await edit(TUE, LOOSER)
      await edit(TUE, STRICTER, 1)
      await edit(NEXT_FRI, { ...STRICTER, ...span(TUE, '12:00') })
      await edit(NEXT_WED, LOOSER, 1)
      await edit(NEXT_THU, { ...STRICTER, ...span(NEXT_WED, '12:00') })
      const before = await besides()
      expect(await saveFriday()).toHaveProperty('data')
      expect((await levels())[TUE]).toEqual([STRICTER_LEVEL, STRICTER_LEVEL, LOOSER_LEVEL])
      expect((await levels())[NEXT_WED]).toEqual([LOOSER_LEVEL, STRICTER_LEVEL, SERIES_LEVEL])
      expect(await besides()).toEqual(before)
    },
    DB_TIMEOUT_MS,
  )
})

describe('a stricter series level reaches every upcoming session', () => {
  const PRIVATE = { visibility: 'private', locationVisible: false, descriptionVisible: false }
  const STRICT = {
    visibility: 'busy',
    locationVisible: false,
    descriptionVisible: false,
    details: plan(30),
  }
  const FRIDAY_LATER = { weekday: FRIDAY, startMinutes: EVENING + 60 }

  async function occurrences(): Promise<object> {
    const { id } = await sessionOn(MON)
    const fields = { ...STRICT, detailsSharedChanged: ['ex'] }
    return updateSeriesOccurrencesFor(OWNER, { eventId: id, fields })
  }

  async function seriesForm(id: string): Promise<object> {
    return updateSeriesFor(OWNER, { id, ...STRICT })
  }

  /** A series that shows everything to friends, and sessions given a level of their own. */
  async function start(): Promise<string> {
    const shown = { locationVisible: true, descriptionVisible: true, details: plan(30, true) }
    const id = await seed(shown)
    const own = { visibility: 'public' }
    await edit(TUE, own)
    await edit(NEXT_WED, { ...own, ...span(NEXT_WED, '19:30') })
    await edit(NEXT_THU, { ...own, ...span(NEXT_FRI, '10:00') })
    await edit(LATER_FRI, { ...own, ...span('2027-03-20', '10:00') })
    await edit(LAST_FRI, own)
    await edit(LATER_TUE, { ...own, fixed: true })
    await checkIn(await edit(LATER_MON, own))
    await edit(LATER_THU, PRIVATE)
    return id
  }

  async function expectStrict(): Promise<void> {
    const { [LATER_THU]: stricter, ...rest } = await levels()
    expect(stricter).toEqual(['private off off off'])
    expect(Object.keys(rest).length).toBeGreaterThan(WEEKDAYS.length)
    expect([...new Set(Object.values(rest).flat())]).toEqual(['busy off off off'])
  }

  it.each([
    ['"All in series"', occurrences],
    ['the series form', seriesForm],
  ])(
    'when %s saves it before "Every Friday"',
    async (_name, tighten) => {
      const id = await start()
      expect(await tighten(id)).toHaveProperty('data')
      await expectStrict()
      expect(await saveFriday()).toHaveProperty('data')
      await expectStrict()
      await generateEvents(OWNER)
      await expectStrict()
    },
    DB_TIMEOUT_MS,
  )

  it.each([
    ['"All in series"', occurrences],
    ['the series form', seriesForm],
  ])(
    'when %s saves it after "Every Friday"',
    async (_name, tighten) => {
      const id = await start()
      expect(await saveFriday()).toHaveProperty('data')
      expect(await tighten(id)).toHaveProperty('data')
      await expectStrict()
      await generateEvents(OWNER)
      await expectStrict()
    },
    DB_TIMEOUT_MS,
  )

  it(
    'when the series form saves it together with a new time for Friday',
    async () => {
      const id = await start()
      const fields = { ...STRICT, dayVariants: [FRIDAY_LATER] }
      expect(await updateSeriesFor(OWNER, { id, ...fields })).toHaveProperty('data')
      await expectStrict()
      expect(await on(LAST_FRI)).toEqual(['19:00 30 Swim'])
    },
    DB_TIMEOUT_MS,
  )
})

describe('a block switched off for a weekday', () => {
  const LATER = { startMinutes: EVENING + 60 }

  /** Two blocks, each on or off. */
  function blocks(main: boolean, extra: boolean): DetailBlock[] {
    return [...plan(30, main), { id: 'extra', kind: 'note', shared: extra, text: 'Bring fins' }]
  }

  /** The ids of the blocks a session has on. */
  async function onIn({ id }: Row): Promise<string[]> {
    const row = (await rows()).find((one) => one.id === id)!
    return row.details.filter(({ shared }) => shared).map((one) => one.id)
  }

  async function save(
    id: string,
    dayVariants: readonly object[],
    upcomingSharing: UpcomingSharing = 'keep',
  ): Promise<void> {
    expect(await updateSeriesFor(OWNER, { id, dayVariants, upcomingSharing })).toHaveProperty(
      'data',
    )
  }

  it.each([
    ['a new time', LATER],
    ['no new time', {}],
  ])(
    'reaches its sessions wherever they were moved, saved with %s',
    async (_name, time) => {
      const id = await seed({ details: blocks(true, true) })
      const moved = await edit(NEXT_FRI, span(NEXT_SAT, '10:00'))
      const onMonday = await edit(LATER_FRI, span(LATER_MON, '10:00'))
      const locked = await edit(LAST_FRI, { ...span('2027-03-27', '10:00'), fixed: true })
      const arrived = await edit(NEXT_THU, span(NEXT_FRI, '10:00'))
      await save(id, [{ weekday: FRIDAY, ...time, details: blocks(false, true) }])
      for (const row of [moved, onMonday, locked, arrived, await sessionOn(FRI)]) {
        expect(await onIn(row)).toEqual(['extra'])
      }
      for (const day of [THU, MON, TUE]) {
        expect(await onIn(await sessionOn(day))).toEqual(['ex', 'extra'])
      }
    },
    DB_TIMEOUT_MS,
  )

  it.each([
    ['a new time', LATER],
    ['no new time', {}],
  ])(
    'leaves one switched on for a session of another weekday, saved with %s',
    async (_name, time) => {
      const id = await seed({ details: blocks(false, false) })
      await save(id, [{ weekday: FRIDAY, details: blocks(true, false) }])
      const own = { details: blocks(true, false), detailsSharedChanged: ['ex'] }
      const tuesday = await edit(TUE, own)
      const wednesday = await edit(NEXT_WED, { ...own, ...span(NEXT_SAT, '10:00') })
      const friday = await edit(NEXT_FRI, span(NEXT_SAT, '12:00'))
      await save(id, [{ weekday: FRIDAY, ...time, details: blocks(false, false) }])
      expect(await onIn(tuesday)).toEqual(['ex'])
      expect(await onIn(wednesday)).toEqual(['ex'])
      expect(await onIn(friday)).toEqual([])
    },
    DB_TIMEOUT_MS,
  )

  it.each([
    ['a new time', LATER],
    ['no new time', {}],
  ])(
    'goes off beside one switched off for the day the session stands on, saved with %s',
    async (_name, time) => {
      const id = await seed({ details: blocks(true, true) })
      const other = await edit(LATER_MON, { ...span(LATER_FRI, '10:00'), fixed: true })
      const moved = await edit(NEXT_FRI, { ...span(LATER_MON, '10:00'), fixed: true })
      await save(id, [
        { weekday: 1, details: blocks(true, false) },
        { weekday: FRIDAY, ...time, details: blocks(false, true) },
      ])
      expect(await onIn(moved)).toEqual([])
      expect(await onIn(other)).toEqual([])
      expect(await onIn(await sessionOn(MON))).toEqual(['ex'])
      expect(await onIn(await sessionOn(FRI))).toEqual(['extra'])
    },
    DB_TIMEOUT_MS,
  )

  it.each([
    ['a new time', LATER],
    ['no new time', {}],
  ])(
    'stays off when the same save switches it on for the day the session stands on, with %s',
    async (_name, time) => {
      const id = await seed({ details: blocks(true, true) })
      await save(id, [{ weekday: 1, details: blocks(false, true) }])
      const moved = await edit(NEXT_FRI, span(LATER_MON, '10:00'))
      await checkIn(moved)
      expect(await onIn(moved)).toEqual(['ex', 'extra'])
      const days = [
        { weekday: 1, details: blocks(true, true) },
        { weekday: FRIDAY, ...time, details: blocks(false, true) },
      ]
      await save(id, days, 'share')
      expect(await onIn(moved)).toEqual(['extra'])
      expect(await onIn(await sessionOn(MON))).toEqual(['ex', 'extra'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'reaches the moved sessions of its own time of the day alone',
    async () => {
      const id = await seed({
        details: blocks(true, true),
        slots: [{ slot: 1, startMinutes: 480, durationMin: 30 }],
      })
      const evening = await edit(NEXT_FRI, span(NEXT_SAT, '10:00'))
      const morning = await edit(NEXT_FRI, span(NEXT_SAT, '12:00'), 1)
      await save(id, [
        { weekday: FRIDAY, slot: 1, startMinutes: 500, details: blocks(false, true) },
      ])
      expect(await onIn(morning)).toEqual(['extra'])
      expect(await onIn(evening)).toEqual(['ex', 'extra'])
    },
    DB_TIMEOUT_MS,
  )

  it(
    'switched on instead and shared too, reaches the sessions standing on the weekday alone',
    async () => {
      const id = await seed({ details: blocks(false, true) })
      const moved = await edit(NEXT_FRI, span(NEXT_SAT, '10:00'))
      const arrived = await edit(NEXT_THU, span(NEXT_FRI, '10:00'))
      await save(id, [{ weekday: FRIDAY, details: blocks(true, true) }], 'share')
      expect(await onIn(moved)).toEqual(['extra'])
      expect(await onIn(arrived)).toEqual(['ex', 'extra'])
      expect(await onIn(await sessionOn(FRI))).toEqual(['ex', 'extra'])
    },
    DB_TIMEOUT_MS,
  )
})
