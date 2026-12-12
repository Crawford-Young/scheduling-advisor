import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// An "All in series" time move on an IMPORTED series against a real Postgres
// (#474, docs/agents/google-import.md). The move shifts the rule and the
// occurrences that exist; the days past the series' mark have none yet, and a
// later generation sweep fills them at the new time. It must still leave what
// Google holds: no occurrence on a day Google skips (an EXDATE, a cancelled
// instance), and only the override's own event on the day Google moved one.
// The move runs through the core as the web action calls it, and through the
// MCP tool; the sweep runs two weeks later, with only `Date` moved on, and a
// rule edit after it rebuilds the series the same way. The move adds its shift
// to the series' `import_offset_min`, by which Google's skipped slots follow
// it; a sync that writes the series from Google again sets it back to 0. A
// cancellation or an override Google sends after the move finds the moved
// occurrence through the same offset (#496). Only
// `next/cache`, `server-only` and the Google read client are mocked; the
// series, the calendar and the links are seeded as the sync stores them.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { generateEvents } from '@/server/generation'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { McpActorClaims } from '@/server/mcp/actor'
import { createMcpServer, type WriteHooks } from '@/server/mcp/server'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { connectTo, type ToolCallReply } from '../mocks/mcp-connection'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '47400000-0000-4000-8000-000000000474'
const CAL = 'person@example.com'
const MASTER = 'gym0474'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const MINUTES_PER_DAY = 24 * 60
const START_MINUTES = 6 * 60
const DURATION_MIN = 30
/** The rule edit after the move and the sweep: a longer session at the same time. */
const EDITED_DURATION_MIN = 45
/** The move: every occurrence an hour later, the same length. */
const MOVE_MS = MS_PER_HOUR
const MOVE_MIN = MOVE_MS / MS_PER_MINUTE
const MOVED_START_MINUTES = START_MINUTES + MOVE_MIN
/** A skipped slot that already lies under the mark: counted from the first upcoming occurrence. */
const INSIDE_INDEX = 3
/** Slots past the mark, in days after the last occurrence generated so far. */
const EXDATE_DAYS = 3
const CANCELLED_DAYS = 5
const OVERRIDE_DAYS = 7
/** The days past the mark that Google holds as the rule has them. */
const PLAIN_DAYS = [2, 4, 6, 8] as const
/** Google moved the overridden instance two hours later. */
const OVERRIDE_MOVE_MS = 2 * MS_PER_HOUR
/** How long after the move the sweep runs: long enough to pass every slot above. */
const SWEEP_AFTER_MS = 14 * MS_PER_DAY
/** The sync token a seeded calendar holds, so the sync after a move lists changes only. */
const SEEDED_SYNC_TOKEN = 'token-seeded'

/** The DST case: a weekly Saturday 06:00 series in New York, moved to Sunday. */
const NEW_YORK = 'America/New_York'
const SATURDAY = 6
/** Saturday 9 January 2027, noon UTC: the series is created then, its mark before March. */
const DST_CREATED_AT = new Date('2027-01-09T12:00:00Z')
/** Saturday 13 March 2027 06:00 EST, the eve of the spring-forward: an EXDATE. */
const DST_EXDATE = new Date('2027-03-13T11:00:00Z')
/** That Sunday 06:00 EDT: where the moved rule would put the skipped day's occurrence. */
const DST_SKIPPED_SUNDAY = new Date('2027-03-14T10:00:00Z')
/** Sundays either side of it, 06:00 EST and 06:00 EDT. */
const DST_SUNDAY_BEFORE = new Date('2027-03-07T11:00:00Z')
const DST_SUNDAY_AFTER = new Date('2027-03-21T10:00:00Z')
/** The #496 case: a weekly Monday series; Google cancels one week and moves another. */
const MONDAY = 1
const CANCELLED_WEEK = 2
const OVERRIDE_WEEK = 4
/** Google moved that week's instance three hours later. */
const GOOGLE_OVERRIDE_MOVE_MS = 3 * MS_PER_HOUR
/** The weekly move: Saturday to Sunday, one wall-clock day. */
const DST_MOVE_MIN = 24 * 60
/** Long enough after the create for the sweep to pass the Sunday after. */
const DST_SWEEP_AFTER_MS = 28 * MS_PER_DAY

const ALLOW_WRITES: WriteHooks = {
  beforeWrite: async () => 'allow',
  afterWrite: async () => undefined,
}

const ACTOR: McpActorClaims = {
  userId: OWNER,
  grantId: 'pg-grant',
  clientName: 'pg-client',
  scopes: ['cybond.read', 'cybond.write'],
  timeZone: 'UTC',
  planActive: true,
}

interface Occurrence {
  readonly id: string
  readonly startAt: Date
  readonly endAt: Date
}

interface Seeded {
  readonly id: string
  /** The occurrence the person moves: the first upcoming one. */
  readonly first: Occurrence
  /** A skipped slot under the mark. */
  readonly inside: Date
  /** Slots past the mark, each as Google's rule has it (06:00 UTC). */
  readonly exdate: Date
  readonly cancelled: Date
  readonly overrideSlot: Date
  readonly overrideId: string
  readonly plain: readonly Date[]
}

type Move = (seeded: Seeded) => Promise<void>

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-move@example.test', name: 'Owner', username: 'pg_move' })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
})

afterEach(() => {
  vi.useRealTimers()
})

async function seriesRow(seriesId: string) {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  return series!
}

async function pendingOf(seriesId: string): Promise<Occurrence[]> {
  const rows = await db
    .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
    .from(events)
    .where(
      and(
        eq(events.userId, OWNER),
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
  return rows.map((row) => ({ id: row.id, startAt: row.startAt!, endAt: row.endAt! }))
}

/**
 * A daily 06:00 UTC series as a sync leaves an imported one, generated to its
 * 8-week mark. Its master link holds two EXDATEs (one under the mark, one past
 * it); past the mark one instance is cancelled and one is an override whose
 * event Google moved. `master` keeps each series' Google ids apart.
 */
async function seedImported(title: string, master: string): Promise<Seeded> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const upcoming = await pendingOf(id)
  const first = upcoming[0]!
  const inside = upcoming[INSIDE_INDEX]!
  const last = upcoming.at(-1)!.startAt
  const slot = (days: number): Date => new Date(last.getTime() + days * MS_PER_DAY)
  const overrideSlot = slot(OVERRIDE_DAYS)
  const overrideStart = new Date(overrideSlot.getTime() + OVERRIDE_MOVE_MS)

  await db.delete(events).where(eq(events.id, inside.id))
  const [override] = await db
    .insert(events)
    .values({
      userId: OWNER,
      seriesId: id,
      title: `${title} (moved)`,
      startAt: overrideStart,
      endAt: new Date(overrideStart.getTime() + DURATION_MIN * MS_PER_MINUTE),
    })
    .returning({ id: events.id })
  const link = { userId: OWNER, calendarId: CAL, etag: '"e1"' }
  await db.insert(googleEventLinks).values([
    {
      ...link,
      googleEventId: master,
      kind: 'series',
      icalUid: `${master}@example.test`,
      seriesId: id,
      exdates: [inside.startAt.toISOString(), slot(EXDATE_DAYS).toISOString()],
    },
    {
      ...link,
      googleEventId: `${master}_cancelled`,
      kind: 'cancelled',
      seriesId: id,
      recurringEventId: master,
      originalStartAt: slot(CANCELLED_DAYS),
    },
    {
      ...link,
      googleEventId: `${master}_override`,
      kind: 'override',
      eventId: override!.id,
      recurringEventId: master,
      originalStartAt: overrideSlot,
    },
  ])
  return {
    id,
    first,
    inside: inside.startAt,
    exdate: slot(EXDATE_DAYS),
    cancelled: slot(CANCELLED_DAYS),
    overrideSlot,
    overrideId: override!.id,
    plain: PLAIN_DAYS.map(slot),
  }
}

/** Where the move puts the first upcoming occurrence. */
function movedTimes(seeded: Seeded): { readonly startAt: string; readonly endAt: string } {
  return {
    startAt: new Date(seeded.first.startAt.getTime() + MOVE_MS).toISOString(),
    endAt: new Date(seeded.first.endAt.getTime() + MOVE_MS).toISOString(),
  }
}

/** The move as the web's "All in series" action makes it: the core, with the session's id. */
const moveInApp: Move = async (seeded) => {
  const result = await updateSeriesOccurrencesFor(OWNER, {
    eventId: seeded.first.id,
    ...movedTimes(seeded),
  })
  expect(result).toHaveProperty('data')
}

/** The move as an MCP client makes it: `update_event` with scope `series`, through the server. */
const moveOverMcp: Move = async (seeded) => {
  const connection = await connectTo(createMcpServer(ACTOR, { writeHooks: ALLOW_WRITES }))
  const reply = await connection.request('tools/call', {
    name: 'update_event',
    arguments: { id: seeded.first.id, scope: 'series', ...movedTimes(seeded) },
  })
  expect(reply.error).toBeUndefined()
  expect((reply.result as ToolCallReply).isError).not.toBe(true)
}

/** The generation sweep as it runs `after` ms from now: only `Date` moves on. */
async function sweepLater(after = SWEEP_AFTER_MS): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + after })
  await generateEvents(OWNER)
}

/** A rule edit as the web's series form sends it: a longer session, the time kept. */
async function lengthen(seriesId: string): Promise<void> {
  const result = await updateSeriesFor(OWNER, { id: seriesId, durationMin: EDITED_DURATION_MIN })
  expect(result).toHaveProperty('data')
}

/** An instant as an iCalendar UTC date-time (`20270101T060000Z`). */
function icalUtc(instant: Date): string {
  return instant
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

/**
 * Google's master of a seeded series, changed (a new etag) but still daily at
 * 06:00 UTC from the first occurrence, with the seeded EXDATEs.
 */
function googleMaster(seeded: Seeded, title: string, master: string): GoogleEvent {
  const start = seeded.first.startAt
  return {
    id: master,
    etag: '"e2"',
    status: 'confirmed',
    summary: title,
    start: { dateTime: start.toISOString(), timeZone: 'UTC' },
    end: {
      dateTime: new Date(start.getTime() + DURATION_MIN * MS_PER_MINUTE).toISOString(),
      timeZone: 'UTC',
    },
    recurrence: [`EXDATE:${icalUtc(seeded.inside)},${icalUtc(seeded.exdate)}`, 'RRULE:FREQ=DAILY'],
    iCalUID: `${master}@example.test`,
  }
}

/** The days Google skips are empty, the override stands alone on its day, and the rest hold the rule at `minutes`. */
function expectGooglesDays(rows: readonly Occurrence[], seeded: Seeded, minutes: number): void {
  expect(onDayOf(rows, seeded.inside)).toEqual([])
  expect(onDayOf(rows, seeded.exdate)).toEqual([])
  expect(onDayOf(rows, seeded.cancelled)).toEqual([])
  expect(onDayOf(rows, seeded.overrideSlot).map((row) => row.id)).toEqual([seeded.overrideId])
  for (const day of seeded.plain) {
    expect(onDayOf(rows, day).map((row) => minutesOfDay(row.startAt))).toEqual([minutes])
  }
}

/** The series' pending occurrences on the UTC day of `slot` (the series' own zone). */
function onDayOf(rows: readonly Occurrence[], slot: Date): Occurrence[] {
  const day = Math.floor(slot.getTime() / MS_PER_DAY)
  return rows.filter((row) => Math.floor(row.startAt.getTime() / MS_PER_DAY) === day)
}

function minutesOfDay(instant: Date): number {
  return (instant.getTime() / MS_PER_MINUTE) % MINUTES_PER_DAY
}

describe('a sweep after an "All in series" move keeps what Google holds (#474)', () => {
  it('leaves Google’s skipped days empty when the series was never moved', async () => {
    const seeded = await seedImported('Gym, not moved', `${MASTER}a`)

    await sweepLater()

    const after = await pendingOf(seeded.id)
    expect(onDayOf(after, seeded.exdate)).toEqual([])
    expect(onDayOf(after, seeded.cancelled)).toEqual([])
    expect(onDayOf(after, seeded.overrideSlot).map((row) => row.id)).toEqual([seeded.overrideId])
    // The sweep did pass the mark: the days around hold the rule's occurrence.
    for (const day of seeded.plain) {
      expect(onDayOf(after, day).map((row) => row.startAt)).toEqual([day])
    }
  })

  it.each([
    ['in the app', `${MASTER}b`, moveInApp],
    ['over MCP', `${MASTER}c`, moveOverMcp],
  ] as const)(
    'does the same after a move made %s, and after a rule edit',
    async (_path, master, move) => {
      const seeded = await seedImported(`Gym, moved ${master}`, master)

      await move(seeded)

      // The move itself: the rule, the offset, and the override's event with the rest.
      const series = await seriesRow(seeded.id)
      expect(series.startMinutes).toBe(MOVED_START_MINUTES)
      expect(series.importOffsetMin).toBe(MOVE_MIN)
      const [override] = await db.select().from(events).where(eq(events.id, seeded.overrideId))
      expect(override!.startAt).toEqual(
        new Date(seeded.overrideSlot.getTime() + OVERRIDE_MOVE_MS + MOVE_MS),
      )

      await sweepLater()

      // Under the mark nothing is generated again; past it, the days Google
      // skips stay empty, and the sweep did pass the mark, on the moved rule.
      expectGooglesDays(await pendingOf(seeded.id), seeded, MOVED_START_MINUTES)

      // A rule edit rebuilds the upcoming occurrences from the same shifted slots.
      await lengthen(seeded.id)

      const rebuilt = await pendingOf(seeded.id)
      expectGooglesDays(rebuilt, seeded, MOVED_START_MINUTES)
      for (const day of seeded.plain) {
        const [row] = onDayOf(rebuilt, day)
        expect(row!.endAt.getTime() - row!.startAt.getTime()).toBe(
          EDITED_DURATION_MIN * MS_PER_MINUTE,
        )
      }
      expect((await seriesRow(seeded.id)).importOffsetMin).toBe(MOVE_MIN)
    },
  )

  it('adds up two moves, and a move back cancels them out', async () => {
    const seeded = await seedImported('Gym, moved twice', `${MASTER}d`)

    await moveInApp(seeded)
    const [again] = await pendingOf(seeded.id)
    await moveInApp({ ...seeded, first: again! })
    expect((await seriesRow(seeded.id)).importOffsetMin).toBe(2 * MOVE_MIN)
    await sweepLater()
    expectGooglesDays(await pendingOf(seeded.id), seeded, START_MINUTES + 2 * MOVE_MIN)
    vi.useRealTimers()

    const [moved] = await pendingOf(seeded.id)
    const back = await updateSeriesOccurrencesFor(OWNER, {
      eventId: moved!.id,
      startAt: new Date(moved!.startAt.getTime() - 2 * MOVE_MS).toISOString(),
      endAt: new Date(moved!.endAt.getTime() - 2 * MOVE_MS).toISOString(),
    })
    expect(back).toHaveProperty('data')
    expect((await seriesRow(seeded.id)).importOffsetMin).toBe(0)
  })

  it('sets the offset back to 0 when a sync writes the series from Google again', async () => {
    const title = 'Gym, moved then synced'
    const master = `${MASTER}e`
    const seeded = await seedImported(title, master)
    await db
      .update(googleImportCalendars)
      .set({ syncToken: SEEDED_SYNC_TOKEN })
      .where(eq(googleImportCalendars.userId, OWNER))
    await moveInApp(seeded)
    expect((await seriesRow(seeded.id)).importOffsetMin).toBe(MOVE_MIN)

    read.listGoogleEvents.mockResolvedValueOnce({
      kind: 'events',
      events: [googleMaster(seeded, title, master)],
      nextSyncToken: 'token-after-move',
    })
    read.listGoogleInstances.mockResolvedValue([])
    const outcome = await syncGoogleCalendar(OWNER, CAL, new Date())
    expect(outcome).toMatchObject({ kind: 'synced' })
    expect(read.listGoogleEvents).toHaveBeenCalledWith(OWNER, {
      calendarId: CAL,
      syncToken: SEEDED_SYNC_TOKEN,
      now: expect.any(Date),
    })

    // Back on Google's time, and Google's slots are the series' own again.
    const series = await seriesRow(seeded.id)
    expect(series.startMinutes).toBe(START_MINUTES)
    expect(series.importOffsetMin).toBe(0)
    await sweepLater()
    expectGooglesDays(await pendingOf(seeded.id), seeded, START_MINUTES)
  })

  it('moves Google’s skipped day on the series’ own wall clock across a DST change', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: DST_CREATED_AT })
    const created = await createSeriesFor(OWNER, {
      title: 'Swim, moved across DST',
      freq: 'weekly',
      weekdays: [SATURDAY],
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: NEW_YORK,
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const id = created.data.id
    const [first, ...rest] = await pendingOf(id)
    // The EXDATE lies past the mark, so only a later sweep can reach its day.
    expect(rest.at(-1)!.startAt.getTime()).toBeLessThan(DST_EXDATE.getTime())
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      etag: '"e1"',
      googleEventId: `${MASTER}dst`,
      kind: 'series',
      icalUid: `${MASTER}dst@example.test`,
      seriesId: id,
      exdates: [DST_EXDATE.toISOString()],
    })

    // Saturday 06:00 EST → Sunday 06:00 EST: one wall-clock day.
    const moved = await updateSeriesOccurrencesFor(OWNER, {
      eventId: first!.id,
      startAt: new Date(first!.startAt.getTime() + MS_PER_DAY).toISOString(),
      endAt: new Date(first!.endAt.getTime() + MS_PER_DAY).toISOString(),
    })
    expect(moved).toHaveProperty('data')
    expect((await seriesRow(id)).importOffsetMin).toBe(DST_MOVE_MIN)

    await sweepLater(DST_SWEEP_AFTER_MS)

    const starts = (await pendingOf(id)).map((row) => row.startAt.toISOString())
    // The Sundays either side keep 06:00 on their own offset; the skipped one
    // stays empty, though Google's slot is 23 real hours before it.
    expect(starts).toContain(DST_SUNDAY_BEFORE.toISOString())
    expect(starts).toContain(DST_SUNDAY_AFTER.toISOString())
    expect(starts).not.toContain(DST_SKIPPED_SUNDAY.toISOString())
    expect(starts).not.toContain(DST_EXDATE.toISOString())
  })
})

describe('a Google change to one instance after an "All in series" move (#496)', () => {
  it('cancels and overrides the moved occurrence of that week, and the slot stays skipped', async () => {
    const title = 'Gym, moved then cancelled'
    const master = `${MASTER}w`
    const created = await createSeriesFor(OWNER, {
      title,
      freq: 'weekly',
      weekdays: [MONDAY],
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const id = created.data.id
    const upcoming = await pendingOf(id)
    const first = upcoming[0]!
    // Google's slots, as the rule had them before the move.
    const cancelledSlot = upcoming[CANCELLED_WEEK]!.startAt
    const overrideSlot = upcoming[OVERRIDE_WEEK]!.startAt
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      etag: '"e1"',
      googleEventId: master,
      kind: 'series',
      icalUid: `${master}@example.test`,
      seriesId: id,
    })
    await db
      .update(googleImportCalendars)
      .set({ syncToken: SEEDED_SYNC_TOKEN })
      .where(eq(googleImportCalendars.userId, OWNER))

    const moved = await updateSeriesOccurrencesFor(OWNER, {
      eventId: first.id,
      startAt: new Date(first.startAt.getTime() + MOVE_MS).toISOString(),
      endAt: new Date(first.endAt.getTime() + MOVE_MS).toISOString(),
    })
    expect(moved).toHaveProperty('data')
    const beforeSync = await pendingOf(id)
    expect(onDayOf(beforeSync, cancelledSlot).map((row) => row.startAt)).toEqual([
      new Date(cancelledSlot.getTime() + MOVE_MS),
    ])

    const overrideStart = new Date(overrideSlot.getTime() + GOOGLE_OVERRIDE_MOVE_MS)
    const original = (slot: Date) => ({ dateTime: slot.toISOString(), timeZone: 'UTC' })
    read.listGoogleEvents.mockResolvedValueOnce({
      kind: 'events',
      events: [
        {
          id: `${master}_${icalUtc(cancelledSlot)}`,
          etag: '"c1"',
          status: 'cancelled',
          recurringEventId: master,
          originalStartTime: original(cancelledSlot),
        },
        {
          id: `${master}_${icalUtc(overrideSlot)}`,
          etag: '"o1"',
          status: 'confirmed',
          summary: `${title} (late)`,
          recurringEventId: master,
          originalStartTime: original(overrideSlot),
          start: { dateTime: overrideStart.toISOString(), timeZone: 'UTC' },
          end: {
            dateTime: new Date(
              overrideStart.getTime() + DURATION_MIN * MS_PER_MINUTE,
            ).toISOString(),
            timeZone: 'UTC',
          },
        },
      ] satisfies GoogleEvent[],
      nextSyncToken: 'token-after-cancel',
    })
    read.listGoogleInstances.mockResolvedValue([])
    expect(await syncGoogleCalendar(OWNER, CAL, new Date())).toMatchObject({ kind: 'synced' })

    // The moved occurrence of the cancelled week is gone; the overridden week
    // holds only Google's override, not the moved occurrence beside it.
    const synced = await pendingOf(id)
    expect(onDayOf(synced, cancelledSlot)).toEqual([])
    expect(onDayOf(synced, overrideSlot).map((row) => row.startAt)).toEqual([overrideStart])
    // The rest stay moved, the series keeps its offset, and the links hold Google's slots.
    expect(onDayOf(synced, upcoming[1]!.startAt).map((row) => row.startAt)).toEqual([
      new Date(upcoming[1]!.startAt.getTime() + MOVE_MS),
    ])
    expect((await seriesRow(id)).importOffsetMin).toBe(MOVE_MIN)
    const links = await db
      .select()
      .from(googleEventLinks)
      .where(and(eq(googleEventLinks.userId, OWNER), eq(googleEventLinks.recurringEventId, master)))
    expect(links.map((l) => [l.kind, l.state, l.originalStartAt]).sort()).toEqual([
      ['cancelled', 'active', cancelledSlot],
      ['override', 'active', overrideSlot],
    ])

    // A rule edit rebuilds the series from the shifted slots: both weeks stay as Google has them.
    await lengthen(id)
    const rebuilt = await pendingOf(id)
    expect(onDayOf(rebuilt, cancelledSlot)).toEqual([])
    expect(onDayOf(rebuilt, overrideSlot).map((row) => row.startAt)).toEqual([overrideStart])
  })
})

// DST nights (#497, #504): a daily New York series moved an hour so that one
// of its occurrences stands in the hour a DST change skips or repeats. A slot
// Google skips must stay skipped wherever the moved rule generates it, and a
// later cancellation must find the row the move's SQL moved.

/** A daily New York series at `startMinutes`, created at `createdAt` (and `Date` left there). */
async function createDaily(title: string, startMinutes: number, createdAt: Date): Promise<string> {
  vi.useFakeTimers({ toFake: ['Date'], now: createdAt })
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes,
    durationMin: DURATION_MIN,
    timeZone: NEW_YORK,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

/** "All in series" on the first upcoming occurrence, `ms` real time later (a plain day). */
async function moveFirst(seriesId: string, ms: number): Promise<void> {
  const [first] = await pendingOf(seriesId)
  const moved = await updateSeriesOccurrencesFor(OWNER, {
    eventId: first!.id,
    startAt: new Date(first!.startAt.getTime() + ms).toISOString(),
    endAt: new Date(first!.endAt.getTime() + ms).toISOString(),
  })
  expect(moved).toHaveProperty('data')
}

/** Every pending start of the series on the UTC day of `slot`, as ISO strings. */
async function startsOnDayOf(seriesId: string, slot: Date): Promise<string[]> {
  return onDayOf(await pendingOf(seriesId), slot).map((row) => row.startAt.toISOString())
}

/** The spring-forward day: a 02:00 or 02:30 rule generates at the gap's end, 03:00 EDT. */
const SPRING_EXDATE = new Date('2027-03-14T07:00:00Z')
/** The fall-back day: a 00:30 EDT rule's slot, moved an hour into the repeated 01:30. */
const FALL_SLOT = new Date('2027-11-07T04:30:00Z')
/** Created so the fall-back day lies past the mark (the EXDATE) or under it (the cancel). */
const FALL_PAST_MARK_CREATED_AT = new Date('2027-09-04T12:00:00Z')
const FALL_UNDER_MARK_CREATED_AT = new Date('2027-10-20T12:00:00Z')
/** Created so the spring-forward day lies under the mark, for the cancel (#559). */
const SPRING_UNDER_MARK_CREATED_AT = new Date('2027-02-20T12:00:00Z')
/** #559's move: 55 minutes earlier, so the 02:00 rule's moved 01:05 is not skipped. */
const SPRING_EARLIER_MS = 55 * MS_PER_MINUTE

describe('an "All in series" move into a DST change keeps what Google holds (#497, #504)', () => {
  it.each([
    ['02:30', 'later', 2 * 60 + 30, MS_PER_HOUR, '2027-03-13T08:30:00Z', '2027-03-15T07:30:00Z'],
    ['02:30', 'earlier', 2 * 60 + 30, -MS_PER_HOUR, '2027-03-13T06:30:00Z', '2027-03-15T05:30:00Z'],
    ['02:00', 'later', 2 * 60, MS_PER_HOUR, '2027-03-13T08:00:00Z', '2027-03-15T07:00:00Z'],
    ['02:00', 'earlier', 2 * 60, -MS_PER_HOUR, '2027-03-13T06:00:00Z', '2027-03-15T05:00:00Z'],
  ] as const)(
    'leaves the spring-forward day empty for a rule at %s moved an hour %s (#497)',
    async (time, _way, startMinutes, ms, dayBefore, dayAfter) => {
      const id = await createDaily(`Run at ${time}, ${ms}`, startMinutes, DST_CREATED_AT)
      expect((await pendingOf(id)).at(-1)!.startAt.getTime()).toBeLessThan(SPRING_EXDATE.getTime())
      await db.insert(googleEventLinks).values({
        userId: OWNER,
        calendarId: CAL,
        etag: '"e1"',
        googleEventId: `${MASTER}spring${startMinutes}${ms}`,
        kind: 'series',
        icalUid: `${MASTER}spring${startMinutes}${ms}@example.test`,
        seriesId: id,
        exdates: [SPRING_EXDATE.toISOString()],
      })

      await moveFirst(id, ms)
      await sweepLater(DST_SWEEP_AFTER_MS)

      expect(await startsOnDayOf(id, SPRING_EXDATE)).toEqual([])
      expect(await startsOnDayOf(id, new Date(dayBefore))).toEqual([
        new Date(dayBefore).toISOString(),
      ])
      expect(await startsOnDayOf(id, new Date(dayAfter))).toEqual([
        new Date(dayAfter).toISOString(),
      ])

      // A rule edit rebuilds the day from the same moved slot.
      await lengthen(id)
      expect(await startsOnDayOf(id, SPRING_EXDATE)).toEqual([])
    },
  )

  it('leaves the fall-back day empty when its EXDATE moves into the repeated hour (#504)', async () => {
    const id = await createDaily('Run at 00:30, EXDATE', 30, FALL_PAST_MARK_CREATED_AT)
    expect((await pendingOf(id)).at(-1)!.startAt.getTime()).toBeLessThan(FALL_SLOT.getTime())
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      etag: '"e1"',
      googleEventId: `${MASTER}fallx`,
      kind: 'series',
      icalUid: `${MASTER}fallx@example.test`,
      seriesId: id,
      exdates: [FALL_SLOT.toISOString()],
    })

    await moveFirst(id, MS_PER_HOUR)
    await sweepLater(DST_SWEEP_AFTER_MS)

    expect(await startsOnDayOf(id, FALL_SLOT)).toEqual([])
    // 01:30 EDT the day before, 01:30 EST the day after: the sweep passed the day.
    expect(await startsOnDayOf(id, new Date('2027-11-06T05:30:00Z'))).toEqual([
      '2027-11-06T05:30:00.000Z',
    ])
    expect(await startsOnDayOf(id, new Date('2027-11-08T06:30:00Z'))).toEqual([
      '2027-11-08T06:30:00.000Z',
    ])
    await lengthen(id)
    expect(await startsOnDayOf(id, FALL_SLOT)).toEqual([])
  })

  it('cancels the spring-forward row of a 02:00 rule moved 55 minutes earlier (#559, #561)', async () => {
    const master = `${MASTER}springc`
    const id = await createDaily('Run at 02:00, cancelled', 2 * 60, SPRING_UNDER_MARK_CREATED_AT)
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      etag: '"e1"',
      googleEventId: master,
      kind: 'series',
      icalUid: `${master}@example.test`,
      seriesId: id,
    })
    await db
      .update(googleImportCalendars)
      .set({ syncToken: SEEDED_SYNC_TOKEN })
      .where(eq(googleImportCalendars.userId, OWNER))
    // The 02:00 rule's spring-forward row stands at the gap's end, 03:00 EDT.
    expect(await startsOnDayOf(id, SPRING_EXDATE)).toEqual([SPRING_EXDATE.toISOString()])

    await moveFirst(id, -SPRING_EARLIER_MS)
    // The move puts it where the moved rule generates 01:05: 01:05 EST (#561).
    expect(await startsOnDayOf(id, SPRING_EXDATE)).toEqual(['2027-03-14T06:05:00.000Z'])

    read.listGoogleEvents.mockResolvedValueOnce({
      kind: 'events',
      events: [
        {
          id: `${master}_${icalUtc(SPRING_EXDATE)}`,
          etag: '"c1"',
          status: 'cancelled',
          recurringEventId: master,
          originalStartTime: { dateTime: '2027-03-14T03:00:00-04:00', timeZone: NEW_YORK },
        },
      ] satisfies GoogleEvent[],
      nextSyncToken: 'token-after-spring-cancel',
    })
    read.listGoogleInstances.mockResolvedValue([])
    expect(await syncGoogleCalendar(OWNER, CAL, new Date())).toMatchObject({ kind: 'synced' })

    expect(await startsOnDayOf(id, SPRING_EXDATE)).toEqual([])
    // The days either side keep the moved rule's 01:05 (EST, then EDT).
    expect(await startsOnDayOf(id, new Date('2027-03-13T06:05:00Z'))).toEqual([
      '2027-03-13T06:05:00.000Z',
    ])
    expect(await startsOnDayOf(id, new Date('2027-03-15T05:05:00Z'))).toEqual([
      '2027-03-15T05:05:00.000Z',
    ])
    // A rule edit rebuilds the day at the moved rule's 01:05 EST: Google's slot skips it.
    await lengthen(id)
    expect(await startsOnDayOf(id, SPRING_EXDATE)).toEqual([])
  })

  it('cancels a row a pre-#555 move left in the repeated hour, and the day stays empty (#504)', async () => {
    const master = `${MASTER}fallc`
    const id = await createDaily('Run at 00:30, cancelled', 30, FALL_UNDER_MARK_CREATED_AT)
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      etag: '"e1"',
      googleEventId: master,
      kind: 'series',
      icalUid: `${master}@example.test`,
      seriesId: id,
    })
    await db
      .update(googleImportCalendars)
      .set({ syncToken: SEEDED_SYNC_TOKEN })
      .where(eq(googleImportCalendars.userId, OWNER))

    await moveFirst(id, MS_PER_HOUR)
    // The move reads the moved 01:30 as generation does, the first: 01:30 EDT (#555).
    expect(await startsOnDayOf(id, FALL_SLOT)).toEqual(['2027-11-07T05:30:00.000Z'])
    // A move before #555 took Postgres's reading, standard time: 01:30 EST. The
    // row stands there, as such a move left it.
    const legacy = new Date('2027-11-07T06:30:00Z')
    const planted = await db
      .update(events)
      .set({ startAt: legacy, endAt: new Date(legacy.getTime() + DURATION_MIN * MS_PER_MINUTE) })
      .where(and(eq(events.seriesId, id), eq(events.startAt, new Date('2027-11-07T05:30:00Z'))))
      .returning({ id: events.id })
    expect(planted).toHaveLength(1)

    read.listGoogleEvents.mockResolvedValueOnce({
      kind: 'events',
      events: [
        {
          id: `${master}_${icalUtc(FALL_SLOT)}`,
          etag: '"c1"',
          status: 'cancelled',
          recurringEventId: master,
          originalStartTime: { dateTime: '2027-11-07T00:30:00-04:00', timeZone: NEW_YORK },
        },
      ] satisfies GoogleEvent[],
      nextSyncToken: 'token-after-fall-cancel',
    })
    read.listGoogleInstances.mockResolvedValue([])
    expect(await syncGoogleCalendar(OWNER, CAL, new Date())).toMatchObject({ kind: 'synced' })

    expect(await startsOnDayOf(id, FALL_SLOT)).toEqual([])
    // A rule edit rebuilds the day at the moved rule's 01:30 EDT: Google's slot skips it.
    await lengthen(id)
    expect(await startsOnDayOf(id, FALL_SLOT)).toEqual([])
  })
})
