import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A series that no longer follows Google (#482, owner ruling A,
// docs/agents/google-import.md): when its master link is detached (a deselect
// or disconnect that keeps the rows, or a fixed series Google changed), the
// skip-slot sweep and a rule edit no longer keep Google's skipped days (its
// EXDATEs, cancelled instances and overrides whose row is gone): they fill
// again. The person's own overrides stay: a row an override link still names
// is kept by the edit, counted as kept in its dialog, and holds its original
// slot so neither the sweep nor the edit puts a twin there. The sweep and the
// edit reach one end state. A series whose master is still active behaves
// exactly as before. Only `next/cache`, `server-only` and the Google read
// client are mocked; the series, the calendars and the links are seeded as
// the sync and a deselect store them.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))
vi.mock('@/server/services/impl/google-calendar-read', () => read)

import { and, asc, eq, gt, gte, lt } from 'drizzle-orm'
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
  updateSeriesFor,
} from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { setImportCalendarSelected } from '@/server/google-import/manage'
import { importedFixedRows, importedSkipSlots } from '@/server/google-import/skip-slots'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import page1 from '../fixtures/google/events.first-sync.page-1.json'
import page2 from '../fixtures/google/events.first-sync.page-2.json'
import incremental from '../fixtures/google/events.incremental.json'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '48200000-0000-4000-8000-000000000482'
/** The sync's own person: the fixture calendar's rows stay apart from the edits'. */
const SYNCER = '48200000-0000-4000-8000-000000000483'
/** The sweep's and the rule edit's people: each sweep reads only its own series. */
const SWEEPER = '48200000-0000-4000-8000-000000000484'
const EDITOR = '48200000-0000-4000-8000-000000000485'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
const START_MINUTES = 6 * 60
const OLD_DURATION_MIN = 30
/** The edit: a longer session at the same time, so every slot keeps its instant. */
const NEW_DURATION_MIN = 45
/** Upcoming occurrences, counted from the first: days ahead, clear of today. */
const EXDATE_INDEX = 3
const CANCELLED_INDEX = 5
const OVERRIDE_INDEX = 7
/** The person fixed this occurrence on its own. */
const FIXED_INDEX = 9
/** The person checked in on this occurrence. */
const CHECKED_IN_INDEX = 11
/** Google overrode this instance; the person then deleted its row in Cybond. */
const GONE_OVERRIDE_INDEX = 13
/** Google moved the overridden instance two hours later. */
const OVERRIDE_MOVE_MS = 2 * MS_PER_HOUR
/** The sweep cases: created here, so the first window ends before the skipped slots. */
const SWEEP_CREATED_AT = new Date('2026-12-10T12:00:00Z')
const SWEEP_START_MINUTES = 9 * 60
/** Two weeks after the create: an 8-week window then reaches every slot below. */
const SWEEP_LATER_DAYS = 14
/** Google's EXDATE, cancelled instance, override (moved to 11:00) and gone override. */
const SWEEP_EXDATE = new Date('2027-02-08T09:00:00Z')
const SWEEP_CANCELLED = new Date('2027-02-09T09:00:00Z')
const SWEEP_OVERRIDE_SLOT = new Date('2027-02-10T09:00:00Z')
const SWEEP_OVERRIDE_AT = new Date('2027-02-10T11:00:00Z')
const SWEEP_GONE_SLOT = new Date('2027-02-11T09:00:00Z')
/** The days the sweep cases compare: 7 to 12 February. */
const SWEEP_FROM = new Date('2027-02-07T00:00:00Z')
const SWEEP_TO = new Date('2027-02-13T00:00:00Z')
/** The sync case: the fixture calendar's first run, then its incremental one. */
const SYNC_CAL = 'person@example.com'
const SYNC_NOW = new Date('2027-01-05T12:00:00Z')
const SYNC_LATER = new Date('2027-01-05T13:00:00Z')
const FIRST = [...page1.items, ...page2.items] as GoogleEvent[]
const INCREMENTAL = incremental.items as GoogleEvent[]
/** gym0001's override on 2027-01-13, which the incremental run never lists. */
const OVERRIDE_ID = 'gym0001_20270113T120000Z'

type LinkState = 'active' | 'detached'

interface Seeded {
  readonly id: string
  readonly calendarId: string
  readonly exdate: Date
  readonly cancelled: Date
  readonly overrideSlot: Date
  readonly overrideId: string
  readonly goneSlot: Date
  readonly fixedId: string
  readonly checkedInId: string
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-detached@example.test', name: 'Owner', username: 'pg_detached' },
    { id: SYNCER, email: 'pg-detached-sync@example.test', name: 'Syncer', username: 'pg_dsync' },
    { id: SWEEPER, email: 'pg-detached-sweep@example.test', name: 'Sweep', username: 'pg_dsweep' },
    { id: EDITOR, email: 'pg-detached-edit@example.test', name: 'Edit', username: 'pg_dedit' },
  ])
})

beforeEach(() => {
  vi.clearAllMocks()
  read.listGoogleCalendars.mockResolvedValue([])
  read.listGoogleEventsByUid.mockResolvedValue([])
  read.listGoogleInstances.mockResolvedValue([])
})

afterEach(() => {
  vi.useRealTimers()
})

async function addCalendar(userId: string, calendarId: string, timeZone = 'UTC'): Promise<void> {
  await db.insert(googleImportCalendars).values({
    userId,
    calendarId,
    summary: 'Person',
    timeZone,
    accessRole: 'owner',
    selected: true,
  })
}

async function upcomingOf(seriesId: string) {
  return db
    .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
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

async function eventById(id: string) {
  const [row] = await db.select().from(events).where(eq(events.id, id))
  return row
}

function lengthMinutes(row: { startAt: Date | null; endAt: Date | null }): number {
  return (row.endAt!.getTime() - row.startAt!.getTime()) / MS_PER_MINUTE
}

/**
 * A daily 06:00 UTC series as a sync leaves an imported one, in its own
 * calendar: its master link holds one EXDATE, one instance is cancelled, one
 * is an override whose event Google moved, and one is an override whose row
 * the person deleted (its link suppressed, naming nothing). No occurrence sits
 * on any of those original slots. The person fixed one occurrence on its own
 * and checked in on another. `name` keeps each series' calendar and Google ids apart.
 */
async function seedImported(name: string, fixed = false): Promise<Seeded> {
  const calendarId = `${name}@example.com`
  await addCalendar(OWNER, calendarId)
  const created = await createSeriesFor(OWNER, {
    title: name,
    freq: 'daily',
    startMinutes: START_MINUTES,
    durationMin: OLD_DURATION_MIN,
    timeZone: 'UTC',
    fixed,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const upcoming = await upcomingOf(id)
  const exdate = upcoming[EXDATE_INDEX]!
  const cancelled = upcoming[CANCELLED_INDEX]!
  const override = upcoming[OVERRIDE_INDEX]!
  const overrideSlot = override.startAt!
  const fixedRow = upcoming[FIXED_INDEX]!
  const checkedIn = upcoming[CHECKED_IN_INDEX]!
  const gone = upcoming[GONE_OVERRIDE_INDEX]!

  for (const row of [exdate, cancelled, gone]) {
    await db.delete(events).where(eq(events.id, row.id))
  }
  await db
    .update(events)
    .set({
      title: `${name} (moved)`,
      startAt: new Date(overrideSlot.getTime() + OVERRIDE_MOVE_MS),
      endAt: new Date(override.endAt!.getTime() + OVERRIDE_MOVE_MS),
    })
    .where(eq(events.id, override.id))
  if (!fixed) await db.update(events).set({ fixed: true }).where(eq(events.id, fixedRow.id))
  await db
    .insert(checkIns)
    .values({ userId: OWNER, eventId: checkedIn.id, occurredAt: checkedIn.startAt!, results: [] })
  const link = { userId: OWNER, calendarId, etag: '"e1"', icalUid: `${name}@google.com` }
  await db.insert(googleEventLinks).values([
    {
      ...link,
      googleEventId: name,
      kind: 'series',
      seriesId: id,
      exdates: [exdate.startAt!.toISOString()],
    },
    {
      ...link,
      googleEventId: `${name}_cancelled`,
      kind: 'cancelled',
      seriesId: id,
      recurringEventId: name,
      originalStartAt: cancelled.startAt!,
    },
    {
      ...link,
      googleEventId: `${name}_override`,
      kind: 'override',
      eventId: override.id,
      recurringEventId: name,
      originalStartAt: overrideSlot,
    },
    {
      ...link,
      googleEventId: `${name}_gone`,
      kind: 'override',
      state: 'suppressed',
      recurringEventId: name,
      originalStartAt: gone.startAt!,
    },
  ])
  return {
    id,
    calendarId,
    exdate: exdate.startAt!,
    cancelled: cancelled.startAt!,
    overrideSlot,
    overrideId: override.id,
    goneSlot: gone.startAt!,
    fixedId: fixedRow.id,
    checkedInId: checkedIn.id,
  }
}

/** Sets one link's state, as the sync's own detach leaves it (no sentinel etag). */
async function setLinkState(calendarId: string, googleEventId: string, state: LinkState) {
  await db
    .update(googleEventLinks)
    .set({ state })
    .where(
      and(
        eq(googleEventLinks.calendarId, calendarId),
        eq(googleEventLinks.googleEventId, googleEventId),
      ),
    )
}

async function linkOf(userId: string, calendarId: string, googleEventId: string) {
  const [row] = await db
    .select()
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, userId),
        eq(googleEventLinks.calendarId, calendarId),
        eq(googleEventLinks.googleEventId, googleEventId),
      ),
    )
  return row
}

describe('a rule edit on a series whose master is detached (#482)', () => {
  it('fills the days Google skipped and keeps the override on its own day', async () => {
    const seeded = await seedImported('gym-deselected')
    // A deselect that keeps the rows: the calendar's links that hold a row, detached.
    await setImportCalendarSelected(OWNER, seeded.calendarId, false, new Date())
    expect(await linkOf(OWNER, seeded.calendarId, 'gym-deselected')).toMatchObject({
      state: 'detached',
    })

    // The edit dialog's count: the fixed, the checked-in and the override rows.
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 3 },
    })
    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    const after = await upcomingOf(seeded.id)
    const starts = after.map((row) => row.startAt!.getTime())
    expect(starts).toContain(seeded.exdate.getTime())
    expect(starts).toContain(seeded.cancelled.getTime())
    expect(starts).toContain(seeded.goneSlot.getTime())
    // The override stands in for its slot: no twin at the rule's time that day.
    expect(starts).not.toContain(seeded.overrideSlot.getTime())
    expect(await eventById(seeded.overrideId)).toMatchObject({
      seriesId: seeded.id,
      startAt: new Date(seeded.overrideSlot.getTime() + OVERRIDE_MOVE_MS),
    })
    expect(await linkOf(OWNER, seeded.calendarId, 'gym-deselected_override')).toMatchObject({
      state: 'detached',
      eventId: seeded.overrideId,
    })
    // The person's own rows stay, with their ids.
    expect(await eventById(seeded.fixedId)).toMatchObject({ seriesId: seeded.id, fixed: true })
    expect(await eventById(seeded.checkedInId)).toMatchObject({ seriesId: seeded.id })
    const kept = new Set([seeded.fixedId, seeded.checkedInId, seeded.overrideId])
    for (const row of after.filter((r) => !kept.has(r.id))) {
      expect(lengthMinutes(row)).toBe(NEW_DURATION_MIN)
    }
  })

  it('reads a series whose master alone is detached (a fixed one Google changed) the same way', async () => {
    const seeded = await seedImported('gym-fixed-master', true)
    await setLinkState(seeded.calendarId, 'gym-fixed-master', 'detached')

    // A fixed series has no row fixed on its own: the override and the checked-in row.
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 2 },
    })
    // A fixed series takes a rule edit only with the call un-fixing it.
    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      durationMin: NEW_DURATION_MIN,
      fixed: false,
    })

    expect(result).toHaveProperty('data')
    const starts = (await upcomingOf(seeded.id)).map((row) => row.startAt!.getTime())
    expect(starts).toContain(seeded.exdate.getTime())
    expect(starts).toContain(seeded.cancelled.getTime())
    expect(starts).toContain(seeded.goneSlot.getTime())
    expect(starts).not.toContain(seeded.overrideSlot.getTime())
    expect(await eventById(seeded.overrideId)).toMatchObject({ seriesId: seeded.id })
    expect(await eventById(seeded.checkedInId)).toMatchObject({ seriesId: seeded.id })
  })
})

describe('a rule edit on a series Google still holds behaves as before (#416)', () => {
  it('leaves every skipped slot empty and keeps the override', async () => {
    const seeded = await seedImported('gym-active')

    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 3 },
    })
    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    const starts = (await upcomingOf(seeded.id)).map((row) => row.startAt!.getTime())
    expect(starts).not.toContain(seeded.exdate.getTime())
    expect(starts).not.toContain(seeded.cancelled.getTime())
    expect(starts).not.toContain(seeded.overrideSlot.getTime())
    expect(starts).not.toContain(seeded.goneSlot.getTime())
    expect(await eventById(seeded.overrideId)).toMatchObject({ seriesId: seeded.id })
    expect(await eventById(seeded.fixedId)).toMatchObject({ seriesId: seeded.id, fixed: true })
    expect(await eventById(seeded.checkedInId)).toMatchObject({ seriesId: seeded.id })
  })

  it('keeps a row whose own link the sync detached, under a master still active', async () => {
    const seeded = await seedImported('gym-held-child')
    // A row the sync once held (fixed, then freed by the person): only its link is detached.
    await setLinkState(seeded.calendarId, 'gym-held-child_override', 'detached')

    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 3 },
    })
    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    expect(await eventById(seeded.overrideId)).toMatchObject({ seriesId: seeded.id })
    const starts = (await upcomingOf(seeded.id)).map((row) => row.startAt!.getTime())
    expect(starts).not.toContain(seeded.overrideSlot.getTime())
    expect(starts).not.toContain(seeded.exdate.getTime())
    expect(starts).not.toContain(seeded.goneSlot.getTime())
  })
})

describe('the sweep and a rule edit agree on a detached master’s series (#482)', () => {
  /**
   * A daily 09:00 UTC series of `userId`, created at SWEEP_CREATED_AT so its
   * rows stop before February, whose master skips SWEEP_EXDATE, a cancelled
   * SWEEP_CANCELLED, an override of SWEEP_OVERRIDE_SLOT whose row stands at
   * SWEEP_OVERRIDE_AT, and an override of SWEEP_GONE_SLOT whose row the person
   * deleted. The clock is left two weeks later.
   */
  async function seedSweep(userId: string, name: string, state: LinkState) {
    vi.useFakeTimers({ toFake: ['Date'], now: SWEEP_CREATED_AT })
    const calendarId = `${name}@example.com`
    await addCalendar(userId, calendarId)
    const created = await createSeriesFor(userId, {
      title: name,
      freq: 'daily',
      startMinutes: SWEEP_START_MINUTES,
      durationMin: OLD_DURATION_MIN,
      timeZone: 'UTC',
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const id = created.data.id
    const [override] = await db
      .insert(events)
      .values({
        userId,
        seriesId: id,
        title: `${name} (moved)`,
        startAt: SWEEP_OVERRIDE_AT,
        endAt: new Date(SWEEP_OVERRIDE_AT.getTime() + OLD_DURATION_MIN * MS_PER_MINUTE),
      })
      .returning({ id: events.id })
    const link = { userId, calendarId, etag: '"e1"', state }
    await db.insert(googleEventLinks).values([
      {
        ...link,
        googleEventId: name,
        kind: 'series',
        seriesId: id,
        exdates: [SWEEP_EXDATE.toISOString()],
      },
      {
        ...link,
        googleEventId: `${name}_cancelled`,
        kind: 'cancelled',
        seriesId: id,
        recurringEventId: name,
        originalStartAt: SWEEP_CANCELLED,
      },
      {
        ...link,
        googleEventId: `${name}_override`,
        kind: 'override',
        eventId: override!.id,
        recurringEventId: name,
        originalStartAt: SWEEP_OVERRIDE_SLOT,
      },
      {
        ...link,
        googleEventId: `${name}_gone`,
        kind: 'override',
        state: 'suppressed',
        recurringEventId: name,
        originalStartAt: SWEEP_GONE_SLOT,
      },
    ])
    vi.setSystemTime(new Date(SWEEP_CREATED_AT.getTime() + SWEEP_LATER_DAYS * MS_PER_DAY))
    return { id, overrideId: override!.id }
  }

  /** The series' starts from 7 to 12 February, as ISO strings, in order. */
  async function febStarts(seriesId: string): Promise<string[]> {
    const rows = await db
      .select({ startAt: events.startAt })
      .from(events)
      .where(
        and(
          eq(events.seriesId, seriesId),
          gte(events.startAt, SWEEP_FROM),
          lt(events.startAt, SWEEP_TO),
        ),
      )
      .orderBy(asc(events.startAt))
    return rows.map((row) => row.startAt!.toISOString())
  }

  it('puts no twin on the slot of an override still standing (the review’s probe)', async () => {
    const { id } = await seedSweep(SWEEPER, 'probe-detached', 'detached')

    await generateEvents(SWEEPER)

    const day = new Date(SWEEP_OVERRIDE_SLOT.getTime() - 9 * MS_PER_HOUR)
    const rows = await db
      .select({ startAt: events.startAt })
      .from(events)
      .where(
        and(
          eq(events.seriesId, id),
          gte(events.startAt, day),
          lt(events.startAt, new Date(day.getTime() + MS_PER_DAY)),
        ),
      )
    expect(rows.map((row) => row.startAt!.getTime())).toEqual([SWEEP_OVERRIDE_AT.getTime()])
  })

  it('skips only a standing override’s slot for a detached master', async () => {
    const { id } = await seedSweep(SWEEPER, 'skip-detached', 'detached')
    expect((await importedSkipSlots(SWEEPER, importedFixedRows(SWEEPER))).get(id)).toEqual(
      new Set([SWEEP_OVERRIDE_SLOT.getTime()]),
    )
  })

  it('skips every slot Google does not hold for an active master, as before', async () => {
    const { id } = await seedSweep(SWEEPER, 'skip-active', 'active')
    expect((await importedSkipSlots(SWEEPER, importedFixedRows(SWEEPER))).get(id)).toEqual(
      new Set([
        SWEEP_EXDATE.getTime(),
        SWEEP_CANCELLED.getTime(),
        SWEEP_OVERRIDE_SLOT.getTime(),
        SWEEP_GONE_SLOT.getTime(),
      ]),
    )
  })

  const ends: Record<LinkState, string[]> = {
    // Google's skipped days fill again; the override holds its day alone.
    detached: [
      '2027-02-07T09:00:00.000Z',
      '2027-02-08T09:00:00.000Z',
      '2027-02-09T09:00:00.000Z',
      '2027-02-10T11:00:00.000Z',
      '2027-02-11T09:00:00.000Z',
      '2027-02-12T09:00:00.000Z',
    ],
    active: ['2027-02-07T09:00:00.000Z', '2027-02-10T11:00:00.000Z', '2027-02-12T09:00:00.000Z'],
  }

  it.each(['detached', 'active'] as const)(
    'a %s master: the sweep and a rule edit leave the same days',
    async (state) => {
      const swept = await seedSweep(SWEEPER, `same-sweep-${state}`, state)
      await generateEvents(SWEEPER)
      const edited = await seedSweep(EDITOR, `same-edit-${state}`, state)
      const result = await updateSeriesFor(EDITOR, {
        id: edited.id,
        durationMin: NEW_DURATION_MIN,
      })
      expect(result).toHaveProperty('data')

      const sweptStarts = await febStarts(swept.id)
      expect(sweptStarts).toEqual(ends[state])
      expect(await febStarts(edited.id)).toEqual(sweptStarts)
      expect(await eventById(edited.overrideId)).toMatchObject({ seriesId: edited.id })
    },
  )
})

describe('the sync’s series clear keeps every row a link names (#482)', () => {
  // A clear runs only for a series whose master the run rewrites, which is an
  // active master by then (a donor's is moved first, #377). Its DELETE spares
  // a row any link names, whatever that link's state (`notLinked()`).
  it('keeps a row whose own link is detached when Google changes its live master', async () => {
    await addCalendar(SYNCER, SYNC_CAL, 'America/New_York')
    read.listGoogleEvents.mockResolvedValueOnce({
      kind: 'events',
      events: FIRST,
      nextSyncToken: 'token-1',
    })
    await syncGoogleCalendar(SYNCER, SYNC_CAL, SYNC_NOW)
    const override = await linkOf(SYNCER, SYNC_CAL, OVERRIDE_ID)
    const overrideId = override!.eventId!
    await db
      .update(googleEventLinks)
      .set({ state: 'detached' })
      .where(eq(googleEventLinks.id, override!.id))

    read.listGoogleEvents.mockResolvedValueOnce({
      kind: 'events',
      events: INCREMENTAL,
      nextSyncToken: 'token-2',
    })
    await syncGoogleCalendar(SYNCER, SYNC_CAL, SYNC_LATER)

    const master = await linkOf(SYNCER, SYNC_CAL, 'gym0001')
    expect(master).toMatchObject({ state: 'active' })
    const [series] = await db
      .select()
      .from(eventSeries)
      .where(eq(eventSeries.id, master!.seriesId!))
    // The incremental run did rewrite the series (its new end), so its clear ran.
    expect(series!.until).toEqual(new Date('2027-03-31T03:59:59Z'))
    expect(await eventById(overrideId)).toMatchObject({ seriesId: series!.id })
  })
})
