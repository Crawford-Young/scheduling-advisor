import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A Google change to a repeating event writes over a row whose reminder is near
// instead of replacing it (cybond-specs#5). That row must share what the one
// inserted in its place would: what a person set stricter by hand, the series'
// own sharing where they set it wider, and private once Google says so
// (docs/agents/google-import.md). Against a real Postgres, each change runs
// twice on the same sessions: hours before one, when its row is replaced, and
// five minutes before it, when its reminder has gone out and the row is kept.
// The Google read client, the push service and Redis are fakes.

const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
const sendPush = vi.hoisted(() => vi.fn())

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/services/impl/google-calendar-read', () => read)
vi.mock('@/server/services', async (original) => ({
  ...(await original<object>()),
  getNotificationService: async () => ({ sendPush }),
}))
// The store never holds a next-due time, so every run asks Postgres.
vi.mock('@/lib/redis', async (original) => ({
  ...(await original<object>()),
  noteReminderActivity: vi.fn(),
  redis: { mget: async (...keys: string[]) => keys.map(() => null), set: vi.fn() },
}))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import {
  calendarPrefs,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  pushSubscriptions,
  users,
} from '@/db/schema'
import { sendReminders } from '@/server/cron/send-reminders'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'
import { note, shares } from './series-sharing-fixture'

const OWNER = '77000000-0000-4000-8000-00000000015e'
const CAL = 'reminder-sharing@example.com'
const MASTER_ID = 'remind0001'
const MS_PER_MINUTE = 60_000
const LEAD = 10
const SESSION_MIN = 30
const LONGER_MIN = 60
const AUCKLAND = 'Pacific/Auckland'

const IMPORTED_AT = new Date('2027-01-05T12:00:00Z')
/** The session every case looks at: a Thursday evening in UTC, Friday morning in Auckland. */
const START = new Date('2027-01-07T21:00:00Z')
/** Hours before it, and five minutes before it: its reminder has opened. */
const EARLY = new Date('2027-01-07T12:00:00Z')
const NEAR = new Date('2027-01-07T20:55:00Z')

type EventRow = typeof events.$inferSelect
type HandSet = Partial<typeof events.$inferInsert>

/** A repeating master at `start` (a wall clock with its offset) in `timeZone`. */
function master(start: string, timeZone: string, byDay: string): GoogleEvent {
  const end = new Date(new Date(start).getTime() + SESSION_MIN * MS_PER_MINUTE)
  return {
    id: MASTER_ID,
    etag: '"1"',
    status: 'confirmed',
    summary: 'Stretch',
    description: 'Ten minutes',
    location: 'Home',
    iCalUID: `${MASTER_ID}@google.com`,
    start: { dateTime: start, timeZone },
    end: { dateTime: end.toISOString(), timeZone },
    recurrence: [`RRULE:FREQ=WEEKLY;BYDAY=${byDay}`],
  }
}

/** The same instants under either zone, on other weekdays. */
const IN_UTC = master('2027-01-04T21:00:00Z', 'UTC', 'MO,TU,WE,TH,FR')
const IN_AUCKLAND = master('2027-01-05T10:00:00+13:00', AUCKLAND, 'TU,WE,TH,FR,SA')

function listed(items: readonly GoogleEvent[], nextSyncToken: string) {
  return { kind: 'events', events: items, nextSyncToken } as const
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: IMPORTED_AT })
  read.listGoogleCalendars.mockResolvedValue([])
  read.listGoogleEventsByUid.mockResolvedValue([])
  read.listGoogleInstances.mockResolvedValue([])
  read.listGoogleEvents.mockReset()
  sendPush.mockReset().mockResolvedValue('sent')
  await db.delete(users)
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-15e@example.test', name: 'Owner', timezone: 'UTC' })
  await db.insert(calendarPrefs).values({ userId: OWNER, remindersEnabled: true })
  await db
    .insert(pushSubscriptions)
    .values({ userId: OWNER, endpoint: 'https://push.test/phone', p256dh: 'p', auth: 'a' })
})

afterEach(() => {
  vi.useRealTimers()
})

async function rowsOf(seriesId: string): Promise<EventRow[]> {
  return db
    .select()
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, EARLY)))
    .orderBy(asc(events.startAt))
}

/** The series' one row at `START`: none, or two, is a mistake wherever this is asked. */
async function session(seriesId: string): Promise<EventRow> {
  const found = (await rowsOf(seriesId)).filter(
    ({ startAt }) => startAt!.getTime() === START.getTime(),
  )
  expect(found).toHaveLength(1)
  return found[0]!
}

/** The first sync of `item`, then the person shares the series and gives it a lead. */
async function imported(item: GoogleEvent): Promise<string> {
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Classes',
    timeZone: item.start!.timeZone!,
    accessRole: 'owner',
    selected: true,
  })
  read.listGoogleEvents.mockResolvedValueOnce(listed([item], 'token-1'))
  expect(await syncGoogleCalendar(OWNER, CAL, IMPORTED_AT)).toMatchObject({ kind: 'synced' })
  const [link] = await db
    .select({ seriesId: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(eq(googleEventLinks.googleEventId, MASTER_ID))
  const seriesId = link!.seriesId!
  const shared = {
    visibility: 'friends',
    locationVisible: true,
    descriptionVisible: false,
    details: [note('n1', true), note('n2', false)],
    remindMinutesBefore: LEAD,
  } satisfies HandSet
  await db.update(eventSeries).set(shared).where(eq(eventSeries.id, seriesId))
  await db.update(events).set(shared).where(eq(events.seriesId, seriesId))
  return seriesId
}

const HAND = {
  'as the series has it': {},
  narrower: {
    visibility: 'busy',
    locationVisible: false,
    details: [note('n1', false), note('n2', false)],
  },
  wider: {
    visibility: 'public',
    descriptionVisible: true,
    details: [note('n1', true), note('n2', true)],
  },
  'wider in one part, narrower in another': { visibility: 'public', locationVisible: false },
} as const satisfies Record<string, HandSet>
type Hand = keyof typeof HAND

const UNCHANGED: Readonly<Record<Hand, string>> = {
  'as the series has it': 'friends location n1',
  narrower: 'busy',
  wider: 'friends location n1',
  'wider in one part, narrower in another': 'friends n1',
}

interface ChangeCase {
  readonly from: GoogleEvent
  readonly to: GoogleEvent
  /** What the session shares after it, by what was set on it by hand. */
  readonly shared: Readonly<Record<Hand, string>>
}

const longerEnd = {
  dateTime: new Date(Date.parse('2027-01-04T21:00:00Z') + LONGER_MIN * MS_PER_MINUTE).toISOString(),
  timeZone: 'UTC',
}

const CHANGES: Readonly<Record<string, ChangeCase>> = {
  'a zone change east': { from: IN_UTC, to: IN_AUCKLAND, shared: UNCHANGED },
  'a zone change west': { from: IN_AUCKLAND, to: IN_UTC, shared: UNCHANGED },
  'a new end': { from: IN_UTC, to: { ...IN_UTC, end: longerEnd }, shared: UNCHANGED },
  'a new end, now private in Google': {
    from: IN_UTC,
    to: { ...IN_UTC, end: longerEnd, visibility: 'private' },
    shared: {
      'as the series has it': 'private location n1',
      narrower: 'private',
      wider: 'private location n1',
      'wider in one part, narrower in another': 'private n1',
    },
  },
}

const CASES = Object.keys(CHANGES).flatMap((change) =>
  (Object.keys(HAND) as Hand[]).map((hand) => [change, hand] as const),
)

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

describe('a synced row kept for its reminder ends as the one inserted in its place would', () => {
  it.each(CASES)('%s; its sharing by hand: %s', async (name, hand) => {
    const { from, to, shared } = CHANGES[name]!

    /** One run of the change on a fresh import, the session's reminder sent first when `near`. */
    async function synced(near: boolean) {
      vi.setSystemTime(IMPORTED_AT)
      const seriesId = await imported(from)
      const { id } = await session(seriesId)
      const byHand: HandSet = { ...HAND[hand], title: 'Named by hand' }
      await db.update(events).set(byHand).where(eq(events.id, id))
      const at = near ? NEAR : EARLY
      vi.setSystemTime(at)
      if (near) {
        await expect(sendReminders()).resolves.toMatchObject({ claimed: 1, sent: 1 })
      }
      read.listGoogleEvents.mockResolvedValueOnce(listed([{ ...to, etag: '"2"' }], 'token-2'))
      expect(await syncGoogleCalendar(OWNER, CAL, at)).toMatchObject({ kind: 'synced' })
      return { id, after: await session(seriesId), rows: await rowsOf(seriesId) }
    }

    const inserted = await synced(false)
    expect(inserted.after.id).not.toBe(inserted.id)
    const kept = await synced(true)

    expect(kept.after).toMatchObject({ id: kept.id, reminderSentAt: NEAR })
    expect(shares(inserted.after)).toBe(shared[hand])
    expect(shares(kept.after)).toBe(shared[hand])
    expect(kept.rows.length).toBeGreaterThan(1)
    expect(kept.rows.map(written)).toEqual(inserted.rows.map(written))
    await expect(sendReminders()).resolves.toMatchObject({ claimed: 0, sent: 0 })
    expect(sendPush).toHaveBeenCalledTimes(1)
  })
})
