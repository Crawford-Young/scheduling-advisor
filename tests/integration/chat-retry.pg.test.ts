import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// What a Retry of a cut-off Cy reply reads (docs/agents/testing-and-qa.md,
// "Postgres integration tests"). `events` and `event_series` stamps are naive
// columns holding UTC and `measure_entries` ones carry a zone, so only a real
// Postgres shows each compared with `since` as the same instant. The process
// runs in a zone that is not UTC, where a local-time read or write would show.

vi.mock('server-only', () => ({}))

import { sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  eventSeries,
  events,
  googleEventLinks,
  googleImportCalendars,
  measureEntries,
  measures,
  users,
} from '@/db/schema'
import {
  eventUpdatedAt,
  readChangesSince,
  savedEventSince,
  savedSeriesSince,
} from '@/server/queries/chat-retry'
import { getEntriesLoggedSinceFor } from '@/server/queries/goals'
import { resetDatabase } from '../e2e/support/database'

// The measure read binds the session user.
vi.mock('@/auth', () => ({ auth: async () => ({ user: { id: OWNER } }) }))

const OWNER = '7a000000-0000-4000-8000-00000000007a'
const OTHER = '7b000000-0000-4000-8000-00000000007b'
const MISSING = '7c000000-0000-4000-8000-00000000007c'
const CALENDAR = 'person@example.test'
const PROCESS_TIME_ZONE = 'America/New_York'
const DURATION_MIN = 45

const SINCE = new Date('2031-03-12T15:30:00.250Z')
const JUST_BEFORE = new Date(SINCE.getTime() - 1)
const LONG_BEFORE = new Date('2031-03-01T09:00:00.000Z')
const LATER = new Date('2031-03-12T15:31:00.000Z')
const START = new Date('2031-03-14T18:00:00.000Z')
const DAY = '2031-03-12'

const originalTimeZone = process.env.TZ

async function addEvent(values: Partial<typeof events.$inferInsert> = {}): Promise<string> {
  const startAt = values.startAt ?? START
  const createdAt = values.createdAt ?? SINCE
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      title: 'Strength',
      startAt,
      endAt: new Date(startAt.getTime() + DURATION_MIN * 60_000),
      createdAt,
      updatedAt: createdAt,
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
}

async function addSeries(values: Partial<typeof eventSeries.$inferInsert> = {}): Promise<string> {
  const createdAt = values.createdAt ?? SINCE
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Morning run',
      freq: 'weekly',
      weekdays: [1, 3],
      startMinutes: 420,
      durationMin: DURATION_MIN,
      startsAt: START,
      createdAt,
      updatedAt: createdAt,
      ...values,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

async function addMeasure(userId: string = OWNER): Promise<string> {
  const [row] = await db
    .insert(measures)
    .values({ userId, name: 'Pages read', dimension: 'free', freeUnit: 'pages' })
    .returning({ id: measures.id })
  return row!.id
}

async function addEntry(
  measureId: string,
  values: Partial<typeof measureEntries.$inferInsert> = {},
): Promise<string> {
  const [row] = await db
    .insert(measureEntries)
    .values({
      userId: OWNER,
      measureId,
      value: 12.5,
      localDate: DAY,
      occurredAt: SINCE,
      source: 'cy',
      createdAt: SINCE,
      ...values,
    })
    .returning({ id: measureEntries.id })
  return row!.id
}

async function importEvent(eventId: string): Promise<void> {
  await db.insert(googleEventLinks).values({
    userId: OWNER,
    calendarId: CALENDAR,
    googleEventId: eventId,
    kind: 'event',
    eventId,
    etag: 'etag',
  })
}

async function importSeries(seriesId: string): Promise<void> {
  await db.insert(googleEventLinks).values({
    userId: OWNER,
    calendarId: CALENDAR,
    googleEventId: seriesId,
    kind: 'series',
    seriesId,
    etag: 'etag',
  })
}

async function changedEvents(): Promise<readonly (readonly [string, string])[]> {
  const { events: changed } = await readChangesSince(OWNER, SINCE)
  return changed.map((event) => [event.id, event.change] as const)
}

beforeAll(async () => {
  process.env.TZ = PROCESS_TIME_ZONE
  await resetDatabase()
})

afterAll(() => {
  process.env.TZ = originalTimeZone
})

beforeEach(async () => {
  await db.delete(users).where(sql`${users.id} in (${OWNER}, ${OTHER})`)
  await db.insert(users).values([
    { id: OWNER, email: 'owner@example.test', name: 'Owner' },
    { id: OTHER, email: 'other@example.test', name: 'Other' },
  ])
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CALENDAR,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
})

describe('the process time zone', () => {
  it('is not UTC, so a stamp read or bound as local time would shift', () => {
    expect(new Date(SINCE).getTimezoneOffset()).not.toBe(0)
  })
})

describe('readChangesSince: events', () => {
  it('lists one added exactly at `since` with its fields, and not one added 1 ms before', async () => {
    const id = await addEvent({ allDay: true })
    await addEvent({ title: 'Earlier', createdAt: JUST_BEFORE })

    expect((await readChangesSince(OWNER, SINCE)).events).toEqual([
      { id, title: 'Strength', startAt: START, allDay: true, seriesId: null, change: 'added' },
    ])
  })

  it('lists one changed exactly at `since`, and not one changed 1 ms before', async () => {
    const id = await addEvent({ createdAt: LONG_BEFORE, updatedAt: SINCE })
    await addEvent({ createdAt: LONG_BEFORE, updatedAt: JUST_BEFORE })

    expect(await changedEvents()).toEqual([[id, 'changed']])
  })

  it('calls one added and then edited since the question added', async () => {
    const id = await addEvent({ createdAt: SINCE, updatedAt: LATER })

    expect(await changedEvents()).toEqual([[id, 'added']])
  })

  it('compares the database’s own insert stamp as the same clock', async () => {
    const before = new Date(Date.now() - 60_000)
    const after = new Date(Date.now() + 60_000)
    await db.insert(events).values({ userId: OWNER, title: 'Stamped by default', startAt: START })

    expect((await readChangesSince(OWNER, before)).events).toHaveLength(1)
    expect((await readChangesSince(OWNER, after)).events).toEqual([])
  })

  it('leaves out imported events, added or changed', async () => {
    await importEvent(await addEvent())
    await importEvent(await addEvent({ createdAt: LONG_BEFORE, updatedAt: LATER }))

    expect(await changedEvents()).toEqual([])
  })

  it('leaves out a marked event with no link left, and one of a marked series', async () => {
    await addEvent({ importKeys: ['gone'], importDay: '2031-03-14' })
    const seriesId = await addSeries({ importFrom: [], createdAt: LONG_BEFORE })
    await addEvent({ seriesId, createdAt: LONG_BEFORE, updatedAt: LATER })

    expect((await readChangesSince(OWNER, SINCE)).events).toEqual([])
  })

  it('leaves out the occurrences of an imported series', async () => {
    const seriesId = await addSeries({ createdAt: LONG_BEFORE })
    await importSeries(seriesId)
    await addEvent({ seriesId, createdAt: LONG_BEFORE, updatedAt: LATER })

    expect(await changedEvents()).toEqual([])
  })

  it('leaves out another person’s events', async () => {
    await addEvent({ userId: OTHER })
    await addEvent({ userId: OTHER, createdAt: LONG_BEFORE, updatedAt: LATER })

    expect(await changedEvents()).toEqual([])
  })

  it('lists an occurrence moved since, and not one generation made since', async () => {
    const seriesId = await addSeries({ createdAt: LONG_BEFORE })
    const moved = await addEvent({ seriesId, createdAt: LONG_BEFORE, updatedAt: SINCE })
    await addEvent({ seriesId, createdAt: LATER, updatedAt: LATER })

    const { events: changed } = await readChangesSince(OWNER, SINCE)

    expect(changed).toEqual([
      {
        id: moved,
        title: 'Strength',
        startAt: START,
        allDay: false,
        seriesId,
        change: 'changed',
      },
    ])
  })

  it('leaves out every occurrence of a series listed as new, an older event joined to it too', async () => {
    const seriesId = await addSeries()
    await addEvent({ seriesId, createdAt: SINCE })
    await addEvent({ seriesId, createdAt: LONG_BEFORE, updatedAt: LATER })

    expect(await changedEvents()).toEqual([])
  })

  it('orders them by start', async () => {
    const second = await addEvent()
    const first = await addEvent({ startAt: new Date('2031-03-13T18:00:00.000Z') })

    expect((await changedEvents()).map(([id]) => id)).toEqual([first, second])
  })
})

describe('readChangesSince: series', () => {
  it('lists one created exactly at `since` with its rule, and not one created 1 ms before', async () => {
    const id = await addSeries()
    await addSeries({ title: 'Earlier', createdAt: JUST_BEFORE })

    expect((await readChangesSince(OWNER, SINCE)).series).toEqual([
      {
        id,
        title: 'Morning run',
        freq: 'weekly',
        weekdays: [1, 3],
        dayOfMonth: null,
        nthOrdinal: null,
        nthWeekday: null,
        month: null,
        startMinutes: 420,
        durationMin: DURATION_MIN,
        until: null,
      },
    ])
  })

  it('never lists an older one as changed: the sweep restamps them', async () => {
    await addSeries({ createdAt: LONG_BEFORE, updatedAt: LATER })

    expect((await readChangesSince(OWNER, SINCE)).series).toEqual([])
  })

  it('leaves out a marked series with no link left', async () => {
    await addSeries({ importFrom: [{ key: 'gone' }] })

    expect((await readChangesSince(OWNER, SINCE)).series).toEqual([])
  })

  it('leaves out imported series and another person’s', async () => {
    await importSeries(await addSeries())
    await addSeries({ userId: OTHER })

    expect((await readChangesSince(OWNER, SINCE)).series).toEqual([])
  })
})

describe('getEntriesLoggedSinceFor', () => {
  it('lists one created exactly at `since`, not one 1 ms before or another person’s', async () => {
    const measureId = await addMeasure()
    await addEntry(measureId)
    await addEntry(measureId, { createdAt: JUST_BEFORE, updatedAt: LATER })
    await addEntry(await addMeasure(OTHER), { userId: OTHER })

    expect(await getEntriesLoggedSinceFor(OWNER, SINCE)).toEqual([
      {
        measureId,
        measureName: 'Pages read',
        dimension: 'free',
        freeUnit: 'pages',
        value: 12.5,
        localDate: DAY,
      },
    ])
  })
})

describe('savedEventSince', () => {
  const wanted = { title: '  strength ', startAt: START }

  it('finds the event created exactly at `since`, whatever its title’s case or its end', async () => {
    const id = await addEvent({ endAt: LATER })

    expect(await savedEventSince(OWNER, SINCE, wanted)).toEqual({
      id,
      title: 'Strength',
      startAt: START,
      endAt: LATER,
      allDay: false,
      seriesId: null,
    })
  })

  it('answers null for one created 1 ms before, even when edited since', async () => {
    await addEvent({ createdAt: JUST_BEFORE, updatedAt: LATER })

    expect(await savedEventSince(OWNER, SINCE, wanted)).toBeNull()
  })

  it('answers null for another title, start or person', async () => {
    await addEvent({ title: 'Stretch' })
    await addEvent({ startAt: new Date(START.getTime() + 1) })
    await addEvent({ userId: OTHER })

    expect(await savedEventSince(OWNER, SINCE, wanted)).toBeNull()
  })

  it('answers null for a marked event or series with no link left', async () => {
    await addEvent({ importKeys: [] })
    await addSeries({ importFrom: [] })

    expect(await savedEventSince(OWNER, SINCE, { title: 'Strength', startAt: START })).toBeNull()
    expect(
      await savedSeriesSince(OWNER, SINCE, {
        title: 'Morning run',
        freq: 'weekly',
        weekdays: [1, 3],
        dayOfMonth: null,
        startMinutes: 420,
        startsAt: START,
      }),
    ).toBeNull()
  })

  it('answers null for an imported event and an imported series’ occurrence', async () => {
    await importEvent(await addEvent())
    const seriesId = await addSeries()
    await importSeries(seriesId)
    await addEvent({ seriesId })

    expect(await savedEventSince(OWNER, SINCE, wanted)).toBeNull()
  })
})

describe('savedSeriesSince', () => {
  const wanted = {
    title: 'morning RUN',
    freq: 'weekly',
    weekdays: [3, 1],
    dayOfMonth: null,
    startMinutes: 420,
    startsAt: START,
  } as const

  it('finds the series created exactly at `since`, its weekdays in any order', async () => {
    const id = await addSeries()

    expect(await savedSeriesSince(OWNER, SINCE, wanted)).toMatchObject({
      id,
      title: 'Morning run',
      weekdays: [1, 3],
      startsAt: START,
    })
  })

  it('answers null for one created 1 ms before', async () => {
    await addSeries({ createdAt: JUST_BEFORE, updatedAt: LATER })

    expect(await savedSeriesSince(OWNER, SINCE, wanted)).toBeNull()
  })

  it('finds the monthly series by its day, past an older one on an nth weekday', async () => {
    const monthly = { freq: 'monthly', weekdays: null } as const
    await addSeries({ ...monthly, nthOrdinal: 2, nthWeekday: 1 })
    await addSeries({ ...monthly, dayOfMonth: 10 })
    const wantedMonthly = { ...wanted, ...monthly, dayOfMonth: 9 }
    expect(await savedSeriesSince(OWNER, SINCE, wantedMonthly)).toBeNull()

    const id = await addSeries({ ...monthly, dayOfMonth: 9, createdAt: LATER })
    expect(await savedSeriesSince(OWNER, SINCE, wantedMonthly)).toMatchObject({ id })
  })

  it('answers null when any part of the rule, the title or the person differs', async () => {
    await addSeries({ title: 'Evening run' })
    await addSeries({ freq: 'daily' })
    await addSeries({ weekdays: [1, 3, 5] })
    await addSeries({ startMinutes: 421 })
    await addSeries({ startsAt: LATER })
    await addSeries({ startsAt: null })
    await addSeries({ userId: OTHER })
    await importSeries(await addSeries())

    expect(await savedSeriesSince(OWNER, SINCE, wanted)).toBeNull()
  })
})

describe('eventUpdatedAt', () => {
  it('answers the stamp as the instant it was written', async () => {
    const id = await addEvent({ createdAt: LONG_BEFORE, updatedAt: SINCE })

    expect(await eventUpdatedAt(OWNER, id)).toEqual(SINCE)
  })

  it('answers null for a row that is gone and for another person’s', async () => {
    const theirs = await addEvent({ userId: OTHER })

    expect(await eventUpdatedAt(OWNER, MISSING)).toBeNull()
    expect(await eventUpdatedAt(OWNER, theirs)).toBeNull()
  })
})
