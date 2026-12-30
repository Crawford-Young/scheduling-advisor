import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A series rebuild never deletes an upcoming pending occurrence that carries a
// check-in (#771, docs/agents/series-and-habits.md), and "Delete future" keeps
// it as a one-off (#795). Both rebuilds are run here against a real Postgres:
// a rule edit in Cybond (`updateSeriesFor`) and a
// Google import sync that reads a changed master (`syncGoogleCalendar`, whose
// series clear is `seriesClears`). The checked-in row must keep its id, so its
// `check_ins.event_id` still names it, and the rebuild must put no second
// occurrence on its slot. A series end (#873 in Cybond; #876 for the sync's
// `seriesEnds` and disconnect "remove") detaches such a row instead. Only the
// Google read client, `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import {
  countKeptFixedOccurrencesFor,
  createSeriesFor,
  deleteSeriesFor,
  updateSeriesFor,
} from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
import { generateEvents } from '@/server/generation'
import { disconnectImport } from '@/server/google-import/manage'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import page1 from '../fixtures/google/events.first-sync.page-1.json'
import page2 from '../fixtures/google/events.first-sync.page-2.json'
import incremental from '../fixtures/google/events.incremental.json'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '77000000-0000-4000-8000-000000000771'
const CAL = 'person@example.com'
const MINUTES_PER_HOUR = 60
const MS_PER_MINUTE = 60_000
const OLD_START_HOUR = 6
const NEW_START_HOUR = 7
/** How far the new-time edit moves each slot. */
const MOVE_MS = (NEW_START_HOUR - OLD_START_HOUR) * MINUTES_PER_HOUR * MS_PER_MINUTE
const OLD_DURATION_MIN = 30
/** A longer session at the same time: every slot keeps its instant. */
const NEW_DURATION_MIN = 45
/** The upcoming occurrence the person checked in on: the third one. */
const CHECKED_IN_INDEX = 2

/** The sync's clock: the fixtures' calendar is read on these two instants. */
const NOW = new Date('2027-01-05T12:00:00Z')
const LATER = new Date('2027-01-05T13:00:00Z')
/** A third run's clock, after an end or a disconnect at `LATER`. */
const AFTER = new Date('2027-01-05T14:00:00Z')
const FIRST = [...page1.items, ...page2.items] as GoogleEvent[]
const INCREMENTAL = incremental.items as GoogleEvent[]
/** A plain Friday occurrence of the fixtures' gym master (07:00 New York), named by no link. */
const GYM_SLOT = new Date('2027-01-08T12:00:00Z')

function listed(items: readonly GoogleEvent[], nextSyncToken: string) {
  return { kind: 'events', events: items, nextSyncToken } as const
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-771@example.test', name: 'Owner', username: 'pg_771' })
})

beforeEach(async () => {
  vi.clearAllMocks()
  read.listGoogleCalendars.mockResolvedValue([])
  read.listGoogleEventsByUid.mockResolvedValue([])
  read.listGoogleInstances.mockResolvedValue([])
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/** One whole-event check-in on `eventId`, as the day check-in writes it. */
async function checkIn(eventId: string, seriesId: string, occurredAt: Date): Promise<void> {
  await db.insert(checkIns).values({ userId: OWNER, eventId, seriesId, occurredAt, results: [] })
}

async function checkInEventIds(): Promise<(string | null)[]> {
  const rows = await db
    .select({ eventId: checkIns.eventId })
    .from(checkIns)
    .where(eq(checkIns.userId, OWNER))
  return rows.map((row) => row.eventId)
}

async function rowsAt(seriesId: string, startAt: Date) {
  return db
    .select({ id: events.id, endAt: events.endAt })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), eq(events.startAt, startAt)))
}

async function upcomingOf(seriesId: string) {
  return db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(
      and(
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
}

/** Whether the owner's row `id` is fixed. */
async function fixedOf(id: string): Promise<boolean | undefined> {
  const [row] = await db
    .select({ fixed: events.fixed })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.id, id)))
  return row?.fixed
}

/** A daily 06:00 UTC series through the app's own create, its third upcoming occurrence checked in. */
async function seedCheckedIn(title: string, extra: { readonly fixed?: boolean } = {}) {
  const created = await createSeriesFor(OWNER, {
    title,
    ...extra,
    freq: 'daily',
    startMinutes: OLD_START_HOUR * MINUTES_PER_HOUR,
    durationMin: OLD_DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const row = (await upcomingOf(id))[CHECKED_IN_INDEX]!
  await checkIn(row.id, id, row.startAt!)
  return { id, checkedIn: row.id, slot: row.startAt! }
}

describe('a rule edit keeps a checked-in upcoming occurrence (#771)', () => {
  it('keeps the row and its check-in, and puts no second occurrence on its slot', async () => {
    const seeded = await seedCheckedIn('Gym, checked in early')

    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    expect(await rowsAt(seeded.id, seeded.slot)).toEqual([
      expect.objectContaining({ id: seeded.checkedIn }),
    ])
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
    // The edit did rebuild the rest: every other upcoming occurrence has the new length.
    const rebuilt = (await upcomingOf(seeded.id)).filter((row) => row.id !== seeded.checkedIn)
    expect(rebuilt.length).toBeGreaterThan(CHECKED_IN_INDEX)
    for (const row of rebuilt) {
      const [stored] = await rowsAt(seeded.id, row.startAt!)
      expect((stored!.endAt!.getTime() - row.startAt!.getTime()) / MS_PER_MINUTE).toBe(
        NEW_DURATION_MIN,
      )
    }
  })

  it('a new time leaves the checked-in row where it was, beside the new slot', async () => {
    const seeded = await seedCheckedIn('Gym, checked in, moved')

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      startMinutes: NEW_START_HOUR * MINUTES_PER_HOUR,
    })

    expect(result).toHaveProperty('data')
    expect(await rowsAt(seeded.id, seeded.slot)).toEqual([
      expect.objectContaining({ id: seeded.checkedIn }),
    ])
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
    // The new rule's slot that day is generated beside it: the row holds no day.
    const newSlot = new Date(seeded.slot.getTime() + MOVE_MS)
    expect(await rowsAt(seeded.id, newSlot)).toEqual([
      expect.objectContaining({ id: expect.not.stringMatching(seeded.checkedIn) }),
    ])
  })

  it('the edit dialog counts the checked-in row among the occurrences it keeps', async () => {
    const seeded = await seedCheckedIn('Gym, counted')

    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 1 },
    })
    // "Delete future" spares the checked-in row too (#795), so its line counts it.
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'delete' })).toEqual({
      data: { count: 1 },
    })
  })
})

// An earlier end (#873): nothing of the series stands past it, but a checked-in
// row is never deleted. It leaves the series instead, as a one-off with its id.
describe('an earlier end detaches a checked-in upcoming occurrence past it (#873)', () => {
  it('keeps the checked-in row as a one-off and deletes the unchecked ones past the end', async () => {
    const seeded = await seedCheckedIn('Gym, ended early')
    const [first, second] = await upcomingOf(seeded.id)
    // Checked in before the end too: that row stays in the series (#771).
    await checkIn(first!.id, seeded.id, first!.startAt!)
    // An hour after the first upcoming slot: every later one is past the end.
    const end = new Date(first!.startAt!.getTime() + MINUTES_PER_HOUR * MS_PER_MINUTE)

    const result = await updateSeriesFor(OWNER, { id: seeded.id, until: end.toISOString() })

    expect(result).toHaveProperty('data')
    expect((await upcomingOf(seeded.id)).map((row) => row.id)).toEqual([first!.id])
    expect(await ownRowsAt(seeded.slot)).toEqual([{ id: seeded.checkedIn, seriesId: null }])
    expect((await checkInEventIds()).sort()).toEqual([first!.id, seeded.checkedIn].sort())
    // The second slot carried no check-in: it is gone, as on any earlier end.
    expect(await ownRowsAt(second!.startAt!)).toEqual([])
  })

  // The `fixed` carry fixes the series' free rows in the same batch: the
  // detach still reads the checked-in row as free, so it leaves the series.
  it('detaches the checked-in row when the same save fixes the series', async () => {
    const seeded = await seedCheckedIn('Gym, fixed and ended early')
    const [first] = await upcomingOf(seeded.id)
    const end = new Date(first!.startAt!.getTime() + MINUTES_PER_HOUR * MS_PER_MINUTE)

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      fixed: true,
      until: end.toISOString(),
    })

    expect(result).toHaveProperty('data')
    expect(await ownRowsAt(seeded.slot)).toEqual([{ id: seeded.checkedIn, seriesId: null }])
    // It left before the carry: the series' new `fixed` never reached it.
    expect(await fixedOf(seeded.checkedIn)).toBe(false)
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
  })

  // A fixed series' rows are fixed by the series alone. The save that un-fixes
  // it frees the row it detaches too: no fixed one-off is left that no one fixed.
  it('detaches the checked-in row free when the same save un-fixes the series', async () => {
    const seeded = await seedCheckedIn('Gym, un-fixed and ended early', { fixed: true })
    const [first] = await upcomingOf(seeded.id)
    const end = new Date(first!.startAt!.getTime() + MINUTES_PER_HOUR * MS_PER_MINUTE)
    expect(await fixedOf(seeded.checkedIn)).toBe(true)

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      fixed: false,
      until: end.toISOString(),
    })

    expect(result).toHaveProperty('data')
    expect(await ownRowsAt(seeded.slot)).toEqual([{ id: seeded.checkedIn, seriesId: null }])
    expect(await fixedOf(seeded.checkedIn)).toBe(false)
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
  })

  // "Every <Weekday>" on the checked-in row itself, past an end already
  // stored: the row moves first, then leaves the series, as it stands past the end.
  it('moves an edited checked-in row past the end, then detaches it', async () => {
    const seeded = await seedCheckedIn('Gym, edited past its end')
    const [first] = await upcomingOf(seeded.id)
    const end = new Date(first!.startAt!.getTime() + MINUTES_PER_HOUR * MS_PER_MINUTE)
    await db.update(eventSeries).set({ until: end }).where(eq(eventSeries.id, seeded.id))
    const moved = new Date(seeded.slot.getTime() + MOVE_MS)

    const result = await updateSeriesDayFor(OWNER, {
      eventId: seeded.checkedIn,
      startAt: moved.toISOString(),
      endAt: new Date(moved.getTime() + OLD_DURATION_MIN * MS_PER_MINUTE).toISOString(),
    })

    expect(result).toHaveProperty('data')
    expect(await ownRowsAt(seeded.slot)).toEqual([])
    expect(await ownRowsAt(moved)).toEqual([{ id: seeded.checkedIn, seriesId: null }])
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
  })

  // The same move on a row no check-in names: past the end it is deleted, as
  // any such row is, never left in the series nor kept as a one-off.
  it('moves an edited row with no check-in past the end, then deletes it', async () => {
    const seeded = await seedCheckedIn('Gym, edited past its end unchecked')
    const [first, second] = await upcomingOf(seeded.id)
    const end = new Date(first!.startAt!.getTime() + MINUTES_PER_HOUR * MS_PER_MINUTE)
    await db.update(eventSeries).set({ until: end }).where(eq(eventSeries.id, seeded.id))
    const moved = new Date(second!.startAt!.getTime() + MOVE_MS)

    const result = await updateSeriesDayFor(OWNER, {
      eventId: second!.id,
      startAt: moved.toISOString(),
      endAt: new Date(moved.getTime() + OLD_DURATION_MIN * MS_PER_MINUTE).toISOString(),
    })

    expect(result).toHaveProperty('data')
    expect(await ownRowsAt(second!.startAt!)).toEqual([])
    expect(await ownRowsAt(moved)).toEqual([])
    // The checked-in row stands on another weekday, which this save leaves as it is.
    expect(await ownRowsAt(seeded.slot)).toEqual([{ id: seeded.checkedIn, seriesId: seeded.id }])
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
  })
})

/** A first sync of the fixtures' calendar, then a check-in on the gym series' plain row at `GYM_SLOT`. */
async function importCheckedInGym() {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: CAL,
    timeZone: 'America/New_York',
    accessRole: 'owner',
    selected: true,
  })
  read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, 'token-1'))
  await syncGoogleCalendar(OWNER, CAL, NOW)
  const [master] = await db
    .select({ seriesId: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, 'gym0001')))
  const seriesId = master!.seriesId!
  const [row] = await rowsAt(seriesId, GYM_SLOT)
  await checkIn(row!.id, seriesId, GYM_SLOT)
  return { seriesId, checkedIn: row!.id }
}

/** The links of any state that name `eventId`: none for a detached row. */
async function linksTo(eventId: string) {
  return db
    .select({ id: googleEventLinks.id })
    .from(googleEventLinks)
    .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.eventId, eventId)))
}

/** Every row of the owner's at `startAt`, whatever its series. */
async function ownRowsAt(startAt: Date) {
  return db
    .select({ id: events.id, seriesId: events.seriesId })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.startAt, startAt)))
}

/** The owner's upcoming pending rows, whatever their series, earliest first. */
async function ownUpcoming() {
  return db
    .select({ id: events.id, seriesId: events.seriesId })
    .from(events)
    .where(
      and(eq(events.userId, OWNER), eq(events.status, 'pending'), gt(events.startAt, new Date())),
    )
    .orderBy(asc(events.startAt))
}

// #795, owner ruling: "Keep checked-in rows". "Delete future" keeps an upcoming
// occurrence a check-in names, as it keeps one fixed on its own: the series
// row's delete leaves it a one-off (the FK's SET NULL) with its id, so the
// check-in still names it, and no series is left to generate beside it.
describe('"Delete future" keeps a checked-in upcoming occurrence (#795)', () => {
  it.each([
    ['the app', {}],
    ['Cy and MCP (unlessFixed)', { unlessFixed: true }],
  ])('%s: the row stays a one-off with its check-in; the rest go', async (_, options) => {
    const seeded = await seedCheckedIn('Gym, deleted ahead')
    expect((await upcomingOf(seeded.id)).length).toBeGreaterThan(CHECKED_IN_INDEX + 1)

    const result = await deleteSeriesFor(OWNER, { id: seeded.id, mode: 'deleteFuture' }, options)

    expect(result).toEqual({ data: { success: true } })
    expect(await ownUpcoming()).toEqual([{ id: seeded.checkedIn, seriesId: null }])
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
    const series = await db.select().from(eventSeries).where(eq(eventSeries.id, seeded.id))
    expect(series).toEqual([])
    // No series is left to sweep: nothing is generated beside the kept row.
    await generateEvents(OWNER)
    expect(await ownUpcoming()).toEqual([{ id: seeded.checkedIn, seriesId: null }])
  })

  it('a fixed series: its checked-in row stays too, fixed as the series left it', async () => {
    const seeded = await seedCheckedIn('Gym, fixed and deleted ahead', { fixed: true })

    const result = await deleteSeriesFor(OWNER, { id: seeded.id, mode: 'deleteFuture' })

    expect(result).toEqual({ data: { success: true } })
    expect(await ownUpcoming()).toEqual([{ id: seeded.checkedIn, seriesId: null }])
    expect(await fixedOf(seeded.checkedIn)).toBe(true)
    expect(await checkInEventIds()).toEqual([seeded.checkedIn])
  })
})

describe('an import sync’s series rebuild keeps a checked-in upcoming occurrence (#771)', () => {
  it('a changed master keeps the row and its check-in, and puts no second row on its slot', async () => {
    const { seriesId, checkedIn } = await importCheckedInGym()
    // The incremental list ends the gym master's rule (an UNTIL): the series is rebuilt.
    read.listGoogleEvents.mockResolvedValueOnce(listed(INCREMENTAL, 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
    expect(series!.until).toEqual(new Date('2027-03-31T03:59:59Z'))
    expect(await rowsAt(seriesId, GYM_SLOT)).toEqual([expect.objectContaining({ id: checkedIn })])
    expect(await checkInEventIds()).toEqual([checkedIn])
  })

  it('an RDATE on the checked-in slot adds no second row beside it', async () => {
    const { seriesId, checkedIn } = await importCheckedInGym()
    const gym = FIRST.find((item) => item.id === 'gym0001')!
    // The new rule leaves Fridays, but an RDATE names the checked-in Friday again.
    const changed = {
      ...gym,
      etag: '"m-rdate"',
      recurrence: [
        'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,TH',
        'RDATE;TZID=America/New_York:20270108T070000',
      ],
    } as GoogleEvent
    read.listGoogleEvents.mockResolvedValueOnce(listed([changed], 'token-2'))

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    expect(await ownRowsAt(GYM_SLOT)).toEqual([{ id: checkedIn, seriesId }])
    expect(await checkInEventIds()).toEqual([checkedIn])
  })
})

// A series END is not a rebuild: the series stops at `until`, so nothing of it
// may stand past that. A checked-in row is never deleted (#876, owner ruling
// "Detach and keep"): it leaves the series as a one-off with its id, named by no
// link, so no later run reaches it. A row beside it from Google is accepted.
describe('an import sync’s series end detaches a checked-in upcoming occurrence (#876)', () => {
  it('a master deleted in Google keeps the checked-in row as a one-off, and no row of the series past its end', async () => {
    const { seriesId, checkedIn } = await importCheckedInGym()
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ id: 'gym0001', status: 'cancelled', etag: '"m-gone"' } as GoogleEvent], 'token-2'),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
    expect(series!.until).toEqual(LATER)
    const left = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.seriesId, seriesId), gt(events.startAt, LATER)))
    expect(left).toEqual([])
    expect(await ownRowsAt(GYM_SLOT)).toEqual([{ id: checkedIn, seriesId: null }])
    expect(await checkInEventIds()).toEqual([checkedIn])
    expect(await linksTo(checkedIn)).toEqual([])
  })

  it('a later run that lists the master again neither deletes nor adopts the kept row', async () => {
    const { checkedIn } = await importCheckedInGym()
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ id: 'gym0001', status: 'cancelled', etag: '"m-gone"' } as GoogleEvent], 'token-2'),
    )
    await syncGoogleCalendar(OWNER, CAL, LATER)
    const gym = FIRST.find((item) => item.id === 'gym0001')!
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ ...gym, etag: '"m-back"' } as GoogleEvent], 'token-3'),
    )

    expect(await syncGoogleCalendar(OWNER, CAL, AFTER)).toMatchObject({ kind: 'synced' })

    const rows = await ownRowsAt(GYM_SLOT)
    expect(rows).toContainEqual({ id: checkedIn, seriesId: null })
    expect(await checkInEventIds()).toEqual([checkedIn])
    expect(await linksTo(checkedIn)).toEqual([])
  })

  it('a master that turns fallback keeps the checked-in row beside its instance', async () => {
    const { checkedIn } = await importCheckedInGym()
    const gym = FIRST.find((item) => item.id === 'gym0001')!
    // An INTERVAL with several weekdays: a rule the mapper does not repeat.
    const changed = {
      ...gym,
      etag: '"m-fallback"',
      recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR'],
    } as GoogleEvent
    const instance = {
      etag: '"i-fallback"',
      id: 'gym0001_20270108T120000Z',
      status: 'confirmed',
      recurringEventId: 'gym0001',
      iCalUID: 'gym0001@google.com',
      summary: 'Gym',
      originalStartTime: { dateTime: '2027-01-08T07:00:00-05:00', timeZone: 'America/New_York' },
      start: { dateTime: '2027-01-08T07:00:00-05:00', timeZone: 'America/New_York' },
      end: { dateTime: '2027-01-08T08:00:00-05:00', timeZone: 'America/New_York' },
    } as GoogleEvent
    read.listGoogleEvents.mockResolvedValueOnce(listed([changed, instance], 'token-2'))
    read.listGoogleInstances.mockResolvedValueOnce([instance])

    expect(await syncGoogleCalendar(OWNER, CAL, LATER)).toMatchObject({ kind: 'synced' })

    // The accepted duplicate: the person's row and Google's instance both stand.
    const rows = await ownRowsAt(GYM_SLOT)
    expect(rows).toHaveLength(2)
    expect(rows).toContainEqual({ id: checkedIn, seriesId: null })
    expect(await checkInEventIds()).toEqual([checkedIn])
    expect(await linksTo(checkedIn)).toEqual([])

    // Google then cancels that instance: its own row goes, the kept one stays.
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ ...instance, etag: '"i-gone"', status: 'cancelled' } as GoogleEvent], 'token-3'),
    )
    expect(await syncGoogleCalendar(OWNER, CAL, AFTER)).toMatchObject({ kind: 'synced' })
    expect(await ownRowsAt(GYM_SLOT)).toEqual([{ id: checkedIn, seriesId: null }])
    expect(await checkInEventIds()).toEqual([checkedIn])
  })
})

// Disconnect "remove" deletes what the sync could, under the same rule (#876):
// a checked-in occurrence of an imported series is detached, not deleted.
describe('disconnect "remove" detaches a checked-in upcoming occurrence (#876)', () => {
  it('keeps the row as a one-off; a reselect imports the series again beside it', async () => {
    const { seriesId, checkedIn } = await importCheckedInGym()

    await disconnectImport(OWNER, 'remove', LATER)

    expect(await ownRowsAt(GYM_SLOT)).toEqual([{ id: checkedIn, seriesId: null }])
    expect(await checkInEventIds()).toEqual([checkedIn])
    const left = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.seriesId, seriesId), gt(events.startAt, LATER)))
    expect(left).toEqual([])
    // The series' master link is freed: no kept row of the series holds it.
    const master = await db
      .select({ id: googleEventLinks.id })
      .from(googleEventLinks)
      .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.seriesId, seriesId)))
    expect(master).toEqual([])

    await db
      .update(googleImportCalendars)
      .set({ selected: true })
      .where(eq(googleImportCalendars.userId, OWNER))
    read.listGoogleEvents.mockResolvedValueOnce(listed(FIRST, 'token-3'))
    expect(await syncGoogleCalendar(OWNER, CAL, AFTER)).toMatchObject({ kind: 'synced' })

    // The gym series is back, its own row on the slot beside the kept one.
    const rows = await ownRowsAt(GYM_SLOT)
    expect(rows).toHaveLength(2)
    expect(rows).toContainEqual({ id: checkedIn, seriesId: null })
    expect(await checkInEventIds()).toEqual([checkedIn])
    expect(await linksTo(checkedIn)).toEqual([])
  })
})
