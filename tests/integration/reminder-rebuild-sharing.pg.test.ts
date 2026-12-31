import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A rule edit writes over a row whose reminder is near instead of replacing it
// (cybond-specs#5). That row must end as the one inserted in its place would:
// above all it shares no more, whatever a person set on it by hand
// (docs/agents/series-and-habits.md). Against a real Postgres, each edit runs
// twice on the same sessions: early, when today's row is replaced, and five
// minutes before it, when its reminder has gone out and the row is kept. The
// push service and Redis are fakes: nothing here reaches the network.

const sendPush = vi.hoisted(() => vi.fn())

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/services', () => ({ getNotificationService: async () => ({ sendPush }) }))
// The store never holds a next-due time, so every run asks Postgres.
vi.mock('@/lib/redis', () => ({
  noteReminderActivity: vi.fn(),
  ratelimit: { limit: async () => ({ success: true }) },
  redis: { mget: async (...keys: string[]) => keys.map(() => null), set: vi.fn() },
}))

import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import {
  calendarPrefs,
  checkIns,
  events,
  eventSeries,
  pushSubscriptions,
  seriesMerges,
  users,
} from '@/db/schema'
import { SERIES_CHANGED } from '@/lib/refusals'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
import { mergeSeriesFor, undoSeriesMergeFor } from '@/server/core/series-merge'
import { sendReminders } from '@/server/cron/send-reminders'
import { resetDatabase } from '../e2e/support/database'
import { note, shares } from './series-sharing-fixture'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '5e000000-0000-4000-8000-00000000015e'
const MS_PER_MINUTE = 60_000
const MINUTES_PER_DAY = 24 * 60
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY
/** A Tuesday, hours before the 10:00 session: its reminder is not near. */
const EARLY = new Date('2027-03-02T07:00:00Z')
/** Five minutes before it: its reminder has opened. */
const NEAR = new Date('2027-03-02T09:55:00Z')
const START = new Date('2027-03-02T10:00:00Z')
const TEN_O_CLOCK = 600
const LEAD = 10
const DURATION_MIN = 45
const LONGER_MIN = 60
const TUESDAY = 2
const WEDNESDAY = 3
const BATCH = 'update "event_series"'
/** The read that finds the row a planned one is written over (`keepRemindedRows`). */
const REMINDED_READ =
  'select "id", "series_id", "start_at", "remind_minutes_before", "series_slot", "title" from "events" where'

type EventRow = typeof events.$inferSelect
type HandSet = Partial<typeof events.$inferInsert>

function minutesAfter(from: Date, minutes: number): Date {
  return new Date(from.getTime() + minutes * MS_PER_MINUTE)
}

/** A daily series that shares its place and one block of two with friends. */
async function dailySeries(values: Record<string, unknown> = {}): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Strength',
    description: 'Bring a towel',
    location: 'North hall',
    freq: 'daily',
    startMinutes: TEN_O_CLOCK,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
    remindMinutesBefore: LEAD,
    visibility: 'friends',
    locationVisible: true,
    descriptionVisible: false,
    details: [note('n1', true), note('n2', false)],
    ...values,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

async function rowsOf(seriesId: string): Promise<EventRow[]> {
  return db.select().from(events).where(eq(events.seriesId, seriesId)).orderBy(asc(events.startAt))
}

/** The series' one row at `startAt`: none, or two, is a mistake wherever this is asked. */
async function rowAt(seriesId: string, startAt = START): Promise<EventRow> {
  const found = await db
    .select()
    .from(events)
    .where(and(eq(events.seriesId, seriesId), eq(events.startAt, startAt)))
  expect(found, `rows at ${startAt.toISOString()}`).toHaveLength(1)
  return found[0]!
}

async function setByHand(id: string, change: HandSet): Promise<void> {
  if (Object.keys(change).length > 0) {
    await db.update(events).set(change).where(eq(events.id, id))
  }
}

/** What only a row kept in place, or one written at another time or for another series, has. */
const OWN_COLUMNS: readonly string[] = [
  'id',
  'seriesId',
  'createdAt',
  'updatedAt',
  'reminderSentAt',
] satisfies (keyof EventRow)[]

/** Every other column of a row. */
function written(row: EventRow): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([column]) => !OWN_COLUMNS.includes(column)))
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: EARLY })
  sendPush.mockReset().mockResolvedValue('sent')
  await db.delete(seriesMerges)
  await db.delete(events)
  await db.update(eventSeries).set({ mergedIntoId: null })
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

type Edit = (seriesId: string) => Promise<unknown>

function save(change: Record<string, unknown>): Edit {
  return (id) => updateSeriesFor(OWNER, { id, ...change })
}

/** "Every Tuesday" from next week's row: today's is rebuilt with the rest of its weekday. */
async function longerTuesdays(seriesId: string): Promise<unknown> {
  const nextWeek = minutesAfter(START, MINUTES_PER_WEEK)
  return updateSeriesDayFor(OWNER, {
    eventId: (await rowAt(seriesId, nextWeek)).id,
    startAt: nextWeek.toISOString(),
    endAt: minutesAfter(nextWeek, LONGER_MIN).toISOString(),
  })
}

const HAND = {
  'as the series has it': {},
  narrower: { visibility: 'private', details: [note('n1', false), note('n2', false)] },
  wider: {
    visibility: 'public',
    descriptionVisible: true,
    details: [note('n1', true), note('n2', true)],
  },
  'wider in one part, narrower in another': { visibility: 'public', locationVisible: false },
} as const satisfies Record<string, HandSet>
type Hand = keyof typeof HAND

interface EditCase {
  readonly edit: Edit
  /** Where today's session stands before the edit, when a person moved it there. */
  readonly movedTo?: Date
  /** What today's session shares after it, by what was set on it by hand. */
  readonly shared: Readonly<Record<Hand, string>>
}

const UNCHANGED: EditCase['shared'] = {
  'as the series has it': 'friends location n1',
  narrower: 'private location',
  wider: 'friends location n1',
  'wider in one part, narrower in another': 'friends n1',
}

const LONGER_AND_WIDER = {
  durationMin: LONGER_MIN,
  visibility: 'public',
  descriptionVisible: true,
  details: [note('n1', true), note('n2', true)],
}

const EDITS: Readonly<Record<string, EditCase>> = {
  'a new end': { edit: save({ durationMin: LONGER_MIN }), shared: UNCHANGED },
  'a new end for its weekday': { edit: longerTuesdays, shared: UNCHANGED },
  'a new time, where the session had been moved': {
    edit: save({ startMinutes: TEN_O_CLOCK + 2 }),
    movedTo: minutesAfter(START, 2),
    shared: UNCHANGED,
  },
  'a new end, title and lock': {
    edit: save({ durationMin: LONGER_MIN, title: 'Lift', location: 'South hall', fixed: true }),
    shared: UNCHANGED,
  },
  'a new end and narrower sharing': {
    edit: save({
      durationMin: LONGER_MIN,
      visibility: 'busy',
      locationVisible: false,
      details: [note('n1', false), note('n2', false)],
    }),
    shared: {
      'as the series has it': 'busy',
      narrower: 'private',
      wider: 'busy',
      'wider in one part, narrower in another': 'busy',
    },
  },
  'a new end and wider sharing, the upcoming sessions kept as they are': {
    edit: save(LONGER_AND_WIDER),
    shared: {
      'as the series has it': 'friends location n1',
      narrower: 'private location',
      wider: 'public location description n1 n2',
      'wider in one part, narrower in another': 'public n1',
    },
  },
  'a new end and wider sharing, the upcoming sessions shared too': {
    edit: save({ ...LONGER_AND_WIDER, upcomingSharing: 'share' }),
    shared: {
      'as the series has it': 'public location description n1 n2',
      // n2 was off in the series too, so it is not the person's own choice.
      narrower: 'private location description n2',
      wider: 'public location description n1 n2',
      'wider in one part, narrower in another': 'public description n1 n2',
    },
  },
}

const CASES = Object.keys(EDITS).flatMap((edit) =>
  (Object.keys(HAND) as Hand[]).map((hand) => [edit, hand] as const),
)

describe('a row kept for its reminder ends as the one inserted in its place would', () => {
  it.each(CASES)('%s; its sharing by hand: %s', async (name, hand) => {
    const { edit, movedTo, shared } = EDITS[name]!
    const at = movedTo ?? START
    const byHand = {
      ...HAND[hand],
      title: 'Named by hand',
      ...(movedTo && { startAt: movedTo, endAt: minutesAfter(movedTo, DURATION_MIN) }),
    }

    /** One run of the edit on a series of its own, today's reminder sent first when `near`. */
    async function edited(near: boolean) {
      vi.setSystemTime(EARLY)
      const seriesId = await dailySeries()
      const { id } = await rowAt(seriesId)
      await setByHand(id, byHand)
      if (near) {
        vi.setSystemTime(NEAR)
        await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1 })
      }
      expect(await edit(seriesId)).toHaveProperty('data')
      return { id, after: await rowAt(seriesId, at), rows: await rowsOf(seriesId) }
    }

    const inserted = await edited(false)
    expect(inserted.after.id).not.toBe(inserted.id)
    // Gone before the other run: its own reminder would open there too.
    await db.delete(events).where(eq(events.userId, OWNER))
    const kept = await edited(true)

    expect(kept.after).toMatchObject({ id: kept.id, reminderSentAt: NEAR })
    expect(shares(inserted.after)).toBe(shared[hand])
    expect(shares(kept.after)).toBe(shared[hand])
    expect(kept.rows.length).toBeGreaterThan(1)
    expect(kept.rows.map(written)).toEqual(inserted.rows.map(written))
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0, sent: 0 })
    expect(sendPush).toHaveBeenCalledTimes(1)
  })
})

describe('a change that lands between the edit’s reads and its batch', () => {
  /** Today's row, its reminder sent, shared by hand as `byHand`. */
  async function reminded(byHand: HandSet = {}) {
    const seriesId = await dailySeries()
    const row = await rowAt(seriesId)
    await setByHand(row.id, byHand)
    vi.setSystemTime(NEAR)
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1 })
    return { seriesId, id: row.id }
  }

  it('a row made private then is never written over: the save asks for a retry', async () => {
    const { seriesId, id } = await reminded()
    const ran = justBefore(BATCH, () => setByHand(id, { visibility: 'private' }))

    expect(await updateSeriesFor(OWNER, { id: seriesId, durationMin: LONGER_MIN })).toEqual({
      error: SERIES_CHANGED,
    })

    expect(ran()).toBe(true)
    expect(await rowAt(seriesId)).toMatchObject({
      id,
      visibility: 'private',
      endAt: minutesAfter(START, DURATION_MIN),
    })
    // The retry keeps it private.
    expect(await updateSeriesFor(OWNER, { id: seriesId, durationMin: LONGER_MIN })).toHaveProperty(
      'data',
    )
    expect(await rowAt(seriesId)).toMatchObject({
      id,
      visibility: 'private',
      endAt: minutesAfter(START, LONGER_MIN),
      reminderSentAt: NEAR,
    })
  })

  // Matched to the planned row by its start, so it would be written over in place.
  it('a private row moved to today between the reads is never written over: the save asks for a retry', async () => {
    const seriesId = await dailySeries({ freq: 'weekly', weekdays: [TUESDAY, WEDNESDAY] })
    const { id } = await rowAt(seriesId, minutesAfter(START, MINUTES_PER_DAY))
    await db.delete(events).where(eq(events.id, (await rowAt(seriesId)).id))
    vi.setSystemTime(NEAR)
    const moved = {
      startAt: START,
      endAt: minutesAfter(START, DURATION_MIN),
      visibility: 'private' as const,
    }
    const ran = justBefore(REMINDED_READ, () => setByHand(id, moved))

    expect(
      await updateSeriesFor(OWNER, { id: seriesId, weekdays: [TUESDAY], durationMin: LONGER_MIN }),
    ).toEqual({ error: SERIES_CHANGED })

    expect(ran()).toBe(true)
    expect(await rowAt(seriesId)).toMatchObject({ id, ...moved })
  })

  const PROTECTIONS = [
    ['locked', (id: string) => setByHand(id, { fixed: true })],
    ['completed', (id: string) => setByHand(id, { status: 'completed' })],
    [
      'checked in',
      (id: string) =>
        db.insert(checkIns).values({ userId: OWNER, eventId: id, occurredAt: NEAR, results: [] }),
    ],
  ] as const

  it.each(PROTECTIONS)(
    'a row %s then stays, and takes narrower sharing',
    async (_what, protect) => {
      const { seriesId, id } = await reminded({ visibility: 'public', descriptionVisible: true })
      const ran = justBefore(BATCH, () => protect(id))

      expect(
        await updateSeriesFor(OWNER, {
          id: seriesId,
          durationMin: LONGER_MIN,
          visibility: 'private',
          locationVisible: false,
          details: [note('n1', false), note('n2', false)],
        }),
      ).toHaveProperty('data')

      expect(ran()).toBe(true)
      const row = await rowAt(seriesId)
      expect(row).toMatchObject({ id, endAt: minutesAfter(START, DURATION_MIN) })
      // Its description was opened by hand, and the save does not switch that off.
      expect(shares(row)).toBe('private description')
    },
  )

  it.each(PROTECTIONS)('a row %s then stays as private as set by hand', async (_what, protect) => {
    const { seriesId, id } = await reminded({ visibility: 'private', locationVisible: false })
    const ran = justBefore(BATCH, () => protect(id))

    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        durationMin: LONGER_MIN,
        visibility: 'public',
      }),
    ).toHaveProperty('data')

    expect(ran()).toBe(true)
    const row = await rowAt(seriesId)
    expect(row.id).toBe(id)
    expect(shares(row)).toBe('private n1')
  })
})

describe('a kept row that a merge had moved', () => {
  it('stands as private as the merged series, its reminder still sent, the merge past Undo', async () => {
    const weekly = (weekday: number, visibility: string) =>
      dailySeries({ freq: 'weekly', weekdays: [weekday], visibility })
    const push = await weekly(TUESDAY, 'friends')
    const pull = await weekly(WEDNESDAY, 'private')
    const { id } = await rowAt(push)
    await setByHand(id, { visibility: 'public', descriptionVisible: true })
    const merged = await mergeSeriesFor(OWNER, { seriesIds: [push, pull], title: 'Gym' })
    if (!('data' in merged)) throw new Error(`the merge was refused: ${JSON.stringify(merged)}`)
    const { seriesId, mergeId } = merged.data
    vi.setSystemTime(NEAR)
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 1 })
    // There and back: the merged series stands as merged, but its other sessions were made again.
    for (const durationMin of [LONGER_MIN, DURATION_MIN]) {
      expect(await updateSeriesFor(OWNER, { id: seriesId, durationMin })).toHaveProperty('data')
      expect(await rowAt(seriesId)).toMatchObject({ id, visibility: 'private' })
    }

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({
      error:
        'This merge can no longer be undone: a change to the merged series replaced its sessions.',
    })

    const row = await rowAt(seriesId)
    expect(row).toMatchObject({ id, reminderSentAt: NEAR })
    expect(shares(row)).toBe('private location n1')
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0 })
    expect(sendPush).toHaveBeenCalledTimes(1)
  })
})
