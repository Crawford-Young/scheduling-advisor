import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Restore and the imported days a person deleted, against a real Postgres
// (cybond-specs#91, docs/agents/google-import.md): each comes back once, and
// nothing else does. Only `next/cache`, `server-only` and the Google read client
// are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(),
  listGoogleEventsByUid: vi.fn(async () => []),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks } from '@/db/schema'
import { googleDay, importSkip } from '@/lib/import-origin'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { mergeSeriesFor } from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import { restoreImport, setImportCalendarSelected } from '@/server/google-import/manage'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'
import {
  addPerson,
  at,
  CALENDAR,
  child,
  dayOf,
  ical,
  item,
  linkedSeries,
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

const OWNER = '91000000-0000-4000-8000-000000000001'
const TEN = NINE + 60
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const NOON = 12

const sync = (...items: readonly GoogleEvent[]) => syncWith(read, OWNER, items)
const restore = () => restoreImport(OWNER, CALENDAR, new Date())
const skipOf = (start: Date, key = 'gym01') => importSkip(dayOf(start), key)

async function remove(start: Date): Promise<void> {
  const { id } = await sessionAt(OWNER, start)
  expect(await deleteEventFor(OWNER, { id })).toEqual({ data: { success: true } })
}

/** Stores the person's list as it is, whoever wrote it. */
const setSkips = (importSkips: string[]) => db.update(eventSeries).set({ importSkips })

/** Everything that runs after a Restore, twice: what stands then stays. */
async function settle(...items: readonly GoogleEvent[]): Promise<void> {
  for (let run = 0; run < 2; run++) {
    await sync(...items)
    await generateEvents(OWNER)
  }
}

beforeEach(async () => {
  await resetDatabase()
  await addPerson(OWNER, 'restore-owner')
})

afterEach(() => {
  read.listGoogleEvents.mockReset()
  read.listGoogleInstances.mockReset()
})

describe('Restore', () => {
  it('brings each deleted day back once, as Google has it, and leaves the rest', async () => {
    const google = weekly('gym01', week(0))
    await sync(google)
    const edited = await sessionAt(OWNER, week(3))
    await updateEventFor(OWNER, { id: edited.id, title: 'Mine' })
    await remove(week(1))
    await remove(week(4))
    const stored = async () =>
      (
        await db
          .select({ mark: eventSeries.generatedThrough, etag: googleEventLinks.etag })
          .from(eventSeries)
          .innerJoin(googleEventLinks, eq(googleEventLinks.seriesId, eventSeries.id))
      )[0]
    const before = await stored()

    await restore()
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    expect(await skips(OWNER)).toEqual([null])
    expect(await stored()).toEqual(before)
    const back = await sessionAt(OWNER, week(1))
    expect(back).toMatchObject({ title: 'Gym', importKeys: ['gym01'], importDay: dayOf(week(1)) })
    expect((await sessionAt(OWNER, week(3))).title).toBe('Mine')

    await settle(google)
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    await remove(week(1))
    expect(await skips(OWNER)).toEqual([[skipOf(week(1))]])
  })

  it('brings a day back once when it runs twice at the same time', async () => {
    await sync(weekly('gym01', week(0)))
    await remove(week(1))
    await Promise.all([restore(), restore(), restore()])
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    await restore()
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
  })

  it('brings back the days of a part Google cut off, on the part that has them now', async () => {
    const parts = [
      weekly('gym01', week(0), `;UNTIL=${ical(week(3, NINE - 1))}`),
      weekly(`gym01_R${ical(week(3))}`, week(3, TEN)),
    ]
    await sync(weekly('gym01', week(0)))
    await remove(week(1))
    await remove(week(4))
    await sync(...parts)
    await restore()
    const both = [...weeks(0, 3), ...weeks(3, WEEKS, TEN)]
    expect(await starts(OWNER)).toEqual(both)
    expect(await skips(OWNER)).toEqual([null, null])
    await settle(...parts)
    expect(await starts(OWNER)).toEqual(both)
  })

  it('brings a deleted day Google moved back where Google has it', async () => {
    const google = [weekly('gym01', week(0)), child('gym01', week(1), at(9))]
    await sync(google[0]!)
    await remove(week(1))
    await sync(...google)
    expect(await starts(OWNER)).not.toContain(at(9).toISOString())
    await restore()
    await settle(...google)
    const others = weeks(0, WEEKS).filter((_, n) => n !== 1)
    expect(await starts(OWNER)).toEqual([...others, at(9).toISOString()].sort())
  })

  // Unpicking a calendar lets go of its series for good: picked again, the series
  // stands without its link, and Restore brings its days back all the same.
  describe('on a series whose calendar was unpicked', () => {
    const pick = (selected: boolean) =>
      setImportCalendarSelected(OWNER, CALENDAR, selected, new Date())
    const pickAgain = async () => {
      await pick(false)
      await pick(true)
    }

    it('brings the day back once, whatever runs after', async () => {
      const google = weekly('gym01', week(0))
      await sync(google)
      await remove(week(1))
      await pickAgain()
      await settle(google)
      expect(await starts(OWNER)).toEqual(weeks(0, WEEKS).toSpliced(1, 1))

      await restore()
      expect(await skips(OWNER)).toEqual([null])
      expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
      await settle(google)
      await restore()
      await settle(google)
      expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    })

    it('brings it back once when it runs twice at the same time', async () => {
      const google = weekly('gym01', week(0))
      await sync(google)
      await remove(week(1))
      await pickAgain()
      await Promise.all([restore(), restore(), restore()])
      await settle(google)
      expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    })

    it('brings it back while the calendar is not picked, and once it is again', async () => {
      const google = weekly('gym01', week(0))
      await sync(google)
      await remove(week(1))
      await pick(false)
      await restore()
      expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
      await pick(true)
      await settle(google)
      expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    })

    it('brings it back at the time the person gave the series since', async () => {
      const google = weekly('gym01', week(0))
      await sync(google)
      await remove(week(1))
      await pickAgain()
      const { seriesId } = await sessionAt(OWNER, week(0))
      await updateSeriesFor(OWNER, { id: seriesId!, startMinutes: TEN })
      expect(await starts(OWNER)).toEqual(weeks(0, WEEKS, TEN).toSpliced(1, 1))
      await restore()
      await settle(google)
      expect(await starts(OWNER)).toEqual(weeks(0, WEEKS, TEN))
    })

    // The series no longer follows Google: the day stands where its own rule has it.
    it('brings back a day Google had moved, where the series has it', async () => {
      const google = [weekly('gym01', week(0)), child('gym01', week(1), at(9))]
      await sync(...google)
      await remove(at(9))
      await pickAgain()
      await restore()
      await settle(...google)
      expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
    })

    it('keeps a session the person had hidden hidden', async () => {
      const google = weekly('gym01', week(0))
      await sync(google)
      const { id, seriesId } = await sessionAt(OWNER, week(1))
      await db.update(eventSeries).set({ visibility: 'public' })
      await db.update(events).set({ visibility: 'public' })
      await updateEventFor(OWNER, { id, visibility: 'private' })
      await remove(week(1))
      await pickAgain()
      await restore()
      const shared = await db
        .select({ startAt: events.startAt, visibility: events.visibility })
        .from(events)
        .where(eq(events.seriesId, seriesId!))
      const at1 = shared.filter(({ startAt }) => startAt!.getTime() === week(1).getTime())
      expect(at1.map(({ visibility }) => visibility)).toEqual(['private'])
    })

    // So no series Restore reads is one merged into another, which ended there.
    it('never meets a merged one: a link, live or not, keeps a series out of a merge', async () => {
      await sync(weekly('gym01', week(0)), weekly('swim01', at(1)))
      await remove(week(1))
      await pickAgain()
      const ids = [await linkedSeries(OWNER, 'gym01'), await linkedSeries(OWNER, 'swim01')]
      const merged = await mergeSeriesFor(OWNER, { seriesIds: ids, title: 'Both' })
      expect(merged).toEqual({ error: expect.stringContaining('comes from Google Calendar.') })
    })
  })

  it('makes nothing on a series Google has deleted since', async () => {
    const google = weekly('gym01', week(0))
    await sync(google)
    await remove(week(1))
    const gone = { ...google, etag: '"gone"', status: 'cancelled' }
    await sync(gone)
    expect(await starts(OWNER)).toEqual([])
    await restore()
    await settle(gone)
    expect(await starts(OWNER)).toEqual([])
  })

  it('brings a day back once after Google gave the series a rule Cybond does not keep', async () => {
    await sync(weekly('gym01', week(0)))
    await remove(week(1))
    const other = weekly('gym01', week(0), ';INTERVAL=1;BYDAY=MO;BYHOUR=9,11')
    const days = Array.from({ length: WEEKS }, (_, n) => child('gym01', week(n), week(n)))
    const run = () => syncWith(read, OWNER, [other], days)
    await run()
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS).toSpliced(1, 1))
    await restore()
    for (let n = 0; n < 2; n++) {
      await run()
      await generateEvents(OWNER)
    }
    expect(await starts(OWNER)).toEqual(weeks(0, WEEKS))
  })

  it('makes nothing before a series that starts in three weeks', async () => {
    const google = weekly('gym01', week(3))
    await sync(google)
    const all = await starts(OWNER)
    expect(all[0]).toBe(week(3).toISOString())
    await remove(week(4))
    await setSkips([skipOf(week(1)), skipOf(week(4))])
    await restore()
    expect(await starts(OWNER)).toEqual(all)
    await settle(google)
    expect(await starts(OWNER)).toEqual(all)
  })

  it('makes no twin of a Fixed session kept at its old time', async () => {
    await sync(weekly('gym01', week(0)))
    const { id } = await sessionAt(OWNER, week(2))
    await db.update(events).set({ fixed: true }).where(eq(events.id, id))
    await remove(week(1))
    const google = weekly('gym01', week(0, TEN))
    await sync(google)
    await setSkips([skipOf(week(1)), skipOf(week(2))])
    await restore()
    const all = weeks(0, WEEKS, TEN).map((start, n) => (n === 2 ? week(2).toISOString() : start))
    expect(await starts(OWNER)).toEqual(all)
  })

  it('makes no second session today beside one that has begun', async () => {
    // A zone where it is about noon, so an hour either way is today.
    const now = Math.floor(Date.now() / MS_PER_MINUTE) * MS_PER_MINUTE
    const ahead = NOON - new Date(now).getUTCHours()
    const zone = ahead === 0 ? 'UTC' : `Etc/GMT${ahead > 0 ? '-' : '+'}${Math.abs(ahead)}`
    const daily = (startMs: number): GoogleEvent => ({
      ...item('daily01', new Date(startMs), { recurrence: ['RRULE:FREQ=DAILY'] }),
      start: { dateTime: new Date(startMs).toISOString(), timeZone: zone },
      end: { dateTime: new Date(startMs + MS_PER_HOUR / 2).toISOString(), timeZone: zone },
    })
    const tomorrow = new Date(now + 24 * MS_PER_HOUR)
    await sync(daily(now + MS_PER_HOUR))
    // It has begun since.
    await db
      .update(events)
      .set({ startAt: new Date(now - MS_PER_HOUR), endAt: new Date(now - MS_PER_HOUR / 2) })
      .where(eq(events.startAt, new Date(now + MS_PER_HOUR)))
    await sync(daily(now + 2 * MS_PER_HOUR))
    const today = async () =>
      (await sessions(OWNER))
        .map(({ start }) => start)
        .filter((start) => start < new Date(now + 12 * MS_PER_HOUR).toISOString())
    const begun = [new Date(now - MS_PER_HOUR).toISOString()]
    expect(await today()).toEqual(begun)
    await setSkips([
      importSkip(googleDay(new Date(now), zone), 'daily01'),
      importSkip(googleDay(tomorrow, zone), 'daily01'),
    ])
    await restore()
    expect(await today()).toEqual(begun)
  })

  it('brings a day back beside a session moved off it before moves were noted', async () => {
    const google = weekly('gym01', week(0))
    await sync(google)
    const { id } = await sessionAt(OWNER, week(1))
    await db
      .update(events)
      .set({ startAt: at(9), endAt: at(9, TEN), importDay: null, movedFromAt: null })
      .where(eq(events.id, id))
    await sync(weekly('gym01', week(0), '', { location: 'Hall' }))
    const moved = [...weeks(0, WEEKS), at(9).toISOString()].sort()
    expect(await starts(OWNER)).toContain(week(1).toISOString())
    await remove(week(1))
    await restore()
    const now = await starts(OWNER)
    expect(now.filter((start) => start === week(1).toISOString())).toHaveLength(1)
    expect(moved).toEqual(expect.arrayContaining(now))
  })

  it('leaves another person\u2019s days alone', async () => {
    const other = '91000000-0000-4000-8000-000000000002'
    await addPerson(other, 'restore-other')
    for (const user of [OWNER, other]) await syncWith(read, user, [weekly('gym01', week(0))])
    const { id } = await sessionAt(other, week(1))
    await deleteEventFor(other, { id })
    await restore()
    expect(await skips(other)).toEqual([[skipOf(week(1))]])
    expect((await sessions(other)).length).toBe(WEEKS - 1)
  })
})
