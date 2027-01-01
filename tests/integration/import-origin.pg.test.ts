import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// What an imported session stands for, and a deleted one that stays deleted,
// against a real Postgres (cybond-specs#91, docs/agents/google-import.md). Only
// `next/cache`, `server-only`, the session and the Google read client are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const signedIn = vi.hoisted(() => ({ auth: vi.fn() }))
vi.mock('@/auth', () => signedIn)
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(),
  listGoogleEventsByUid: vi.fn(async () => []),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks } from '@/db/schema'
import { deleteEvents } from '@/server/actions/event-bulk'
import { deleteEvent } from '@/server/actions/events'
import { deleteChatEvent } from '@/server/chat-event-writes'
import { deleteAppEventFor } from '@/server/core/app-calendar-writes'
import { createEventFor, deleteEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { generateEvents } from '@/server/generation'
import { createMcpServer } from '@/server/mcp/server'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'
import { connectTo } from '../mocks/mcp-connection'
import {
  addPerson,
  at,
  child,
  dayOf,
  ical,
  item,
  linkedSeries,
  MS_PER_DAY,
  NINE,
  sessionAt,
  sessions,
  skips,
  starts,
  sync as syncWith,
  week,
  weekly,
  weeks,
  WEEKS,
} from './support/google-origin'
import { migrationStatements, runStatements } from './support/migrations'
import { holdAfter, restoreFetch } from './support/race'

const OWNER = '90000000-0000-4000-8000-000000000001'
const OTHER = '90000000-0000-4000-8000-000000000002'
const TEN = NINE + 60
/** A rule Cybond cannot repeat, whose instances come in one by one. */
const UNREPEATABLE = ';INTERVAL=1;BYDAY=MO;BYHOUR=9,11'
const FILLS_FROM = 2

const sync = (items: readonly GoogleEvent[], instances: readonly GoogleEvent[] = []) =>
  syncWith(read, OWNER, items, instances)

/** Every Monday slot of the near weeks but the ones of `gone`. */
const without = (gone: readonly number[], minutes = NINE): string[] =>
  weeks(0, WEEKS, minutes).filter((_, n) => !gone.includes(n))

async function remove(start: Date, userId = OWNER): Promise<void> {
  const { id } = await sessionAt(userId, start)
  expect(await deleteEventFor(userId, { id })).toEqual({ data: { success: true } })
}

beforeEach(async () => {
  await resetDatabase()
  await addPerson(OWNER, 'origin-owner')
  await addPerson(OTHER, 'origin-other')
  signedIn.auth.mockResolvedValue({ user: { id: OWNER } })
})

afterEach(() => {
  vi.useRealTimers()
  restoreFetch()
  read.listGoogleEvents.mockReset()
  read.listGoogleInstances.mockReset()
})

describe('the Google series and day of an imported session', () => {
  it('is on every row the import makes, as the fills of migration 0072 give it', async () => {
    const instance = child('odd01', week(2), week(2))
    const odd = (tag: string) => weekly('odd01', week(0), UNREPEATABLE, { summary: tag })
    await sync(
      [
        weekly('gym01', week(0), '', {
          recurrence: ['RRULE:FREQ=WEEKLY', `RDATE:${ical(at(2))}`],
        }),
        child('gym01', week(1), at(9, TEN)),
        weekly('gym01_R20300101T090000Z', week(20)),
        item('single01', at(3), { summary: 'Dentist' }),
        odd('Odd'),
      ],
      [instance],
    )
    await createEventFor(OWNER, {
      title: 'Own',
      startAt: at(4).toISOString(),
      endAt: at(4, TEN).toISOString(),
    })
    const moved = await sessionAt(OWNER, week(3))
    // "All in series", over midnight: Mondays 09:00 become Tuesdays 01:00.
    const shift = 16 * 60
    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: moved.id,
        startAt: week(3, NINE + shift).toISOString(),
        endAt: week(3, NINE + shift + 30).toISOString(),
      }),
    ).not.toHaveProperty('error')
    await generateEvents(OWNER)

    const marked = await sessions(OWNER)
    const byStart = new Map(marked.map((row) => [row.start, [row.importKeys, row.importDay]]))
    const gym = (n: Date) => [['gym01'], dayOf(n)]
    expect(byStart.get(week(3, NINE + shift).toISOString())).toEqual(gym(week(3)))
    expect(byStart.get(at(2, NINE + shift).toISOString())).toEqual(gym(at(2)))
    expect(byStart.get(at(9, TEN + shift).toISOString())).toEqual(gym(week(1)))
    expect(byStart.get(at(3).toISOString())).toEqual([['single01'], null])
    expect(byStart.get(week(2).toISOString())).toEqual([['odd01'], dayOf(week(2))])
    expect(byStart.get(at(4).toISOString())).toEqual([null, null])
    const from = await db
      .select({ importFrom: eventSeries.importFrom, importSkips: eventSeries.importSkips })
      .from(eventSeries)
    expect(from).toEqual([
      { importFrom: [{ key: 'gym01' }], importSkips: null },
      { importFrom: [{ key: 'gym01' }], importSkips: null },
    ])

    await db.update(events).set({ importKeys: null, importDay: null })
    await db.update(eventSeries).set({ importFrom: null })
    await runStatements(migrationStatements('0072_import_origin').slice(FILLS_FROM))
    // The zone of a series Cybond cannot repeat is not stored: no fill gives its days.
    expect(await sessions(OWNER)).toEqual(
      marked.map((row) => (row.importKeys?.includes('odd01') ? { ...row, importDay: null } : row)),
    )
    expect(await db.select({ importFrom: eventSeries.importFrom }).from(eventSeries)).toEqual(
      from.map(({ importFrom }) => ({ importFrom })),
    )
  })

  it('is the day in the series\u2019 zone, while Cybond cannot repeat it and once it can', async () => {
    const zoned = (start: Date) => ({ dateTime: start.toISOString(), timeZone: 'Asia/Tokyo' })
    const late = 20 * 60
    const master = (rule: string): GoogleEvent => ({
      ...weekly('odd01', week(0, late), rule),
      start: zoned(week(0, late)),
      end: zoned(week(0, late + 30)),
    })
    await sync([master(UNREPEATABLE)], [child('odd01', week(1, late), week(1, late))])
    expect((await sessionAt(OWNER, week(1, late))).importDay).toBe(dayOf(at(8)))
    await sync([master('')])
    expect((await sessionAt(OWNER, week(1, late))).importDay).toBe(dayOf(at(8)))
  })
})

describe('a deleted imported session', () => {
  it('is recorded once, on every series of its Google series, by each way to delete', async () => {
    await sync([weekly('gym01', week(0)), weekly('gym01_R20300101T090000Z', week(20))])
    await remove(week(1))
    const single = [`${dayOf(week(1))} gym01`]
    expect(await skips(OWNER)).toEqual([single, single])
    const ids = [(await sessionAt(OWNER, week(2))).id, (await sessionAt(OWNER, week(3))).id]
    expect(await deleteEvents({ ids })).toEqual({ data: { count: 2 } })
    const all = [...single, `${dayOf(week(2))} gym01`, `${dayOf(week(3))} gym01`]
    expect((await skips(OWNER)).map((list) => [...list!].sort())).toEqual([all, all])

    // Back by hand in the database, and deleted again: one entry still.
    await db.insert(events).values({
      userId: OWNER,
      title: 'Gym',
      startAt: week(1),
      endAt: week(1, TEN),
      importKeys: ['gym01'],
      importDay: dayOf(week(1)),
    })
    await remove(week(1))
    expect((await skips(OWNER)).map((list) => [...list!].sort())).toEqual([all, all])
  })

  it.each<[string, (id: string) => Promise<unknown>]>([
    ['the app\u2019s dialog', (id) => deleteEvent({ id })],
    ['a selection of one', (id) => deleteEvents({ ids: [id] })],
    ['Cy', (id) => deleteChatEvent(OWNER, id, 'counted')],
    ['the phone app', (id) => deleteAppEventFor(OWNER, id, { scope: 'event' })],
    [
      'a connected app',
      async (id) => {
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
        return connection.request('tools/call', {
          name: 'delete_event',
          arguments: { id, scope: 'this' },
        })
      },
    ],
  ])('is recorded the same when deleted by %s, and stays away', async (_by, deleteIt) => {
    await sync([weekly('gym01', week(0))])
    const { id } = await sessionAt(OWNER, week(2))
    await deleteIt(id)
    expect(await skips(OWNER)).toEqual([[`${dayOf(week(2))} gym01`]])
    await sync([weekly('gym01', week(0), '', { summary: 'Gym again' })])
    expect(await starts(OWNER)).toEqual(without([2]))
  })

  it('records nothing for the person\u2019s own, a day not known, or a one-off', async () => {
    await sync([weekly('gym01', week(0)), item('single01', at(3))])
    await db
      .update(events)
      .set({ importDay: null })
      .where(eq(events.startAt, week(1)))
    await createEventFor(OWNER, {
      title: 'Own',
      startAt: at(4).toISOString(),
      endAt: at(4, TEN).toISOString(),
    })
    for (const start of [week(1), at(3), at(4)]) await remove(start)
    expect(await skips(OWNER)).toEqual([null])
  })

  it('reaches no other person\u2019s list', async () => {
    const google = weekly('gym01', week(0))
    await sync([google])
    await syncWith(read, OTHER, [google])
    await remove(week(1))
    expect(await skips(OTHER)).toEqual([null])
    await syncWith(read, OTHER, [weekly('gym01', week(0, TEN))])
    expect(await starts(OTHER)).toEqual(weeks(0, WEEKS, TEN))
    expect(await starts(OWNER)).toEqual(without([1]))
  })

  it('stays away after each change in Google, and the others stand', async () => {
    await sync([weekly('gym01', week(0))])
    await remove(week(1))
    await remove(week(4))
    await sync([weekly('gym01', week(0), '', { summary: 'Gym class' })])
    expect(await starts(OWNER)).toEqual(without([1, 4]))
    await sync([weekly('gym01', week(0, TEN))])
    expect(await starts(OWNER)).toEqual(without([1, 4], TEN))
    await generateEvents(OWNER)
    expect(await starts(OWNER)).toEqual(without([1, 4], TEN))

    // Mondays and Wednesdays now.
    await sync([weekly('gym01', week(0, TEN), ';BYDAY=MO,WE')])
    const wednesdays = weeks(0, WEEKS).map((_, n) => at(n * 7 + 2, TEN).toISOString())
    expect(await starts(OWNER)).toEqual([...without([1, 4], TEN), ...wednesdays].sort())
  })

  it('stays away after "this and following" in Google', async () => {
    await sync([weekly('gym01', week(0))])
    await remove(week(1))
    await remove(week(4))
    await sync([
      weekly('gym01', week(0), `;UNTIL=${ical(week(3, NINE - 1))}`),
      weekly(`gym01_R${ical(week(3))}`, week(3, TEN)),
    ])
    const later = weeks(3, WEEKS, TEN).filter((_, n) => n !== 1)
    expect(await starts(OWNER)).toEqual([...weeks(0, 3).filter((_, n) => n !== 1), ...later])
  })

  it('stays away after a rule edit and a move in Cybond', async () => {
    await sync([weekly('gym01', week(0))])
    await remove(week(1))
    const { id } = await sessionAt(OWNER, week(2))
    // Over midnight: Tuesdays 01:00 stand for Google's Mondays.
    const night = 25 * 60
    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: id,
        startAt: week(2, night).toISOString(),
        endAt: week(2, night + 30).toISOString(),
      }),
    ).not.toHaveProperty('error')
    await generateEvents(OWNER)
    expect(await starts(OWNER)).toEqual(without([1], night))
    const seriesId = await linkedSeries(OWNER, 'gym01')
    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        freq: 'weekly',
        weekdays: [2],
        startMinutes: 180,
        durationMin: 30,
        timeZone: 'UTC',
      }),
    ).not.toHaveProperty('error')
    expect(await starts(OWNER)).toEqual(without([1], 24 * 60 + 180))
  })

  it('stays away when it is the session by which the person moved the series', async () => {
    const google = weekly('gym01', week(0))
    await sync([google])
    const wednesday = at(2 * 7 + 2)
    const { id } = await sessionAt(OWNER, week(2))
    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: id,
        startAt: wednesday.toISOString(),
        endAt: new Date(wednesday.getTime() + 30 * 60_000).toISOString(),
      }),
    ).not.toHaveProperty('error')
    // It keeps the day it was made for, and Google's edit gives the series its days again.
    await remove(wednesday)
    await sync([weekly('gym01', week(0), '', { location: 'Hall' })])
    await generateEvents(OWNER)
    expect(await starts(OWNER)).toEqual(without([2]))
  })

  it('stays away when Google changes that day alone, on whatever day it now is', async () => {
    await sync([weekly('gym01', week(0))])
    await remove(week(1))
    await sync([child('gym01', week(1), at(9))])
    expect(await starts(OWNER)).toEqual(without([1]))
  })

  it('stays away beside an extra date Google adds that day, which nobody deleted', async () => {
    await sync([weekly('gym01', week(0))])
    await remove(week(1))
    const extra = weekly('gym01', week(0), '', {
      recurrence: ['RRULE:FREQ=WEEKLY', `RDATE:${ical(week(1, TEN))}`],
    })
    const beside = [...without([1]), week(1, TEN).toISOString()].sort()
    await sync([extra])
    expect(await starts(OWNER)).toEqual(beside)
    // With a session on that day the deleted one may come back; the extra one never goes.
    await sync([{ ...extra, etag: '"again"' }])
    expect(await starts(OWNER)).toEqual(expect.arrayContaining(beside))
  })

  it('stays away once Google\u2019s series is one Cybond cannot repeat, and back', async () => {
    await sync([weekly('gym01', week(0))])
    await remove(week(1))
    const instances = Array.from({ length: WEEKS }, (_, n) => child('gym01', week(n), week(n)))
    await sync([weekly('gym01', week(0), UNREPEATABLE)], instances)
    expect(await starts(OWNER)).toEqual(without([1]))
    await sync([weekly('gym01', week(0))])
    expect(await starts(OWNER)).toEqual(without([1]))
  })

  it.each([
    ['the person gave the series another time', 22 * 60, 6 * 60],
    ['Google moves it past midnight', 9 * 60, undefined],
  ])('takes no other day along in a calendar of another zone once %s', async (_, from, edit) => {
    // Midnight to 02:00 in Johannesburg is the day before in the calendar's own zone.
    const zone = 'Africa/Johannesburg'
    const daily = (rule: string, minutes: number): GoogleEvent => ({
      ...item('gym01', at(-1, minutes), { recurrence: [`RRULE:FREQ=DAILY${rule}`] }),
      start: { dateTime: at(-1, minutes).toISOString(), timeZone: zone },
      end: { dateTime: at(-1, minutes + 30).toISOString(), timeZone: zone },
    })
    await sync([daily('', from)])
    await remove(at(4, from))
    if (edit !== undefined) {
      const id = await linkedSeries(OWNER, 'gym01')
      expect(await updateSeriesFor(OWNER, { id, startMinutes: edit })).not.toHaveProperty('error')
    }
    // Midnight there, so each stands for the day after its own in UTC.
    const late = 22 * 60
    const nights = Array.from({ length: 9 }, (_x, n) => at(n - 1, late))
    await sync(
      [daily(';BYHOUR=0', late)],
      nights.map((night) => child('gym01', night, night)),
    )
    const gone = edit === undefined ? at(3, late) : at(4, late)
    expect(await starts(OWNER, at(7, 0))).toEqual(
      nights
        .slice(1, 8)
        .filter((night) => night.getTime() !== gone.getTime())
        .map((night) => night.toISOString()),
    )
  })

  describe('near midnight, in a series of another zone than the calendar', () => {
    const zone = 'Africa/Johannesburg'
    // Midnight there, and an hour later once Google changes the later part.
    const late = 22 * 60
    const nightly = (id: string, first: Date, rule = ''): GoogleEvent => ({
      ...item(id, first, { recurrence: [`RRULE:FREQ=DAILY${rule}`] }),
      start: { dateTime: first.toISOString(), timeZone: zone },
      end: { dateTime: new Date(first.getTime() + 30 * 60_000).toISOString(), timeZone: zone },
    })
    const head = (end: Date) => nightly('gym01', at(-1, late), `;UNTIL=${ical(end)}`)
    const part = `gym01_R${ical(at(3, late))}`
    /** The series cut at day 3, its later part one Cybond cannot repeat. */
    const syncCut = () => {
      const nights = Array.from({ length: 6 }, (_, n) => at(n + 3, late))
      const originals = nights.map((night) =>
        child(part, night, night, {
          originalStartTime: { dateTime: night.toISOString(), timeZone: zone },
        }),
      )
      return sync([head(at(3, 0)), nightly(part, at(3, late), ';BYHOUR=0')], originals)
    }
    /** The nights of the later part once Cybond can repeat it, an hour later. */
    const repeated = async () => {
      await sync([head(at(3, 0)), nightly(part, at(3, late + 60))])
      return (await starts(OWNER, at(9, 0))).slice(3)
    }
    const nightsOf = (days: readonly number[]) =>
      days.map((day) => at(day, late + 60).toISOString())

    it('is noted at its day there, where Cybond cannot repeat its part', async () => {
      await syncCut()
      await remove(at(5, late))
      expect(await repeated()).toEqual(nightsOf([3, 4, 6, 7, 8]))
    })

    it('takes no other night along when it was imported before its day was kept', async () => {
      await syncCut()
      await db.update(events).set({ importKeys: null, importDay: null })
      await db.update(eventSeries).set({ importFrom: null })
      await runStatements(migrationStatements('0072_import_origin').slice(FILLS_FROM))
      await remove(at(5, late))
      // The deleted night may come back once. The ones beside it must stay.
      expect(await repeated()).toEqual(nightsOf([3, 4, 5, 6, 7, 8]))
    })

    it('takes no other night along when Google made it a single event', async () => {
      // Further ahead than sessions are made, so no session stands beside it yet.
      const far = 80
      const single = `gym01_R${ical(at(far, late))}`
      await sync([head(at(far, 0)), item(single, at(far, late))])
      await remove(at(far, late))
      vi.useFakeTimers({ toFake: ['Date'], now: at(far - 7) })
      await generateEvents(OWNER)
      const last = [far - 3, far - 2, far - 1].map((day) => at(day, late).toISOString())
      expect((await starts(OWNER, at(far + 1, 0))).slice(-last.length)).toEqual(last)
    })
  })

  it('comes back with the new time once Google gives the series more times a day', async () => {
    const ELEVEN = NINE + 120
    await sync([weekly('gym01', week(0))])
    await remove(week(1))
    const instances = Array.from({ length: WEEKS }, (_, n) => [
      child('gym01', week(n), week(n)),
      child('gym01', week(n, ELEVEN), week(n, ELEVEN)),
    ]).flat()
    await sync([weekly('gym01', week(0), UNREPEATABLE)], instances)
    expect(await starts(OWNER)).toEqual([...without([]), ...without([], ELEVEN)].sort())
  })

  it('comes back when Google gives the series a zone that reads its day otherwise', async () => {
    const late = 23 * 60
    const daily = (zone: string): GoogleEvent => ({
      ...item('daily01', at(0, late), { recurrence: ['RRULE:FREQ=DAILY'] }),
      start: { dateTime: at(0, late).toISOString(), timeZone: zone },
      end: { dateTime: at(0, late + 30).toISOString(), timeZone: zone },
    })
    await sync([daily('UTC')])
    await remove(at(5, late))
    await sync([daily('UTC')])
    expect(await starts(OWNER, at(9, 0))).not.toContain(at(5, late).toISOString())
    // 08:00 the next day there: which of two days was deleted is no longer certain.
    await db
      .update(events)
      .set({ status: 'completed' })
      .where(eq(events.startAt, at(3, late)))
    await sync([daily('Asia/Tokyo')])
    const everyDay = Array.from({ length: 9 }, (_, n) => at(n, late).toISOString())
    expect(await starts(OWNER, at(9, 0))).toEqual(everyDay)
    expect((await sessionAt(OWNER, at(3, late))).importDay).toBeNull()
    expect((await sessionAt(OWNER, at(4, late))).importDay).toBe(dayOf(at(5)))
  })
})

describe('two sessions of a series on one day', () => {
  const both = () =>
    weekly('gym01', week(0), '', {
      recurrence: ['RRULE:FREQ=WEEKLY', `RDATE:${ical(week(1, TEN))}`],
    })

  it('keeps the other through every rebuild once one is deleted', async () => {
    await sync([both()])
    await remove(week(1))
    expect(await skips(OWNER)).toEqual([null])
    for (let run = 0; run < 2; run++) {
      await sync([both()])
      expect(await starts(OWNER)).toContain(week(1, TEN).toISOString())
    }
  })

  it('keeps the extra one away by its own link, and the rest of the series', async () => {
    await sync([both()])
    await remove(week(1, TEN))
    expect(await skips(OWNER)).toEqual([null])
    for (let run = 0; run < 2; run++) {
      await sync([both()])
      await generateEvents(OWNER)
      expect(await starts(OWNER)).toEqual(without([]))
    }
  })

  it.each(['one by one', 'at once'])('keeps both away once both are deleted, %s', async (how) => {
    await sync([both()])
    const starting = [week(1), week(1, TEN)]
    if (how === 'at once') {
      const ids = await Promise.all(starting.map(async (s) => (await sessionAt(OWNER, s)).id))
      expect(await deleteEvents({ ids })).toEqual({ data: { count: 2 } })
    } else for (const start of starting) await remove(start)
    expect(await skips(OWNER)).toEqual([[`${dayOf(week(1))} gym01`]])
    for (let run = 0; run < 2; run++) {
      await sync([both()])
      expect(await starts(OWNER)).toEqual(without([1]))
    }
  })
})

/** A second time of the day a person adds, on `weekdays` alone when named. */
const TWO = 14 * 60
const added = (weekdays?: [number, ...number[]]) => [
  { slot: 1, startMinutes: TWO, durationMin: 30, ...(weekdays && { weekdays }) },
]

describe('a time the person adds to a series no Google series writes any more', () => {
  /** Mondays and Tuesdays, `gone` deleted, its link gone. */
  async function carriedOn(gone: Date): Promise<string> {
    await sync([weekly('gym01', week(0), '', { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,TU'] })])
    await remove(gone)
    const id = await linkedSeries(OWNER, 'gym01')
    await db.update(googleEventLinks).set({ state: 'detached' })
    return id
  }
  const save = async (id: string, fields: object) =>
    expect(await updateSeriesFor(OWNER, { id, ...fields })).not.toHaveProperty('error')
  const tuesday = (n: number, minutes = NINE) => at(n * 7 + 1, minutes)

  it('stands on every day, the one of a deleted session too', async () => {
    const id = await carriedOn(week(1))
    await save(id, { slots: added(), expectedSlots: [] })
    expect(await starts(OWNER)).toEqual(expect.arrayContaining(weeks(0, WEEKS, TWO)))
  })

  it('stands on a weekday it is given later, the one of a deleted session too', async () => {
    const id = await carriedOn(tuesday(6))
    await save(id, { slots: added([1]), expectedSlots: [] })
    await remove(tuesday(1))
    expect(await skips(OWNER)).toEqual([[`${dayOf(tuesday(1))} gym01`]])
    await save(id, { slots: added([1, 2]), expectedSlots: added([1]) })
    expect(await starts(OWNER)).toContain(tuesday(1, TWO).toISOString())
  })

  it('stays away with the rest of a day deleted since', async () => {
    const id = await carriedOn(week(1))
    await save(id, { slots: added(), expectedSlots: [] })
    await remove(week(2))
    await remove(week(2, TWO))
    await save(id, { slots: added(), expectedSlots: added(), startMinutes: TEN })
    const days = (await starts(OWNER)).map((start) => start.slice(0, 10))
    expect(days).not.toContain(dayOf(week(2)))
    expect(days).toContain(dayOf(week(3)))
  })
})

describe('a bulk delete beside a rebuild of the same series', () => {
  it('waits for it, and neither is refused', async () => {
    await sync([weekly('gym01', week(0))])
    const id = await linkedSeries(OWNER, 'gym01')
    const session = await sessionAt(OWNER, week(1))
    // A rebuild takes its series first, its sessions after.
    const { sent, refused } = holdAfter('update "event_series"', () => true)
    const rebuild = db.batch([
      db.update(eventSeries).set({ title: 'Gym' }).where(eq(eventSeries.id, id)),
      db.update(events).set({ color: 'blue' }).where(eq(events.seriesId, id)),
    ])
    const [, answer] = await Promise.all([rebuild, deleteEvents({ ids: [session.id] })])
    expect(sent()).toBe(true)
    expect(refused).toEqual([])
    expect(answer).toEqual({ data: { count: 1 } })
    expect(await skips(OWNER)).toEqual([[`${dayOf(week(1))} gym01`]])
  })
})

describe('every day of the near weeks stands', () => {
  it('after "this and following", a part changed back, and parts that swap forms', async () => {
    await sync([weekly('gym01', week(0))])
    const first = (until = 3) => weekly('gym01', week(0), `;UNTIL=${ical(week(until, NINE - 1))}`)
    const second = `gym01_R${ical(week(3))}`
    await sync([first(), weekly(second, week(3, TEN))])
    const split = [...weeks(0, 3), ...weeks(3, WEEKS, TEN)]
    expect(await starts(OWNER)).toEqual(split)
    await sync([first(), weekly(second, week(3))])
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    const instances = Array.from({ length: WEEKS - 3 }, (_, n) =>
      child(second, week(n + 3), week(n + 3)),
    )
    await sync([first(), weekly(second, week(3), UNREPEATABLE)], instances)
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    await sync([first(), weekly(second, week(3))])
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    await generateEvents(OWNER)
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
  })
})

describe('text written into the sessions of an imported series', () => {
  it('marks a session of it that had no mark, and none of the person\u2019s own', async () => {
    await sync([weekly('gym01', week(0))])
    await db.update(events).set({ importKeys: null, importDay: null })
    const { id } = await sessionAt(OWNER, week(1))
    expect(
      await updateSeriesOccurrencesFor(OWNER, { eventId: id, fields: { title: 'Class' } }),
    ).not.toHaveProperty('error')
    const rows = await sessions(OWNER)
    expect(rows.every((row) => row.importKeys?.length === 0)).toBe(true)

    await db.execute(sql`UPDATE event_series SET import_from = NULL`)
    await db.update(events).set({ importKeys: null })
    await updateSeriesOccurrencesFor(OWNER, { eventId: id, fields: { title: 'Own class' } })
    expect((await sessions(OWNER)).every((row) => row.importKeys === null)).toBe(true)
  })
})

it('uses whole days', () => expect(week(1).getTime() - week(0).getTime()).toBe(7 * MS_PER_DAY))
