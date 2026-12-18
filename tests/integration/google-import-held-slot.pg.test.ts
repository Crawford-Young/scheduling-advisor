import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A Google override or cancellation of an imported series' instance whose
// occurrence the sync must not replace, against a real Postgres (#420,
// docs/agents/google-import.md): a completed occurrence, upcoming or past, and
// one older than FIRST_SYNC_PAST_DAYS. The row at the slot holds it, as a past
// pending row does: the override's link is suppressed and no event is created
// beside the row, and a cancellation never deletes it. The series is imported
// by a real full-list sync; only `next/cache`, `server-only` and the Google
// read client are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(),
  listGoogleEventsByUid: vi.fn(async () => []),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)
// The real planner, except where a test makes it name a row it never would (#813).
const planner = vi.hoisted(() => ({ forced: [] as string[] }))
vi.mock('@/server/google-import/plan', async (importActual) => {
  const actual = await importActual<typeof import('@/server/google-import/plan')>()
  return {
    ...actual,
    planSync: (...args: Parameters<typeof actual.planSync>) => {
      const plan = actual.planSync(...args)
      return planner.forced.length === 0
        ? plan
        : { ...plan, eventDeletes: [...plan.eventDeletes, ...planner.forced] }
    },
  }
})

import { and, asc, eq, gte, lt } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  eventSeries,
  events,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { FIRST_SYNC_PAST_DAYS, type GoogleImportSummary } from '@/lib/google-import'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '42000000-0000-4000-8000-000000000420'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const DAYS_PER_WEEK = 7
const MS_PER_WEEK = DAYS_PER_WEEK * MS_PER_DAY
const MONDAY = 1
/** Google's rule: Mondays 09:00 UTC. */
const START_MINUTES = 9 * 60
const DURATION_MIN = 30
/** The master began this many weeks ago, so its past slots are its own. */
const MASTER_WEEKS_BACK = 10
/** The upcoming week the test completes, counted from the first upcoming one. */
const CHANGED_WEEK = 3
/**
 * A past week inside the state read's window, counted back from the next
 * Monday slot, which is from 9 hours to 7 days 9 hours away: two weeks back is
 * always at least six days past, whatever the day and hour the suite runs at
 * (one week back is today's still-upcoming slot on a Monday before 09:00 UTC).
 */
const IN_WINDOW_WEEKS = 2
/** The first whole week before the state read's window (`now - FIRST_SYNC_PAST_DAYS`). */
const OUT_OF_WINDOW_WEEKS = Math.ceil(FIRST_SYNC_PAST_DAYS / DAYS_PER_WEEK) + 1
/** Google moved the overridden instance three hours after its slot. */
const OVERRIDE_MOVE_MS = 3 * MS_PER_HOUR
/** A rule edit in Cybond moved the series this much later than Google's time. */
const EDIT_SHIFT_MINUTES = 60

interface Row {
  readonly id: string
  readonly startAt: Date
  readonly status: string
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-420@example.test', name: 'Owner', username: 'pg_420' })
})

afterEach(() => {
  read.listGoogleEvents.mockReset()
  read.listGoogleInstances.mockReset()
})

/** Every row of the series, any status, on the UTC day of `slot`. */
async function rowsOnDayOf(seriesId: string, slot: Date): Promise<Row[]> {
  const midnight = Math.floor(slot.getTime() / MS_PER_DAY) * MS_PER_DAY
  const rows = await db
    .select({ id: events.id, startAt: events.startAt, status: events.status })
    .from(events)
    .where(
      and(
        eq(events.userId, OWNER),
        eq(events.seriesId, seriesId),
        gte(events.startAt, new Date(midnight)),
        lt(events.startAt, new Date(midnight + MS_PER_DAY)),
      ),
    )
    .orderBy(asc(events.startAt))
  return rows.map((row) => ({ id: row.id, startAt: row.startAt!, status: row.status }))
}

/** One reference instant for the file, so every slot is computed from the same day. */
const REFERENCE_NOW = Date.now()

/** The first Monday 09:00 UTC at least a day from now. */
function nextMondaySlot(): Date {
  const midnight = Math.floor(REFERENCE_NOW / MS_PER_DAY) * MS_PER_DAY
  let at = midnight + MS_PER_DAY + START_MINUTES * MS_PER_MINUTE
  while (new Date(at).getUTCDay() !== MONDAY) at += MS_PER_DAY
  return new Date(at)
}

function utc(instant: Date): { dateTime: string; timeZone: string } {
  return { dateTime: instant.toISOString(), timeZone: 'UTC' }
}

/** An instant as an iCalendar UTC date-time (`20270101T090000Z`). */
function icalUtc(instant: Date): string {
  return instant
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

/**
 * A weekly Monday 09:00 UTC master that began weeks ago, imported by a
 * full-list first sync of its own calendar; the imported series' id.
 */
async function importSeries(
  calendarId: string,
  master: string,
  extraRecurrence: readonly string[] = [],
): Promise<string> {
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  const first = new Date(nextMondaySlot().getTime() - MASTER_WEEKS_BACK * MS_PER_WEEK)
  read.listGoogleEvents.mockResolvedValueOnce({
    kind: 'events',
    events: [
      {
        id: master,
        etag: '"m1"',
        status: 'confirmed',
        summary: 'Gym',
        start: utc(first),
        end: utc(new Date(first.getTime() + DURATION_MIN * MS_PER_MINUTE)),
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO', ...extraRecurrence],
        // Google always sends one: without it the next run would list in full (#377 backfill).
        iCalUID: `${master}@example.test`,
      },
    ],
    nextSyncToken: `${master}-token-1`,
  })
  read.listGoogleInstances.mockResolvedValue([])
  expect(await syncGoogleCalendar(OWNER, calendarId, new Date())).toMatchObject({
    kind: 'synced',
  })
  const link = await linkOf(master)
  expect(link).toMatchObject({ kind: 'series', state: 'active' })
  return link!.seriesId!
}

/** An incremental sync listing one changed instance. */
async function syncChange(
  calendarId: string,
  item: GoogleEvent,
  token: string,
): Promise<GoogleImportSummary> {
  read.listGoogleEvents.mockResolvedValueOnce({
    kind: 'events',
    events: [item],
    nextSyncToken: token,
  })
  read.listGoogleInstances.mockResolvedValue([])
  const outcome = await syncGoogleCalendar(OWNER, calendarId, new Date())
  expect(outcome).toMatchObject({ kind: 'synced' })
  return (outcome as Extract<typeof outcome, { kind: 'synced' }>).summary
}

async function linkOf(googleEventId: string) {
  const [row] = await db
    .select()
    .from(googleEventLinks)
    .where(
      and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.googleEventId, googleEventId)),
    )
  return row
}

/** Google's override of the instance at `slot`, moved three hours later. */
function overrideOf(master: string, slot: Date, etag: string): GoogleEvent {
  const start = new Date(slot.getTime() + OVERRIDE_MOVE_MS)
  return {
    id: `${master}_${icalUtc(slot)}`,
    etag,
    status: 'confirmed',
    summary: 'Gym (late)',
    recurringEventId: master,
    originalStartTime: utc(slot),
    start: utc(start),
    end: utc(new Date(start.getTime() + DURATION_MIN * MS_PER_MINUTE)),
  }
}

/** The series' upcoming occurrence of week `CHANGED_WEEK`, marked completed in Cybond. */
async function completeUpcoming(seriesId: string): Promise<Row> {
  const slot = new Date(nextMondaySlot().getTime() + CHANGED_WEEK * MS_PER_WEEK)
  const [row] = await rowsOnDayOf(seriesId, slot)
  expect(row).toMatchObject({ startAt: slot, status: 'pending' })
  await db.update(events).set({ status: 'completed' }).where(eq(events.id, row!.id))
  return { ...row!, status: 'completed' }
}

/** A row of the series `weeksBack` weeks before the next Monday slot, as an earlier sweep left it. */
async function plantPast(seriesId: string, weeksBack: number, status: 'pending' | 'completed') {
  const slot = new Date(nextMondaySlot().getTime() - weeksBack * MS_PER_WEEK)
  expect(await rowsOnDayOf(seriesId, slot)).toEqual([])
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      seriesId,
      title: 'Gym',
      startAt: slot,
      endAt: new Date(slot.getTime() + DURATION_MIN * MS_PER_MINUTE),
      status,
    })
    .returning({ id: events.id, startAt: events.startAt, status: events.status })
  return { id: row!.id, startAt: row!.startAt!, status: row!.status }
}

/** The override's link: suppressed, with no target and Google's own slot. */
async function expectSuppressed(master: string, slot: Date): Promise<void> {
  expect(await linkOf(`${master}_${icalUtc(slot)}`)).toMatchObject({
    kind: 'override',
    state: 'suppressed',
    eventId: null,
    seriesId: null,
    recurringEventId: master,
    originalStartAt: slot,
  })
}

describe('a Google override of an occurrence the sync may not replace (#420)', () => {
  it('an upcoming completed occurrence holds its slot, through a later change too', async () => {
    const calendarId = 'completed@example.com'
    const master = 'gym0420c'
    const seriesId = await importSeries(calendarId, master)
    const completed = await completeUpcoming(seriesId)

    await syncChange(calendarId, overrideOf(master, completed.startAt, '"o1"'), `${master}-t2`)

    expect(await rowsOnDayOf(seriesId, completed.startAt)).toEqual([completed])
    await expectSuppressed(master, completed.startAt)

    // Google changes the override again: the suppressed link is never written.
    await syncChange(calendarId, overrideOf(master, completed.startAt, '"o2"'), `${master}-t3`)

    expect(await rowsOnDayOf(seriesId, completed.startAt)).toEqual([completed])
    await expectSuppressed(master, completed.startAt)
    expect(await linkOf(`${master}_${icalUtc(completed.startAt)}`)).toMatchObject({ etag: '"o1"' })
  })

  it.each([
    ['a completed occurrence two weeks ago', IN_WINDOW_WEEKS, 'completed'],
    ['a pending occurrence older than the window', OUT_OF_WINDOW_WEEKS, 'pending'],
    ['a completed occurrence older than the window', OUT_OF_WINDOW_WEEKS, 'completed'],
  ] as const)('%s holds its slot', async (_label, weeksBack, status) => {
    const calendarId = `past-${weeksBack}-${status}@example.com`
    const master = `gym0420p${weeksBack}${status[0]}`
    const seriesId = await importSeries(calendarId, master)
    const planted = await plantPast(seriesId, weeksBack, status)

    await syncChange(calendarId, overrideOf(master, planted.startAt, '"o1"'), `${master}-t2`)

    expect(await rowsOnDayOf(seriesId, planted.startAt)).toEqual([planted])
    await expectSuppressed(master, planted.startAt)
  })

  it('a cancellation of a completed occurrence keeps the row and skips the slot', async () => {
    const calendarId = 'cancel-completed@example.com'
    const master = 'gym0420x'
    const seriesId = await importSeries(calendarId, master)
    const completed = await completeUpcoming(seriesId)
    const childId = `${master}_${icalUtc(completed.startAt)}`

    await syncChange(
      calendarId,
      {
        id: childId,
        etag: '"c1"',
        status: 'cancelled',
        recurringEventId: master,
        originalStartTime: utc(completed.startAt),
      },
      `${master}-t2`,
    )

    expect(await rowsOnDayOf(seriesId, completed.startAt)).toEqual([completed])
    expect(await linkOf(childId)).toMatchObject({
      kind: 'cancelled',
      state: 'active',
      seriesId,
      originalStartAt: completed.startAt,
    })
  })

  it('a cancellation listed alone reads its slot: the pending row at the edited time stays beside a completed one (#587)', async () => {
    // A rule edit in Cybond moved the series an hour later, so the occurrence
    // may stand at Google's 09:00 or at the rule's 10:00. The 09:00 row is
    // completed and a pending row stands at 10:00 the same day. Before #587 a
    // cancellation read no slot, so it took the 09:00 slot as empty and deleted
    // the 10:00 row, unless the run read that slot for another child.
    const calendarId = 'cancel-edited@example.com'
    const master = 'gym0587x'
    const seriesId = await importSeries(calendarId, master)
    const completed = await completeUpcoming(seriesId)
    await db
      .update(eventSeries)
      .set({ startMinutes: START_MINUTES + EDIT_SHIFT_MINUTES })
      .where(eq(eventSeries.id, seriesId))
    const edited = new Date(completed.startAt.getTime() + EDIT_SHIFT_MINUTES * MS_PER_MINUTE)
    const [pending] = await db
      .insert(events)
      .values({
        userId: OWNER,
        seriesId,
        title: 'Gym',
        startAt: edited,
        endAt: new Date(edited.getTime() + DURATION_MIN * MS_PER_MINUTE),
        status: 'pending',
      })
      .returning({ id: events.id, startAt: events.startAt, status: events.status })
    const childId = `${master}_${icalUtc(completed.startAt)}`

    await syncChange(
      calendarId,
      {
        id: childId,
        etag: '"c1"',
        status: 'cancelled',
        recurringEventId: master,
        originalStartTime: utc(completed.startAt),
      },
      `${master}-t2`,
    )

    expect(await rowsOnDayOf(seriesId, completed.startAt)).toEqual([completed, pending])
    expect(await linkOf(childId)).toMatchObject({ kind: 'cancelled', state: 'active', seriesId })
  })

  it('an RDATE on an upcoming completed occurrence adds no second row beside it (#880)', async () => {
    const calendarId = 'rdate-completed@example.com'
    const master = 'gym0880r'
    const seriesId = await importSeries(calendarId, master)
    const completed = await completeUpcoming(seriesId)
    const first = new Date(nextMondaySlot().getTime() - MASTER_WEEKS_BACK * MS_PER_WEEK)

    // The new rule ends the week before the completed Monday, so the series is
    // rebuilt without it, but an RDATE names that Monday again.
    await syncChange(
      calendarId,
      {
        id: master,
        etag: '"m2"',
        status: 'confirmed',
        summary: 'Gym',
        start: utc(first),
        end: utc(new Date(first.getTime() + DURATION_MIN * MS_PER_MINUTE)),
        recurrence: [
          `RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=${icalUtc(new Date(completed.startAt.getTime() - MS_PER_WEEK))}`,
          `RDATE:${icalUtc(completed.startAt)}`,
        ],
        iCalUID: `${master}@example.test`,
      },
      `${master}-t2`,
    )

    expect(await rowsOnDayOf(seriesId, completed.startAt)).toEqual([completed])
  })
})

describe('a Google override of a checked-in occurrence (#813)', () => {
  /** A check-in naming the series' upcoming occurrence of week `CHANGED_WEEK`. */
  async function checkInUpcoming(seriesId: string): Promise<{ row: Row; checkInId: string }> {
    const slot = new Date(nextMondaySlot().getTime() + CHANGED_WEEK * MS_PER_WEEK)
    const [row] = await rowsOnDayOf(seriesId, slot)
    expect(row).toMatchObject({ startAt: slot, status: 'pending' })
    const [checkIn] = await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: row!.id, seriesId, occurredAt: slot, results: [] })
      .returning({ id: checkIns.id })
    return { row: row!, checkInId: checkIn!.id }
  }

  async function eventIdOf(checkInId: string): Promise<string | null> {
    const [row] = await db
      .select({ eventId: checkIns.eventId })
      .from(checkIns)
      .where(eq(checkIns.id, checkInId))
    return row!.eventId
  }

  it('an override on its slot leaves the row and its check-in in place', async () => {
    const calendarId = 'checked-in-override@example.com'
    const master = 'gym0813o'
    const seriesId = await importSeries(calendarId, master)
    const { row, checkInId } = await checkInUpcoming(seriesId)

    await syncChange(calendarId, overrideOf(master, row.startAt, '"o1"'), `${master}-t2`)

    expect(await rowsOnDayOf(seriesId, row.startAt)).toEqual([row])
    expect(await eventIdOf(checkInId)).toBe(row.id)
    await expectSuppressed(master, row.startAt)
  })

  it('a cancellation of its slot leaves the row and its check-in in place', async () => {
    const calendarId = 'checked-in-cancel@example.com'
    const master = 'gym0813c'
    const seriesId = await importSeries(calendarId, master)
    const { row, checkInId } = await checkInUpcoming(seriesId)

    await syncChange(
      calendarId,
      {
        id: `${master}_${icalUtc(row.startAt)}`,
        etag: '"c1"',
        status: 'cancelled',
        recurringEventId: master,
        originalStartTime: utc(row.startAt),
      },
      `${master}-t2`,
    )

    expect(await rowsOnDayOf(seriesId, row.startAt)).toEqual([row])
    expect(await eventIdOf(checkInId)).toBe(row.id)
    expect(await linkOf(`${master}_${icalUtc(row.startAt)}`)).toMatchObject({
      kind: 'cancelled',
      state: 'active',
      seriesId,
      eventId: null,
    })
  })

  /** A check-in on the event a link names. */
  async function checkInLinked(googleEventId: string, seriesId: string) {
    const link = (await linkOf(googleEventId))!
    expect(link.eventId).not.toBeNull()
    const [row] = await db.select().from(events).where(eq(events.id, link.eventId!))
    const [checkIn] = await db
      .insert(checkIns)
      .values({
        userId: OWNER,
        eventId: row!.id,
        seriesId,
        occurredAt: row!.startAt!,
        results: [],
      })
      .returning({ id: checkIns.id })
    return { eventId: row!.id, checkInId: checkIn!.id }
  }

  async function expectRowKept(eventId: string, checkInId: string): Promise<void> {
    const rows = await db.select({ id: events.id }).from(events).where(eq(events.id, eventId))
    expect(rows).toHaveLength(1)
    expect(await eventIdOf(checkInId)).toBe(eventId)
  }

  it('the delete batch refuses a checked-in row a plan names (the SQL guard alone, #813)', async () => {
    // No plan names one now; this is the race where a check-in lands after the state read.
    const calendarId = 'guard@example.com'
    const master = 'gym0813g'
    const seriesId = await importSeries(calendarId, master)
    const { row, checkInId } = await checkInUpcoming(seriesId)
    const other = await rowsOnDayOf(
      seriesId,
      new Date(row.startAt.getTime() + CHANGED_WEEK * MS_PER_WEEK),
    )
    planner.forced = [row.id]
    try {
      await syncChange(calendarId, overrideOf(master, other[0]!.startAt, '"o1"'), `${master}-t2`)
    } finally {
      planner.forced = []
    }

    expect(await rowsOnDayOf(seriesId, row.startAt)).toEqual([row])
    expect(await eventIdOf(checkInId)).toBe(row.id)
  })

  it('a linked override Google cancels keeps its checked-in row, detached, counted as none removed', async () => {
    const calendarId = 'linked-cancel@example.com'
    const master = 'gym0813l'
    const seriesId = await importSeries(calendarId, master)
    const slot = new Date(nextMondaySlot().getTime() + CHANGED_WEEK * MS_PER_WEEK)
    const childId = `${master}_${icalUtc(slot)}`
    await syncChange(calendarId, overrideOf(master, slot, '"o1"'), `${master}-t2`)
    const { eventId, checkInId } = await checkInLinked(childId, seriesId)

    const summary = await syncChange(
      calendarId,
      {
        id: childId,
        etag: '"c1"',
        status: 'cancelled',
        recurringEventId: master,
        originalStartTime: utc(slot),
      },
      `${master}-t3`,
    )

    await expectRowKept(eventId, checkInId)
    expect(await linkOf(childId)).toMatchObject({ state: 'detached', eventId })
    expect(summary.removed).toBe(0)
  })

  it('a deleted master keeps its checked-in override: the retire path detaches it', async () => {
    const calendarId = 'linked-retire@example.com'
    const master = 'gym0813r'
    const seriesId = await importSeries(calendarId, master)
    const slot = new Date(nextMondaySlot().getTime() + CHANGED_WEEK * MS_PER_WEEK)
    const childId = `${master}_${icalUtc(slot)}`
    await syncChange(calendarId, overrideOf(master, slot, '"o1"'), `${master}-t2`)
    const { eventId, checkInId } = await checkInLinked(childId, seriesId)

    await syncChange(calendarId, { id: master, etag: '"m2"', status: 'cancelled' }, `${master}-t3`)

    await expectRowKept(eventId, checkInId)
    expect(await linkOf(childId)).toMatchObject({ state: 'detached', eventId })
  })

  it('a dropped RDATE keeps its checked-in row: the link detaches, none counted removed', async () => {
    const calendarId = 'linked-rdate@example.com'
    const master = 'gym0813d'
    const rdate = new Date(nextMondaySlot().getTime() + CHANGED_WEEK * MS_PER_WEEK + 2 * MS_PER_DAY)
    const seriesId = await importSeries(calendarId, master, [`RDATE:${icalUtc(rdate)}`])
    const childId = `${master}_${icalUtc(rdate)}`
    const { eventId, checkInId } = await checkInLinked(childId, seriesId)
    const first = new Date(nextMondaySlot().getTime() - MASTER_WEEKS_BACK * MS_PER_WEEK)

    const summary = await syncChange(
      calendarId,
      {
        id: master,
        etag: '"m2"',
        status: 'confirmed',
        summary: 'Gym',
        start: utc(first),
        end: utc(new Date(first.getTime() + DURATION_MIN * MS_PER_MINUTE)),
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
        iCalUID: `${master}@example.test`,
      },
      `${master}-t2`,
    )

    await expectRowKept(eventId, checkInId)
    expect(await linkOf(childId)).toMatchObject({ state: 'detached', eventId })
    expect(summary.removed).toBe(0)
  })
})

describe('a Google override moved onto a checked-in occurrence’s slot (#796)', () => {
  /** The series' upcoming slot of week `week`, counted from the first upcoming one. */
  function slotOf(week: number): Date {
    return new Date(nextMondaySlot().getTime() + week * MS_PER_WEEK)
  }

  /** Google's override of the instance at `from`, moved onto the instant `onto`. */
  function movedOnto(master: string, from: Date, onto: Date, etag: string): GoogleEvent {
    return {
      ...overrideOf(master, from, etag),
      start: utc(onto),
      end: utc(new Date(onto.getTime() + DURATION_MIN * MS_PER_MINUTE)),
    }
  }

  /** A check-in naming `row`; its id. */
  async function checkIn(row: Row, seriesId: string): Promise<string> {
    const [inserted] = await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: row.id, seriesId, occurredAt: row.startAt, results: [] })
      .returning({ id: checkIns.id })
    return inserted!.id
  }

  async function eventIdOf(checkInId: string): Promise<string | null> {
    const [row] = await db
      .select({ eventId: checkIns.eventId })
      .from(checkIns)
      .where(eq(checkIns.id, checkInId))
    return row!.eventId
  }

  /** The upcoming pending row of the series at `slot`, alone on its day. */
  async function rowAt(seriesId: string, slot: Date): Promise<Row> {
    const rows = await rowsOnDayOf(seriesId, slot)
    expect(rows).toEqual([{ id: expect.any(String), startAt: slot, status: 'pending' }])
    return rows[0]!
  }

  it('a new override on its slot leaves the row and its check-in beside it', async () => {
    const calendarId = 'moved-onto-checked-in@example.com'
    const master = 'gym0796n'
    const seriesId = await importSeries(calendarId, master)
    const from = slotOf(CHANGED_WEEK - 1)
    const onto = slotOf(CHANGED_WEEK)
    const row = await rowAt(seriesId, onto)
    const checkInId = await checkIn(row, seriesId)

    const summary = await syncChange(
      calendarId,
      movedOnto(master, from, onto, '"o1"'),
      `${master}-t2`,
    )

    const link = await linkOf(`${master}_${icalUtc(from)}`)
    expect(link).toMatchObject({ kind: 'override', state: 'active' })
    const here = await rowsOnDayOf(seriesId, onto)
    expect(here).toHaveLength(2)
    expect(here).toEqual(
      expect.arrayContaining([row, { id: link!.eventId, startAt: onto, status: 'pending' }]),
    )
    expect(await eventIdOf(checkInId)).toBe(row.id)
    expect(await rowsOnDayOf(seriesId, from)).toEqual([])
    expect(summary).toMatchObject({ created: 1, removed: 1 })
  })

  it('a stored override moved onto its slot leaves the row and its check-in beside it', async () => {
    const calendarId = 'moved-again-onto-checked-in@example.com'
    const master = 'gym0796m'
    const seriesId = await importSeries(calendarId, master)
    const from = slotOf(CHANGED_WEEK - 1)
    const onto = slotOf(CHANGED_WEEK)
    await syncChange(calendarId, overrideOf(master, from, '"o1"'), `${master}-t2`)
    const row = await rowAt(seriesId, onto)
    const checkInId = await checkIn(row, seriesId)

    const summary = await syncChange(
      calendarId,
      movedOnto(master, from, onto, '"o2"'),
      `${master}-t3`,
    )

    const link = await linkOf(`${master}_${icalUtc(from)}`)
    expect(link).toMatchObject({ kind: 'override', state: 'active', etag: '"o2"' })
    const here = await rowsOnDayOf(seriesId, onto)
    expect(here).toHaveLength(2)
    expect(here).toEqual(
      expect.arrayContaining([row, { id: link!.eventId, startAt: onto, status: 'pending' }]),
    )
    expect(await eventIdOf(checkInId)).toBe(row.id)
    expect(summary).toMatchObject({ updated: 1, removed: 0 })
  })

  it('a row with no check-in on that slot is still cleared', async () => {
    const calendarId = 'moved-onto-plain@example.com'
    const master = 'gym0796p'
    const seriesId = await importSeries(calendarId, master)
    const from = slotOf(CHANGED_WEEK - 1)
    const onto = slotOf(CHANGED_WEEK)
    await rowAt(seriesId, onto)

    const summary = await syncChange(
      calendarId,
      movedOnto(master, from, onto, '"o1"'),
      `${master}-t2`,
    )

    const link = await linkOf(`${master}_${icalUtc(from)}`)
    expect(await rowsOnDayOf(seriesId, onto)).toEqual([
      { id: link!.eventId, startAt: onto, status: 'pending' },
    ])
    expect(summary).toMatchObject({ created: 1, removed: 2 })
  })
})
