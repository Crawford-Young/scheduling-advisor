import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A series rule edit rebuilds the upcoming rows, and a reminder already pushed
// must not go out again for the same start (cybond-specs#5), against a real
// Postgres: the sender's own claim, the edit, then the sender again. The push
// service and Redis are fakes: nothing here reaches the network.

const sendPush = vi.hoisted(() => vi.fn())

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/services', () => ({ getNotificationService: async () => ({ sendPush }) }))
// The store never holds a next-due time, so every run asks Postgres.
vi.mock('@/lib/redis', () => ({
  noteReminderActivity: vi.fn(),
  redis: { mget: async (...keys: string[]) => keys.map(() => null), set: vi.fn() },
}))

import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import {
  calendarPrefs,
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  pushSubscriptions,
  users,
} from '@/db/schema'
import { OCCURRENCES_UPDATE_ERROR, SERIES_DAY_CROSSING_ERROR } from '@/lib/schemas/event-bulk'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
import { sendReminders } from '@/server/cron/send-reminders'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '5e000000-0000-4000-8000-00000000005e'
const MS_PER_MINUTE = 60_000
/** A Tuesday, five minutes before the 10:00 session. */
const NOW = new Date('2027-03-02T09:55:00Z')
const START = new Date('2027-03-02T10:00:00Z')
const MINUTES_PER_DAY = 24 * 60
const TEN_O_CLOCK = 600
const LEAD = 10
const DURATION_MIN = 45
const LONGER_MIN = 60
const LOOKUP =
  'select "id", "series_id", "start_at", "remind_minutes_before", "series_slot", "title" from "events" where'

async function dailySeries(): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Strength',
    freq: 'daily',
    startMinutes: TEN_O_CLOCK,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
    remindMinutesBefore: LEAD,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

/** A Google event's link on the row, as a sync that lands mid-edit writes it. */
async function linkFromGoogle(eventId: string) {
  const calendar = { userId: OWNER, calendarId: 'work@group.calendar.google.com' }
  await db
    .insert(googleImportCalendars)
    .values({ ...calendar, summary: 'Work', timeZone: 'UTC', accessRole: 'owner', selected: true })
  await db.insert(googleEventLinks).values({
    ...calendar,
    googleEventId: 'strength_20270302T100000Z',
    recurringEventId: 'strength',
    kind: 'override',
    eventId,
    originalStartAt: START,
    etag: '"1"',
  })
}

function checkIn(eventId: string) {
  return db.insert(checkIns).values({ userId: OWNER, eventId, occurredAt: NOW, results: [] })
}

/** The series' rows at one start: a rebuild must leave exactly one. */
async function rowsAt(seriesId: string, startAt: Date) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.seriesId, seriesId), eq(events.startAt, startAt)))
    .orderBy(asc(events.createdAt))
}

function minutesAfter(from: Date, minutes: number): Date {
  return new Date(from.getTime() + minutes * MS_PER_MINUTE)
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  sendPush.mockReset().mockResolvedValue('sent')
  await db.delete(users)
  await db
    .insert(users)
    .values({ id: OWNER, email: 'owner@example.test', name: 'Owner', timezone: 'UTC' })
  await db.insert(calendarPrefs).values({ userId: OWNER, remindersEnabled: true })
  await db
    .insert(pushSubscriptions)
    .values({ userId: OWNER, endpoint: 'https://push.test/phone', p256dh: 'p', auth: 'a' })
})

afterEach(() => {
  vi.useRealTimers()
  restoreFetch()
})

describe('a rule edit after the reminder went out', () => {
  it('sends nothing more for a session whose start and lead stand', async () => {
    const id = await dailySeries()
    const [before] = await rowsAt(id, START)
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1 })

    const edited = await updateSeriesFor(OWNER, { id, title: 'Lift', durationMin: LONGER_MIN })

    expect(edited).toHaveProperty('data')
    // The same row, so the notification's link still opens it, with the new rule's values.
    const after = await rowsAt(id, START)
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({
      id: before!.id,
      title: 'Lift',
      endAt: minutesAfter(START, LONGER_MIN),
      reminderSentAt: NOW,
    })
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0, sent: 0 })
    expect(sendPush).toHaveBeenCalledTimes(1)
  })

  it('sends nothing more when the push went out between the edit’s reads and its batch', async () => {
    const id = await dailySeries()
    const pushed = justBefore('update "event_series"', () => sendReminders())

    await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })

    expect(pushed()).toBe(true)
    expect(sendPush).toHaveBeenCalledTimes(1)
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0, sent: 0 })
    const after = await rowsAt(id, START)
    expect(after.map((row) => row.endAt)).toEqual([minutesAfter(START, LONGER_MIN)])
  })

  it('reminds at the planned start when the row was moved and pushed there meanwhile', async () => {
    const id = await dailySeries()
    const [row] = await rowsAt(id, START)
    const moved = justBefore('update "event_series"', async () => {
      await db
        .update(events)
        .set({ startAt: minutesAfter(START, 2), endAt: minutesAfter(START, DURATION_MIN) })
        .where(eq(events.id, row!.id))
      await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1 })
    })

    await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })

    expect(moved()).toBe(true)
    expect((await rowsAt(id, START)).map((r) => [r.id, r.reminderSentAt])).toEqual([
      [row!.id, null],
    ])
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1 })
  })

  describe.each([
    ['between the plan and the lookup', LOOKUP],
    ['between the lookup and the batch', 'update "event_series"'],
  ])('%s', (_when, statement) => {
    it.each([
      ['fixed', { fixed: true }],
      ['completed', { status: 'completed' }],
    ] as const)('a row %s stays as it is, alone', async (_what, change) => {
      const id = await dailySeries()
      const [row] = await rowsAt(id, START)
      const ran = justBefore(statement, () =>
        db.update(events).set(change).where(eq(events.id, row!.id)),
      )

      expect(await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })).toHaveProperty('data')

      expect(ran()).toBe(true)
      expect(await rowsAt(id, START)).toEqual([{ ...row, ...change }])
    })

    it.each([
      ['linked by Google', linkFromGoogle],
      ['checked in', checkIn],
    ])('a row %s stays as it is, alone', async (_what, protect) => {
      const id = await dailySeries()
      const [row] = await rowsAt(id, START)
      const ran = justBefore(statement, () => protect(row!.id))

      expect(await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })).toHaveProperty('data')

      expect(ran()).toBe(true)
      expect(await rowsAt(id, START)).toEqual([row])
    })
  })

  it.each([
    ['moved to a start already past', { startAt: minutesAfter(NOW, -5) }],
    ['taken out of the series', { seriesId: null }],
  ])('a row %s between the lookup and the batch stays so, alone', async (_what, change) => {
    const id = await dailySeries()
    const [row] = await rowsAt(id, START)
    const ran = justBefore('update "event_series"', () =>
      db.update(events).set(change).where(eq(events.id, row!.id)),
    )

    expect(await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })).toHaveProperty('data')

    expect(ran()).toBe(true)
    expect(await db.select().from(events).where(eq(events.id, row!.id))).toEqual([
      { ...row, ...change },
    ])
    expect(await rowsAt(id, START)).toEqual([])
  })

  it('a row deleted between the lookup and the batch stays deleted', async () => {
    const id = await dailySeries()
    const [row] = await rowsAt(id, START)
    const ran = justBefore('update "event_series"', () =>
      db.delete(events).where(eq(events.id, row!.id)),
    )

    await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })

    expect(ran()).toBe(true)
    expect(await rowsAt(id, START)).toEqual([])
  })

  it('keeps the reminded row when another occurrence was moved onto its start', async () => {
    const id = await dailySeries()
    await sendReminders()
    const [tomorrow] = await rowsAt(id, minutesAfter(START, MINUTES_PER_DAY))
    await db.update(events).set({ startAt: START }).where(eq(events.id, tomorrow!.id))

    await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })

    expect((await rowsAt(id, START)).map((row) => row.reminderSentAt)).toEqual([NOW])
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0 })
  })

  it.each([
    ['the start', { startMinutes: TEN_O_CLOCK + 2 }, minutesAfter(START, 2)],
    ['the lead', { durationMin: LONGER_MIN, remindMinutesBefore: 30 }, START],
  ])('reminds again when the edit changes %s', async (_what, change, startAt) => {
    const id = await dailySeries()
    await sendReminders()

    await updateSeriesFor(OWNER, { id, ...change })

    expect((await rowsAt(id, startAt)).map((row) => row.reminderSentAt)).toEqual([null])
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1 })
  })

  it.each([
    ['nothing more when only the end moves', 0, 0],
    ['a new reminder when the start moves', 2, 1],
  ])('“Every <Weekday>” sends %s', async (_what, startShift, claimed) => {
    const id = await dailySeries()
    const [row] = await rowsAt(id, START)
    await sendReminders()

    const result = await updateSeriesDayFor(OWNER, {
      eventId: row!.id,
      startAt: minutesAfter(START, startShift).toISOString(),
      endAt: minutesAfter(START, LONGER_MIN).toISOString(),
    })

    expect(result).toHaveProperty('data')
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(series!.dayVariants).toHaveLength(1)
    await expect(sendReminders()).resolves.toMatchObject({ claimed })
  })

  describe('“Every <Weekday>” from next week’s row', () => {
    const NEXT_WEEK = minutesAfter(START, 7 * MINUTES_PER_DAY)

    function longerTuesday(eventId: string) {
      return {
        eventId,
        startAt: NEXT_WEEK.toISOString(),
        endAt: minutesAfter(NEXT_WEEK, LONGER_MIN).toISOString(),
      }
    }

    async function lengthenTuesdays(eventId: string, fields: { readonly title?: string } = {}) {
      const result = await updateSeriesDayFor(OWNER, { ...longerTuesday(eventId), ...fields })
      expect(result).toHaveProperty('data')
    }

    it('leaves today’s row where it was moved, on another weekday, before the batch', async () => {
      const id = await dailySeries()
      const [today] = await rowsAt(id, START)
      const [nextWeek] = await rowsAt(id, NEXT_WEEK)
      const change = { startAt: minutesAfter(START, MINUTES_PER_DAY + 60) }
      const ran = justBefore('update "event_series"', () =>
        db.update(events).set(change).where(eq(events.id, today!.id)),
      )

      await lengthenTuesdays(nextWeek!.id)

      expect(ran()).toBe(true)
      expect(await rowsAt(id, change.startAt)).toEqual([{ ...today, ...change }])
    })

    describe('when the edited one was moved onto today’s start before the lookup', () => {
      function movedBeforeLookup(eventId: string): () => boolean {
        return justBefore(LOOKUP, () =>
          db
            .update(events)
            .set({ startAt: START, reminderSentAt: NOW })
            .where(eq(events.id, eventId)),
        )
      }

      it('keeps today’s row', async () => {
        const id = await dailySeries()
        const [today] = await rowsAt(id, START)
        const [nextWeek] = await rowsAt(id, NEXT_WEEK)
        const ran = movedBeforeLookup(nextWeek!.id)

        await lengthenTuesdays(nextWeek!.id, { title: 'Heavy strength' })

        expect(ran()).toBe(true)
        expect((await rowsAt(id, START)).map((row) => row.id)).toContain(today!.id)
      })

      // Read on the day it is written to, it is not written over once on another.
      it('asks for a retry with no new title, and writes nothing', async () => {
        const id = await dailySeries()
        const [today] = await rowsAt(id, START)
        const [nextWeek] = await rowsAt(id, NEXT_WEEK)
        const ran = movedBeforeLookup(nextWeek!.id)

        expect(await updateSeriesDayFor(OWNER, longerTuesday(nextWeek!.id))).toEqual({
          error: OCCURRENCES_UPDATE_ERROR,
        })

        expect(ran()).toBe(true)
        const there = await rowsAt(id, START)
        expect(there).toHaveLength(2)
        expect(there).toContainEqual(today)
        expect(there).toContainEqual({ ...nextWeek, startAt: START, reminderSentAt: NOW })
        // Sent again it is told so: such an edit stays on the session's own date.
        expect(await updateSeriesDayFor(OWNER, longerTuesday(nextWeek!.id))).toEqual({
          error: SERIES_DAY_CROSSING_ERROR,
        })
      })
    })
  })
})
