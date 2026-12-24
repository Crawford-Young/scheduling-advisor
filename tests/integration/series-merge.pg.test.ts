import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

// Merging series against a real Postgres (cybond-specs#57, slice 2,
// docs/agents/series-and-habits.md): the preview, the merge's one batch and
// its Undo, read back from the tables after every call, then the reads that
// roll a merged series' events up. Only `next/cache`, `server-only`, the
// limiter and the session (auth(), for the page reads and the unlink action)
// are mocked. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import {
  calendarPrefs,
  checkIns,
  events,
  eventSeries,
  goals,
  friendships,
  goalSeriesLinks,
  googleEventLinks,
  googleImportCalendars,
  measures,
  seriesMergeEvents,
  seriesMerges,
  users,
} from '@/db/schema'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { SERIES_MERGED } from '@/lib/refusals'
import { VISIBILITY_STRICTNESS } from '@/lib/series-merge'
import { deleteExpiredEvents } from '@/server/actions/event-ttl'
import { unlinkSeries } from '@/server/actions/goal-links'
import { listSeriesFor } from '@/server/core/reads'
import { createSeriesFor, deleteSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  mergeSeriesFor,
  previewSeriesMergeFor,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { DEFAULT_EVENTS_VIEW, SERIES_EVENTS_FIRST } from '@/lib/events-view'
import { generateEvents } from '@/server/generation'
import { getEventTable } from '@/server/queries/event-table'
import { getProfileWeekEvents } from '@/server/queries/profile'
import { getSeriesEvents } from '@/server/queries/series-events'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '57000000-0000-4000-8000-000000000057'
const STRANGER = '57000000-0000-4000-8000-000000000058'
const FRIEND = '57000000-0000-4000-8000-000000000059'
const CAL = 'person@example.com'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const FRIDAY = 5
const MINUTES_PER_HOUR = 60
const START_HOUR = 9
const LATER_HOUR = 18
const DURATION_MIN = 30
const LONGER_MIN = 45
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 24 * MINUTES_PER_HOUR * MS_PER_MINUTE
const DAYS_PER_WEEK = 7
const WEEKS_GENERATED_BEHIND = 3

interface SeedOptions {
  readonly weekdays: number[]
  readonly hour?: number
  readonly durationMin?: number
  readonly userId?: string
  readonly fixed?: boolean
  readonly tracked?: boolean
  readonly sharing?: SeedSharing
  readonly place?: string
  readonly color?: string
  readonly remindMinutesBefore?: number
  /** When the series starts, if not now. */
  readonly anchorStartAt?: Date
}

interface SeedSharing {
  readonly visibility: 'public' | 'friends' | 'busy' | 'private'
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-57@example.test', name: 'Owner', username: 'pg_57' },
    { id: STRANGER, email: 'pg-58@example.test', name: 'Stranger', username: 'pg_58' },
    { id: FRIEND, email: 'pg-59@example.test', name: 'Friend', username: 'pg_59' },
  ])
  await db
    .insert(friendships)
    .values({ requesterId: OWNER, addresseeId: FRIEND, status: 'accepted' })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
})

beforeEach(async () => {
  for (const userId of [OWNER, STRANGER]) {
    await db.delete(googleEventLinks).where(eq(googleEventLinks.userId, userId))
    await db.delete(checkIns).where(eq(checkIns.userId, userId))
    await db.delete(goals).where(eq(goals.userId, userId))
    await db.delete(measures).where(eq(measures.userId, userId))
    await db.delete(seriesMerges).where(eq(seriesMerges.userId, userId))
    await db.delete(events).where(eq(events.userId, userId))
    await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, userId))
    await db.delete(eventSeries).where(eq(eventSeries.userId, userId))
  }
})

/** A weekly Berlin series through the app's own create. */
async function seedSeries(title: string, options: SeedOptions): Promise<string> {
  const created = await createSeriesFor(options.userId ?? OWNER, {
    title,
    freq: 'weekly',
    weekdays: options.weekdays,
    startMinutes: (options.hour ?? START_HOUR) * MINUTES_PER_HOUR,
    durationMin: options.durationMin ?? DURATION_MIN,
    timeZone: ZONE,
    fixed: options.fixed ?? false,
    ...(options.tracked !== undefined && { tracked: options.tracked }),
    ...(options.sharing && {
      ...options.sharing,
      location: 'North hall',
      description: 'Bring a towel',
    }),
    ...(options.place !== undefined && { location: options.place }),
    ...(options.color !== undefined && { color: options.color }),
    ...(options.remindMinutesBefore !== undefined && {
      remindMinutesBefore: options.remindMinutesBefore,
    }),
    ...(options.anchorStartAt && { anchorStartAt: options.anchorStartAt }),
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

interface EventRow {
  readonly id: string
  readonly seriesId: string | null
  readonly title: string
  readonly startAt: Date | null
  readonly status: string
}

async function eventsOf(seriesId: string): Promise<EventRow[]> {
  return db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      title: events.title,
      startAt: events.startAt,
      status: events.status,
    })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    .orderBy(asc(events.startAt)) as Promise<EventRow[]>
}

async function seriesRow(id: string): Promise<typeof eventSeries.$inferSelect | undefined> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row
}

/** A past pending row of the series, as one the person never marked. */
async function seedPast(seriesId: string, title: string): Promise<string> {
  const startAt = new Date(Date.now() - 2 * DAYS_PER_WEEK * MS_PER_DAY)
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      seriesId,
      title,
      startAt,
      endAt: new Date(startAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
      status: 'pending',
    })
    .returning({ id: events.id })
  return row!.id
}

async function merged(
  seriesIds: string[],
  title = 'Gym',
): Promise<{ id: string; mergeId: string }> {
  const result = await mergeSeriesFor(OWNER, { seriesIds, title })
  if (!('data' in result)) throw new Error(`the merge was refused: ${JSON.stringify(result)}`)
  return { id: result.data.seriesId, mergeId: result.data.mergeId }
}

describe('previewSeriesMergeFor on Postgres (cybond-specs#57)', () => {
  it('names the merge, lays out its week and counts what moves', async () => {
    const push = await seedSeries('Gym - push', { weekdays: [MONDAY, WEDNESDAY], fixed: true })
    const pull = await seedSeries('Gym - pull', { weekdays: [TUESDAY], hour: LATER_HOUR })
    const pushRows = await eventsOf(push)
    const pullRows = await eventsOf(pull)

    const result = await previewSeriesMergeFor(OWNER, { seriesIds: [pull, push] })

    expect(result).toEqual({
      data: {
        name: 'Gym',
        days: [
          {
            weekday: MONDAY,
            sourceId: push,
            sourceTitle: 'Gym - push',
            title: 'Gym - push',
            startMinutes: START_HOUR * MINUTES_PER_HOUR,
            durationMin: DURATION_MIN,
          },
          {
            weekday: TUESDAY,
            sourceId: pull,
            sourceTitle: 'Gym - pull',
            title: 'Gym - pull',
            startMinutes: LATER_HOUR * MINUTES_PER_HOUR,
            durationMin: DURATION_MIN,
          },
          {
            weekday: WEDNESDAY,
            sourceId: push,
            sourceTitle: 'Gym - push',
            title: 'Gym - push',
            startMinutes: START_HOUR * MINUTES_PER_HOUR,
            durationMin: DURATION_MIN,
          },
        ],
        moving: pushRows.length + pullRows.length,
        fixedMoving: pushRows.length,
        refusals: [],
        replaced: { base: '“Gym - push”', places: [], reminders: [] },
        keptMeasures: [],
        sharing: {
          visibility: 'private',
          locationVisible: false,
          descriptionVisible: false,
          mixed: false,
        },
      },
    })
  })

  it('refuses a series that has not started yet', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const later = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY], anchorStartAt: later })

    const preview = await previewSeriesMergeFor(OWNER, { seriesIds: [push, pull] })
    const merge = await mergeSeriesFor(OWNER, { seriesIds: [push, pull], title: 'Gym' })

    const refusal = '“Pull” hasn’t started yet. Merge it once it starts.'
    expect(preview).toMatchObject({ data: { refusals: [refusal] } })
    expect(merge).toEqual({ error: refusal })
    expect((await seriesRow(pull))!.mergedIntoId).toBeNull()
  })

  it('says why two series on one weekday, or one from Google Calendar, cannot merge', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [MONDAY, FRIDAY] })
    const [linkedRow] = await eventsOf(pull)
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      googleEventId: 'merge57a',
      kind: 'event',
      eventId: linkedRow!.id,
      etag: '"e1"',
    })

    const preview = await previewSeriesMergeFor(OWNER, { seriesIds: [push, pull] })
    const merge = await mergeSeriesFor(OWNER, { seriesIds: [push, pull], title: 'Gym' })

    expect(preview).toMatchObject({
      data: {
        refusals: ['“Pull” comes from Google Calendar.', '“Push” and “Pull” both fall on Monday.'],
      },
    })
    expect(merge).toEqual({
      error: '“Pull” comes from Google Calendar. “Push” and “Pull” both fall on Monday.',
    })
    expect((await seriesRow(push))!.mergedIntoId).toBeNull()
  })

  it("answers Not found for another person's series", async () => {
    const mine = await seedSeries('Push', { weekdays: [MONDAY] })
    const theirs = await seedSeries('Pull', { weekdays: [TUESDAY], userId: STRANGER })

    expect(await previewSeriesMergeFor(OWNER, { seriesIds: [mine, theirs] })).toEqual({
      error: 'Not found',
    })
    expect(await mergeSeriesFor(OWNER, { seriesIds: [mine, theirs], title: 'Gym' })).toEqual({
      error: 'Not found',
    })
    expect((await seriesRow(theirs))!.mergedIntoId).toBeNull()
  })
})

describe('mergeSeriesFor on Postgres (cybond-specs#57)', () => {
  it('writes the merged series, ends the sources and moves their untouched upcoming events', async () => {
    const push = await seedSeries('Gym - push', { weekdays: [MONDAY, WEDNESDAY] })
    const pull = await seedSeries('Gym - pull', {
      weekdays: [TUESDAY],
      hour: LATER_HOUR,
      durationMin: LONGER_MIN,
    })
    const [completed, checkedIn, ...upcomingPush] = await eventsOf(push)
    const past = await seedPast(push, 'Gym - push')
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, completed!.id))
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checkedIn!.id,
      seriesId: push,
      occurredAt: checkedIn!.startAt!,
      results: [],
    })
    const upcomingPull = await eventsOf(pull)
    const [goal] = await db
      .insert(goals)
      .values({ userId: OWNER, title: 'Strength', kind: 'ongoing', startedOn: '2026-01-01' })
      .returning({ id: goals.id })
    await db.insert(goalSeriesLinks).values({ goalId: goal!.id, userId: OWNER, seriesId: pull })
    const before = Date.now()

    const { id, mergeId } = await merged([push, pull])

    const target = await seriesRow(id)
    expect(target).toMatchObject({
      userId: OWNER,
      title: 'Gym',
      freq: 'weekly',
      weekdays: [MONDAY, TUESDAY, WEDNESDAY],
      startMinutes: START_HOUR * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      timeZone: ZONE,
      mergedIntoId: null,
      dayVariants: [
        { weekday: MONDAY, title: 'Gym - push' },
        {
          weekday: TUESDAY,
          title: 'Gym - pull',
          startMinutes: LATER_HOUR * MINUTES_PER_HOUR,
          durationMin: LONGER_MIN,
        },
        { weekday: WEDNESDAY, title: 'Gym - push' },
      ],
    })
    for (const source of [push, pull]) {
      const row = await seriesRow(source)
      expect(row!.mergedIntoId).toBe(id)
      expect(row!.until!.getTime()).toBeGreaterThanOrEqual(before - 1)
      expect(row!.until!.getTime()).toBeLessThanOrEqual(Date.now())
    }
    const moved = [...upcomingPush, ...upcomingPull].map((row) => row.id).sort()
    expect((await eventsOf(id)).map((row) => row.id).sort()).toEqual(moved)
    expect((await eventsOf(push)).map((row) => row.id).sort()).toEqual(
      [past, completed!.id, checkedIn!.id].sort(),
    )
    const records = await db
      .select({ eventId: seriesMergeEvents.eventId, kind: seriesMergeEvents.kind })
      .from(seriesMergeEvents)
      .where(eq(seriesMergeEvents.mergeId, mergeId))
    expect(records.map((record) => record.eventId).sort()).toEqual(moved)
    expect(records.every((record) => record.kind === 'reparented')).toBe(true)
    const links = await db
      .select({ seriesId: goalSeriesLinks.seriesId })
      .from(goalSeriesLinks)
      .where(eq(goalSeriesLinks.goalId, goal!.id))
    expect(links.map((link) => link.seriesId).sort()).toEqual([pull, id].sort())

    const generated = await generateEvents(OWNER)
    expect(generated).toBe(0)
    expect(await eventsOf(pull)).toEqual([])
  })

  it('catches a source generated behind the others up, onto the merged series', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const cut = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
    const behind = (await eventsOf(pull)).filter((row) => row.startAt! > cut)
    await db.delete(events).where(
      inArray(
        events.id,
        behind.map((row) => row.id),
      ),
    )
    await db.update(eventSeries).set({ generatedThrough: cut }).where(eq(eventSeries.id, pull))

    const { id, mergeId } = await merged([push, pull])

    const rows = await eventsOf(id)
    const tuesdays = rows.filter((row) => row.title === 'Pull')
    expect(tuesdays.filter((row) => row.startAt! > cut).map((row) => row.startAt)).toEqual(
      behind.map((row) => row.startAt),
    )
    const starts = rows.map((row) => row.startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
    const inserted = await db
      .select({ eventId: seriesMergeEvents.eventId, from: seriesMergeEvents.fromSeriesId })
      .from(seriesMergeEvents)
      .where(and(eq(seriesMergeEvents.mergeId, mergeId), eq(seriesMergeEvents.kind, 'inserted')))
    expect(inserted).toHaveLength(behind.length)
    expect(inserted.every((record) => record.from === pull)).toBe(true)
    expect(await generateEvents(OWNER)).toBe(0)
  })
})

describe('the place, colour and reminder a merge replaces on Postgres (cybond-specs#57)', () => {
  const REMIND_MIN = 10
  const OTHER_REMIND_MIN = 60

  /** The place, colour and reminder of each of the series' sessions, by title. */
  async function settingsOf(seriesId: string): Promise<Map<string, unknown[]>> {
    const rows = await db
      .select({
        title: events.title,
        location: events.location,
        color: events.color,
        remindMinutesBefore: events.remindMinutesBefore,
      })
      .from(events)
      .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    const byTitle = new Map<string, unknown[]>()
    for (const { title, ...settings } of rows) {
      const known = byTitle.get(title) ?? []
      const seen = known.some((value) => JSON.stringify(value) === JSON.stringify(settings))
      byTitle.set(title, seen ? known : [...known, settings])
    }
    return byTitle
  }

  it('leaves planned and caught-up sessions their own, and gives later ones the base’s', async () => {
    const push = await seedSeries('Push day', {
      weekdays: [MONDAY],
      place: 'North hall',
      color: 'blue',
      remindMinutesBefore: REMIND_MIN,
    })
    const pull = await seedSeries('Pull day', {
      weekdays: [TUESDAY],
      place: 'Pool',
      color: 'green',
      remindMinutesBefore: OTHER_REMIND_MIN,
    })
    const legs = await seedSeries('Leg day', { weekdays: [FRIDAY], place: 'North hall' })
    const cut = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
    await db.delete(events).where(and(eq(events.seriesId, pull), gt(events.startAt, cut)))
    await db.update(eventSeries).set({ generatedThrough: cut }).where(eq(eventSeries.id, pull))

    const preview = await previewSeriesMergeFor(OWNER, { seriesIds: [legs, pull, push] })
    expect(preview).toMatchObject({
      data: {
        replaced: {
          base: '“Push day”',
          places: ['“Pull day”'],
          reminders: ['“Pull day”', '“Leg day”'],
        },
      },
    })

    const { id, mergeId } = await merged([legs, pull, push])

    const base = { location: 'North hall', color: 'blue', remindMinutesBefore: REMIND_MIN }
    const pullOwn = { location: 'Pool', color: 'green', remindMinutesBefore: OTHER_REMIND_MIN }
    const legsOwn = { location: 'North hall', color: null, remindMinutesBefore: null }
    expect(await seriesRow(id)).toMatchObject(base)
    const inserted = await db
      .select({ eventId: seriesMergeEvents.eventId })
      .from(seriesMergeEvents)
      .where(and(eq(seriesMergeEvents.mergeId, mergeId), eq(seriesMergeEvents.kind, 'inserted')))
    expect(inserted.length).toBeGreaterThan(0)
    expect(await settingsOf(id)).toEqual(
      new Map([
        ['Push day', [base]],
        ['Pull day', [pullOwn]],
        ['Leg day', [legsOwn]],
      ]),
    )

    // The weeks past the cut again, as the merged series makes its later ones.
    await db.delete(events).where(eq(events.seriesId, id))
    await db.update(eventSeries).set({ generatedThrough: cut }).where(eq(eventSeries.id, id))
    expect(await generateEvents(OWNER)).toBeGreaterThan(0)
    expect(await settingsOf(id)).toEqual(
      new Map([
        ['Push day', [base]],
        ['Pull day', [base]],
        ['Leg day', [base]],
      ]),
    )
  })
})

describe('merging a series that starts later on Postgres (cybond-specs#57)', () => {
  // Monday 2026-03-02, 13:00 in Berlin (CET, UTC+1): today's 09:00 slot is past.
  const MERGED_AT = new Date('2026-03-02T12:00:00.000Z')
  /** 09:00 in Berlin on the first Friday, and on the Monday a week on. */
  const FIRST_FRIDAY = new Date('2026-03-06T08:00:00.000Z')
  const NEXT_MONDAY = new Date('2026-03-09T08:00:00.000Z')

  beforeEach(() => {
    // The app's clock stands still; Postgres's does not, and the driver's timers run.
    vi.useFakeTimers({ toFake: ['Date'], now: MERGED_AT })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** The starts of the series' sessions on `weekday`, first to last. */
  async function startsOn(seriesId: string, weekday: number): Promise<Date[]> {
    const starts = (await eventsOf(seriesId)).map((row) => row.startAt!)
    return starts.filter((start) => zonedWeekday(start) === weekday)
  }

  it('merges one whose first session is the first on its weekday, and Undo gives its start back', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [FRIDAY], anchorStartAt: FIRST_FRIDAY })
    const pullBefore = await seriesRow(pull)
    const pullEvents = await eventsOf(pull)
    expect(pullBefore!.startsAt).toEqual(FIRST_FRIDAY)

    expect(await previewSeriesMergeFor(OWNER, { seriesIds: [push, pull] })).toMatchObject({
      data: { refusals: [] },
    })
    const { id, mergeId } = await merged([push, pull])

    const fridays = await startsOn(id, FRIDAY)
    expect(fridays).toEqual(pullEvents.map((row) => row.startAt))
    expect(fridays[0]).toEqual(FIRST_FRIDAY)

    await expect(undoSeriesMergeFor(OWNER, { mergeId })).resolves.toHaveProperty('data')
    // Every field as it was, its start included, but the stamp.
    expect(await seriesRow(pull)).toEqual({ ...pullBefore!, updatedAt: expect.any(Date) })
    expect(await eventsOf(pull)).toEqual(pullEvents)
  })

  it('makes no session before that start when the merged series’ time is edited', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [FRIDAY], anchorStartAt: FIRST_FRIDAY })
    const { id } = await merged([push, pull])

    expect(
      await updateSeriesFor(OWNER, { id, startMinutes: LATER_HOUR * MINUTES_PER_HOUR }),
    ).toHaveProperty('data')
    await generateEvents(OWNER)

    // 18:00 on the day it starts, not before.
    expect((await startsOn(id, FRIDAY))[0]).toEqual(new Date('2026-03-06T17:00:00.000Z'))
  })

  it('does not fill today’s past slot for one that starts next week', async () => {
    const pull = await seedSeries('Pull', { weekdays: [MONDAY], anchorStartAt: NEXT_MONDAY })
    const push = await seedSeries('Push', { weekdays: [TUESDAY] })
    const pullStarts = await startsOn(pull, MONDAY)
    // Nothing generated yet, so the merge itself makes every one of its sessions.
    await db.delete(events).where(eq(events.seriesId, pull))
    await db.update(eventSeries).set({ generatedThrough: null }).where(eq(eventSeries.id, pull))

    const { id } = await merged([push, pull])

    expect(pullStarts[0]).toEqual(NEXT_MONDAY)
    expect(await startsOn(id, MONDAY)).toEqual(pullStarts)
    expect(await startsOn(pull, MONDAY)).toEqual([])

    // Nor does a rebuild of the merged series at the same time of day.
    expect(await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })).toHaveProperty('data')
    await generateEvents(OWNER)
    expect((await startsOn(id, MONDAY))[0]).toEqual(NEXT_MONDAY)
  })
})

/** The local 'YYYY-MM-DD' of `at` in ZONE: a day of the week the profile shows. */
function zonedDay(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(at)
}

/** The local weekday of `at` in ZONE, Sunday 0. */
function zonedWeekday(at: Date): number {
  return new Date(`${zonedDay(at)}T00:00:00Z`).getUTCDay()
}

/**
 * Merges `first` and `second`, then has generation write the merged series'
 * later weeks again, as it does once time passes: the rows after the cut
 * come from the merged series alone. Answers the first of them.
 */
async function generatedAfterMerge(
  first: SeedSharing,
  second: SeedSharing,
): Promise<{ id: string; startAt: Date }> {
  const push = await seedSeries('Push', { weekdays: [MONDAY], sharing: first })
  const pull = await seedSeries('Pull', { weekdays: [TUESDAY], sharing: second })
  const { id } = await merged([push, pull])
  const cut = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
  const ahead = (await eventsOf(id)).filter((row) => row.startAt! > cut)
  await db.delete(events).where(
    inArray(
      events.id,
      ahead.map((row) => row.id),
    ),
  )
  await db.update(eventSeries).set({ generatedThrough: cut }).where(eq(eventSeries.id, id))

  expect(await generateEvents(OWNER)).toBe(ahead.length)

  const [row] = (await eventsOf(id)).filter((event) => event.startAt! > cut)
  return { id: row!.id, startAt: row!.startAt! }
}

describe('a merged series’ sharing on Postgres (cybond-specs#57)', () => {
  it('generates with the strictest source’s sharing, so a friend sees no more than before', async () => {
    const generated = await generatedAfterMerge(
      { visibility: 'public', locationVisible: true, descriptionVisible: true },
      { visibility: 'friends', locationVisible: false, descriptionVisible: true },
    )
    const day = zonedDay(generated.startAt)

    const [stored] = await db
      .select({
        visibility: events.visibility,
        locationVisible: events.locationVisible,
        descriptionVisible: events.descriptionVisible,
      })
      .from(events)
      .where(eq(events.id, generated.id))
    expect(stored).toEqual({
      visibility: 'friends',
      locationVisible: false,
      descriptionVisible: true,
    })
    const friendView = await getProfileWeekEvents(FRIEND, OWNER, day, ZONE)
    expect(friendView.find((event) => event.id === generated.id)).toMatchObject({
      kind: 'public',
      location: null,
      description: 'Bring a towel',
    })
    const strangerView = await getProfileWeekEvents(STRANGER, OWNER, day, ZONE)
    expect(strangerView.find((event) => event.id === generated.id)).toEqual({
      kind: 'busy',
      id: generated.id,
      startAt: generated.startAt,
      endAt: expect.any(Date),
    })
  })

  type Level = SeedSharing['visibility']
  const SHOWN = { locationVisible: true, descriptionVisible: true } as const
  const cases: [Level, Level, 'first' | 'second'][] = []
  for (const strict of ['busy', 'private'] as const) {
    for (const loose of ['friends', 'public'] as const) {
      for (const order of ['first', 'second'] as const) cases.push([strict, loose, order])
    }
  }

  it.each(cases)(
    'shows a friend no more of a %s day merged with a %s one (%s), before and after an edit',
    async (strict, loose, order) => {
      const strictTitle = order === 'first' ? 'Push' : 'Pull'
      const levels = order === 'first' ? [strict, loose] : [loose, strict]
      const push = await seedSeries('Push', {
        weekdays: [MONDAY],
        sharing: { visibility: levels[0]!, ...SHOWN },
      })
      const pull = await seedSeries('Pull', {
        weekdays: [TUESDAY],
        sharing: { visibility: levels[1]!, ...SHOWN },
      })
      const { id } = await merged([push, pull])

      /** The strict and the loose day of the week starting a week out, as a friend sees them. */
      const friendSees = async (): Promise<{
        strictDay: EventRow
        looseDay: EventRow
        view: Awaited<ReturnType<typeof getProfileWeekEvents>>
      }> => {
        const weekOut = new Date(Date.now() + DAYS_PER_WEEK * MS_PER_DAY)
        const rows = await eventsOf(id)
        const monday = rows.find((row) => row.startAt! > weekOut && row.title === 'Push')!
        const tuesday = rows.find((row) => row.startAt! > monday.startAt! && row.title === 'Pull')!
        const [strictDay, looseDay] = strictTitle === 'Push' ? [monday, tuesday] : [tuesday, monday]
        const view = await getProfileWeekEvents(FRIEND, OWNER, zonedDay(monday.startAt!), ZONE)
        return { strictDay: strictDay!, looseDay: looseDay!, view }
      }
      const expectHidden = (
        view: Awaited<ReturnType<typeof getProfileWeekEvents>>,
        row: EventRow,
      ): void => {
        const seen = view.find((event) => event.id === row.id)
        if (strict === 'private') expect(seen).toBeUndefined()
        else
          expect(seen).toEqual({
            kind: 'busy',
            id: row.id,
            startAt: row.startAt,
            endAt: expect.any(Date),
          })
      }

      // Before any edit: the moved sessions of both days already hold the stricter sharing.
      const before = await friendSees()
      expectHidden(before.view, before.strictDay)
      expectHidden(before.view, before.looseDay)

      // A time change regenerates every upcoming session from the merged series.
      const edited = await updateSeriesFor(OWNER, {
        id,
        startMinutes: LATER_HOUR * MINUTES_PER_HOUR,
      })
      expect(edited).toHaveProperty('data')
      const after = await friendSees()
      expect(after.strictDay.id).not.toBe(before.strictDay.id)
      expectHidden(after.view, after.strictDay)
      expectHidden(after.view, after.looseDay)
      for (const event of after.view) {
        expect(event).not.toHaveProperty('description', 'Bring a towel')
      }
    },
  )

  it('keeps a private source’s days, and every later one, hidden from a friend', async () => {
    const generated = await generatedAfterMerge(
      { visibility: 'public', locationVisible: true, descriptionVisible: true },
      { visibility: 'private', locationVisible: true, descriptionVisible: true },
    )
    const day = zonedDay(generated.startAt)

    for (const viewer of [FRIEND, STRANGER]) {
      const view = await getProfileWeekEvents(viewer, OWNER, day, ZONE)
      expect(view.map((event) => event.id)).not.toContain(generated.id)
    }
    const ownView = await getProfileWeekEvents(OWNER, OWNER, day, ZONE)
    expect(ownView.map((event) => event.id)).toContain(generated.id)
  })
})

const PUBLIC_SHOWN: SeedSharing = {
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
}
const FRIENDS_NO_PLACE: SeedSharing = {
  visibility: 'friends',
  locationVisible: false,
  descriptionVisible: true,
}
const PUBLIC_HIDDEN: SeedSharing = {
  visibility: 'public',
  locationVisible: false,
  descriptionVisible: false,
}
const PRIVATE_SHOWN: SeedSharing = { ...PUBLIC_SHOWN, visibility: 'private' }

const SHARING_COLUMNS = {
  visibility: events.visibility,
  locationVisible: events.locationVisible,
  descriptionVisible: events.descriptionVisible,
}

/** Every column of every event of the owner, by id. */
async function allEvents(): Promise<(typeof events.$inferSelect)[]> {
  return db.select().from(events).where(eq(events.userId, OWNER)).orderBy(asc(events.id))
}

/** Every column of every series of the owner, by id, the stamp blanked. */
async function allSeries(): Promise<object[]> {
  const rows = await db
    .select()
    .from(eventSeries)
    .where(eq(eventSeries.userId, OWNER))
    .orderBy(asc(eventSeries.id))
  return rows.map((row) => ({ ...row, updatedAt: null }))
}

async function sharingOf(eventId: string): Promise<SeedSharing> {
  const [row] = await db.select(SHARING_COLUMNS).from(events).where(eq(events.id, eventId))
  return row!
}

async function sharingOfEach(rows: readonly EventRow[]): Promise<SeedSharing[]> {
  return Promise.all(rows.map((row) => sharingOf(row.id)))
}

async function seriesSharing(id: string): Promise<SeedSharing> {
  const row = (await seriesRow(id))!
  return {
    visibility: row.visibility,
    locationVisible: row.locationVisible,
    descriptionVisible: row.descriptionVisible,
  }
}

/** Every upcoming session of the series shows a friend no more than the series itself does. */
async function noSessionLooserThan(seriesId: string): Promise<void> {
  const own = await seriesSharing(seriesId)
  const rows = await eventsOf(seriesId)
  expect(rows.length).toBeGreaterThan(0)
  const rank = (level: SeedSharing['visibility']): number => VISIBILITY_STRICTNESS.indexOf(level)
  for (const sharing of await sharingOfEach(rows)) {
    expect(rank(sharing.visibility)).toBeGreaterThanOrEqual(rank(own.visibility))
    expect(sharing.locationVisible && !own.locationVisible).toBe(false)
    expect(sharing.descriptionVisible && !own.descriptionVisible).toBe(false)
  }
}

/** Changes one session by itself, as its own edit would: the stamp moves on. */
async function editAlone(
  eventId: string,
  values: Partial<SeedSharing> & { readonly title?: string },
): Promise<void> {
  await db
    .update(events)
    .set({ ...values, updatedAt: new Date(Date.now() + MS_PER_DAY) })
    .where(eq(events.id, eventId))
}

/** A Monday `Push` and a Tuesday `Pull`, each with its own sharing. */
async function seedPair(
  first: SeedSharing,
  second: SeedSharing,
): Promise<{ push: string; pull: string }> {
  const push = await seedSeries('Push', { weekdays: [MONDAY], sharing: first })
  const pull = await seedSeries('Pull', { weekdays: [TUESDAY], sharing: second })
  return { push, pull }
}

/** Deletes the series' rows some weeks out and has generation write them again. */
async function regenerated(seriesId: string): Promise<EventRow[]> {
  const cut = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
  const ahead = (await eventsOf(seriesId)).filter((row) => row.startAt! > cut)
  await db.delete(events).where(
    inArray(
      events.id,
      ahead.map((row) => row.id),
    ),
  )
  await db.update(eventSeries).set({ generatedThrough: cut }).where(eq(eventSeries.id, seriesId))
  expect(await generateEvents(OWNER)).toBe(ahead.length)
  return (await eventsOf(seriesId)).filter((row) => row.startAt! > cut)
}

/** An "All in series" visibility change through one of the series' rows. */
async function setAllVisibility(
  seriesId: string,
  visibility: SeedSharing['visibility'],
): Promise<void> {
  const [row] = await eventsOf(seriesId)
  expect(
    await updateSeriesOccurrencesFor(OWNER, { eventId: row!.id, fields: { visibility } }),
  ).toHaveProperty('data')
}

/** Whether the merge record says the person set the sharing through the merged series. */
async function marked(mergeId: string): Promise<boolean> {
  const [record] = await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))
  return record!.sources.some((source) => source.sharingSet === true)
}

/** Takes the mark off the merge, as if no save had set its series' sharing. */
async function unmark(mergeId: string): Promise<void> {
  const [record] = await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))
  const sources = record!.sources.map((source) => ({ ...source, sharingSet: undefined }))
  await db.update(seriesMerges).set({ sources }).where(eq(seriesMerges.id, mergeId))
}

async function undone(mergeId: string): Promise<void> {
  expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')
}

describe('moved sessions’ sharing on Postgres (cybond-specs#57)', () => {
  it('gives each moved and caught-up session the stricter sharing, stamps untouched', async () => {
    const { push, pull } = await seedPair(PUBLIC_SHOWN, FRIENDS_NO_PLACE)
    const cut = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
    const behind = (await eventsOf(push)).filter((row) => row.startAt! > cut)
    await db.delete(events).where(
      inArray(
        events.id,
        behind.map((row) => row.id),
      ),
    )
    await db.update(eventSeries).set({ generatedThrough: cut }).where(eq(eventSeries.id, push))
    const [alonePrivate, ...pushRows] = await eventsOf(push)
    const [aloneNoNote, ...pullRows] = await eventsOf(pull)
    await editAlone(alonePrivate!.id, { visibility: 'private' })
    await editAlone(aloneNoNote!.id, { descriptionVisible: false })
    const stamps = new Map((await allEvents()).map((row) => [row.id, row.updatedAt]))

    const { id } = await merged([push, pull])

    for (const row of [...pushRows, ...pullRows]) {
      expect(await sharingOf(row.id)).toEqual(FRIENDS_NO_PLACE)
    }
    expect(await sharingOf(alonePrivate!.id)).toEqual({
      ...FRIENDS_NO_PLACE,
      visibility: 'private',
    })
    expect(await sharingOf(aloneNoNote!.id)).toEqual({
      ...FRIENDS_NO_PLACE,
      descriptionVisible: false,
    })
    const caughtUp = (await eventsOf(id)).filter((row) => !stamps.has(row.id))
    expect(caughtUp).toHaveLength(behind.length)
    for (const sharing of await sharingOfEach(caughtUp)) expect(sharing).toEqual(FRIENDS_NO_PLACE)
    for (const row of await allEvents()) {
      if (stamps.has(row.id)) expect(row.updatedAt).toEqual(stamps.get(row.id))
    }
  })

  it.each(['the series form', 'all in series'] as const)(
    'shows a friend none of a public and private merge after a rename through %s',
    async (path) => {
      const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
      const [privateRow] = await eventsOf(pull)
      const { id } = await merged([push, pull])

      const renamed =
        path === 'the series form'
          ? await updateSeriesFor(OWNER, { id, title: 'Training' })
          : await updateSeriesOccurrencesFor(OWNER, {
              eventId: privateRow!.id,
              fields: { title: 'Training' },
            })

      expect(renamed).toHaveProperty('data')
      const upcoming = await eventsOf(id)
      expect(upcoming.length).toBeGreaterThan(0)
      const seen: string[] = []
      for (const row of upcoming) {
        const view = await getProfileWeekEvents(FRIEND, OWNER, zonedDay(row.startAt!), ZONE)
        seen.push(...view.map((event) => event.id))
      }
      const ids = new Set(upcoming.map((row) => row.id))
      expect(seen.filter((eventId) => ids.has(eventId))).toEqual([])
    },
  )
})

describe('undoing a merge’s sharing on Postgres (cybond-specs#57)', () => {
  it('leaves every session and series exactly as before when nothing was touched', async () => {
    const { push, pull } = await seedPair(PUBLIC_SHOWN, FRIENDS_NO_PLACE)
    const [alonePrivate, publicRow] = await eventsOf(push)
    await editAlone(alonePrivate!.id, { visibility: 'private' })
    const eventsBefore = await allEvents()
    const seriesBefore = await allSeries()
    const { mergeId } = await merged([push, pull])
    expect(await sharingOf(publicRow!.id)).toEqual(FRIENDS_NO_PLACE)

    await undone(mergeId)

    expect(await allEvents()).toEqual(eventsBefore)
    expect(await allSeries()).toEqual(seriesBefore)
  })

  it('gives a session edited while merged the stricter of its old and current sharing', async () => {
    const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
    const [retitled, friendsNoPlace] = await eventsOf(push)
    const [madePublic] = await eventsOf(pull)
    const before = await allEvents()
    const { mergeId } = await merged([push, pull])
    await editAlone(retitled!.id, { title: 'Push heavy' })
    await editAlone(friendsNoPlace!.id, FRIENDS_NO_PLACE)
    await editAlone(madePublic!.id, { visibility: 'public' })

    await undone(mergeId)

    expect(await sharingOf(retitled!.id)).toEqual(PRIVATE_SHOWN)
    expect(await sharingOf(friendsNoPlace!.id)).toEqual(FRIENDS_NO_PLACE)
    expect(await sharingOf(madePublic!.id)).toEqual(PRIVATE_SHOWN)
    const edited = new Set([retitled!.id, friendsNoPlace!.id, madePublic!.id])
    expect((await allEvents()).filter((row) => !edited.has(row.id))).toEqual(
      before.filter((row) => !edited.has(row.id)),
    )
  })

  it.each(['all in series', 'the series form, set and set back'] as const)(
    'keeps a private choice made through %s on what every source generates later',
    async (path) => {
      const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
      const moved = [...(await eventsOf(push)), ...(await eventsOf(pull))]
      const { id, mergeId } = await merged([push, pull])
      if (path === 'all in series') await setAllVisibility(id, 'private')
      else {
        for (const visibility of ['friends', 'private'] as const) {
          expect(await updateSeriesFor(OWNER, { id, visibility })).toHaveProperty('data')
        }
      }

      await undone(mergeId)

      // The series form writes no session, so a session is held by its series' new sharing.
      expect(await sharingOfEach(moved)).toEqual(moved.map(() => PRIVATE_SHOWN))
      expect((await seriesSharing(push)).visibility).toBe('private')
      const later = await regenerated(push)
      expect(later.length).toBeGreaterThan(0)
      for (const sharing of await sharingOfEach(later)) expect(sharing.visibility).toBe('private')
    },
  )

  it.each([
    ['the merge', PUBLIC_SHOWN, FRIENDS_NO_PLACE],
    ['the merge, place and description alone', PUBLIC_SHOWN, PUBLIC_HIDDEN],
  ])(
    'leaves no session looser than its series after %s, a choice set since, and Undo',
    async (_what, first, second) => {
      const { push, pull } = await seedPair(first, second)
      const [alone] = await eventsOf(push)
      const { id, mergeId } = await merged([push, pull])
      await noSessionLooserThan(id)
      const [row] = await eventsOf(id)
      const { visibility, locationVisible, descriptionVisible } = await seriesSharing(id)
      expect(
        await updateSeriesOccurrencesFor(OWNER, {
          eventId: row!.id,
          fields: { visibility, locationVisible, descriptionVisible },
        }),
      ).toHaveProperty('data')
      // One session opened up by itself while merged is held to its series too.
      await editAlone(alone!.id, PUBLIC_SHOWN)

      await undone(mergeId)

      await noSessionLooserThan(push)
      await noSessionLooserThan(pull)
      await regenerated(push)
      await noSessionLooserThan(push)
    },
  )

  it('keeps no mark from an edit that was refused, so Undo gives each source its own back', async () => {
    const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
    const { id, mergeId } = await merged([push, pull])
    const [first, second] = await eventsOf(id)
    await db.update(events).set({ fixed: true }).where(eq(events.id, first!.id))

    const refused = await updateSeriesOccurrencesFor(
      OWNER,
      { eventId: second!.id, fields: { visibility: 'private' } },
      { unlessFixed: true },
    )

    expect(refused).toEqual({ error: FIXED_EVENT_ERROR })
    expect(await marked(mergeId)).toBe(false)
    await undone(mergeId)
    expect(await seriesSharing(push)).toEqual(PUBLIC_SHOWN)
    expect(await seriesSharing(pull)).toEqual(PRIVATE_SHOWN)
  })

  it.each([
    'all in series',
    'all in series, unless fixed',
    'the series form',
    'the series form, with a new title',
    'the series form, with a new time',
  ] as const)('marks the merge when an edit through %s is written', async (path) => {
    const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
    const { id, mergeId } = await merged([push, pull])
    const [row] = await eventsOf(id)
    const all = { eventId: row!.id, fields: { visibility: 'friends' } }
    const form = { id, visibility: 'friends' }
    expect(await marked(mergeId)).toBe(false)

    const edits: Record<typeof path, () => Promise<unknown>> = {
      'all in series': () => updateSeriesOccurrencesFor(OWNER, all),
      'all in series, unless fixed': () =>
        updateSeriesOccurrencesFor(OWNER, all, { unlessFixed: true }),
      'the series form': () => updateSeriesFor(OWNER, form),
      'the series form, with a new title': () =>
        updateSeriesFor(OWNER, { ...form, title: 'Training' }),
      'the series form, with a new time': () =>
        updateSeriesFor(OWNER, { ...form, startMinutes: LATER_HOUR * MINUTES_PER_HOUR }),
    }
    expect(await edits[path]()).toHaveProperty('data')

    expect(await marked(mergeId)).toBe(true)
  })

  it.each(['all in series', 'the series form'] as const)(
    'a stricter level through %s reaches every session of a merged series, and stays after Undo',
    async (path) => {
      const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
      const { id, mergeId } = await merged([push, pull])
      const [done, ...upcoming] = await eventsOf(id)
      const everyOne = [done!, ...upcoming]
      const levels = async () => new Set((await sharingOfEach(everyOne)).map((s) => s.visibility))
      await setAllVisibility(id, 'friends')
      expect(await levels()).toEqual(new Set(['friends']))
      await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))

      // Only the save under test marks the merge: the one above has already.
      await unmark(mergeId)
      expect(await marked(mergeId)).toBe(false)

      // Back to the level the merge wrote: Undo is offered again.
      const visibility = 'private'
      const saved =
        path === 'the series form'
          ? await updateSeriesFor(OWNER, { id, visibility })
          : await updateSeriesOccurrencesFor(OWNER, {
              eventId: upcoming[0]!.id,
              fields: { visibility },
            })
      expect(saved).toHaveProperty('data')
      expect(await levels()).toEqual(new Set(['private']))
      expect(await marked(mergeId)).toBe(true)

      await undone(mergeId)

      expect((await seriesSharing(push)).visibility).toBe('private')
      expect(await levels()).toEqual(new Set(['private']))
    },
  )

  it('holds a done session the merged series made to the source it goes back to', async () => {
    const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
    const { id, mergeId } = await merged([push, pull])
    const made = await regenerated(id)
    await setAllVisibility(id, 'friends')
    const done = made.slice(0, 2).map((row) => row.id)
    await db.update(events).set({ status: 'completed' }).where(inArray(events.id, done))
    await setAllVisibility(id, 'private')
    // The done ones follow a stricter level too, then are opened up by hand.
    for (const eventId of done) {
      expect((await sharingOf(eventId)).visibility).toBe('private')
      await editAlone(eventId, { visibility: 'friends' })
      expect((await sharingOf(eventId)).visibility).toBe('friends')
    }

    await undone(mergeId)

    for (const eventId of done) expect((await sharingOf(eventId)).visibility).toBe('private')
    await noSessionLooserThan(push)
    await noSessionLooserThan(pull)
  })

  it('holds a done session opened up by itself to its source, with no sharing set since', async () => {
    const { push, pull } = await seedPair(FRIENDS_NO_PLACE, PRIVATE_SHOWN)
    const { id, mergeId } = await merged([push, pull])
    const made = await regenerated(id)
    const monday = made.find((row) => zonedWeekday(row.startAt!) === MONDAY)!
    const tuesday = made.find((row) => zonedWeekday(row.startAt!) === TUESDAY)!
    for (const row of [monday, tuesday]) {
      await editAlone(row.id, PUBLIC_SHOWN)
      await db.update(events).set({ status: 'completed' }).where(eq(events.id, row.id))
    }

    await undone(mergeId)

    expect(await sharingOf(monday.id)).toEqual(FRIENDS_NO_PLACE)
    expect(await sharingOf(tuesday.id)).toEqual(PRIVATE_SHOWN)
  })

  it('gives a moved session its own looser sharing back beside a done one it holds', async () => {
    const { push, pull } = await seedPair(FRIENDS_NO_PLACE, PRIVATE_SHOWN)
    const [opened] = await eventsOf(push)
    await editAlone(opened!.id, PUBLIC_SHOWN)
    const { id, mergeId } = await merged([push, pull])
    const made = await regenerated(id)
    const monday = made.find((row) => zonedWeekday(row.startAt!) === MONDAY)!
    await editAlone(monday.id, PUBLIC_SHOWN)
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, monday.id))

    await undone(mergeId)

    expect(await sharingOf(opened!.id)).toEqual(PUBLIC_SHOWN)
    expect(await sharingOf(monday.id)).toEqual(FRIENDS_NO_PLACE)
  })

  it('gives a public source back as public after only a rename in the series form', async () => {
    const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
    const { id, mergeId } = await merged([push, pull])
    // The dialog sends the unchanged level with every save.
    expect(
      await updateSeriesFor(OWNER, { id, title: 'Training', visibility: 'private' }),
    ).toHaveProperty('data')

    await undone(mergeId)

    expect((await seriesSharing(push)).visibility).toBe('public')
    expect((await seriesSharing(pull)).visibility).toBe('private')
  })

  it('carries a private choice back through a chain of two merges', async () => {
    const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
    const legs = await seedSeries('Legs', { weekdays: [WEDNESDAY], sharing: PUBLIC_SHOWN })
    const moved = await eventsOf(push)
    const first = await merged([push, pull], 'Upper')
    const second = await merged([first.id, legs])
    await setAllVisibility(second.id, 'private')

    await undone(second.mergeId)
    await undone(first.mergeId)

    expect((await seriesSharing(push)).visibility).toBe('private')
    for (const sharing of await sharingOfEach(moved)) expect(sharing.visibility).toBe('private')
  })

  it('writes no sharing for a merge recorded without any', async () => {
    const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
    const moved = [...(await eventsOf(push)), ...(await eventsOf(pull))]
    const { id, mergeId } = await merged([push, pull])
    const [record] = await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))
    await db
      .update(seriesMerges)
      .set({
        sources: record!.sources.map(({ seriesId, untilBefore, updatedAtBefore }) => ({
          seriesId,
          untilBefore,
          updatedAtBefore,
        })),
      })
      .where(eq(seriesMerges.id, mergeId))
    await setAllVisibility(id, 'private')
    const sharingBefore = await sharingOfEach(moved)

    await undone(mergeId)

    expect(await sharingOfEach(moved)).toEqual(sharingBefore)
    expect([...(await eventsOf(push)), ...(await eventsOf(pull))].map((row) => row.id)).toEqual(
      moved.map((row) => row.id),
    )
    expect(await seriesSharing(push)).toEqual(PUBLIC_SHOWN)
    expect(await seriesSharing(pull)).toEqual(PRIVATE_SHOWN)
  })

  it("leaves another person's merge record alone on an all-in-series sharing edit", async () => {
    const theirs: string[] = []
    for (const [title, weekday, sharing] of [
      ['Row', MONDAY, PUBLIC_SHOWN],
      ['Swim', TUESDAY, PRIVATE_SHOWN],
    ] as const) {
      theirs.push(await seedSeries(title, { weekdays: [weekday], sharing, userId: STRANGER }))
    }
    expect(await mergeSeriesFor(STRANGER, { seriesIds: theirs, title: 'Cardio' })).toHaveProperty(
      'data',
    )
    const records = async (): Promise<unknown[]> =>
      db
        .select({ sources: seriesMerges.sources })
        .from(seriesMerges)
        .where(eq(seriesMerges.userId, STRANGER))
    const before = await records()
    const { push, pull } = await seedPair(PUBLIC_SHOWN, PRIVATE_SHOWN)
    const { id } = await merged([push, pull])

    await setAllVisibility(id, 'private')

    expect(before).toHaveLength(1)
    expect(await records()).toEqual(before)
  })
})

describe('moved sessions’ tracking and fixed on Postgres (cybond-specs#57)', () => {
  type Flag = 'tracked' | 'fixed'
  type Flags = Readonly<Record<Flag, boolean>>

  const NEITHER: Flags = { tracked: false, fixed: false }
  const BOTH: Flags = { tracked: true, fixed: true }
  const EACH_FLAG = [
    ['tracked', 'fixed'],
    ['fixed', 'tracked'],
  ] as const

  /** Each event's two flags, by id. */
  async function flagsOf(ids: readonly string[]): Promise<Map<string, Flags>> {
    const rows = await db
      .select({ id: events.id, tracked: events.tracked, fixed: events.fixed })
      .from(events)
      .where(inArray(events.id, [...ids]))
    return new Map(rows.map(({ id, ...flags }) => [id, flags]))
  }

  const all = (ids: readonly string[], flags: Flags): Map<string, Flags> =>
    new Map(ids.map((id) => [id, flags]))

  const idsOf = async (seriesId: string): Promise<string[]> =>
    (await eventsOf(seriesId)).map((row) => row.id)

  /** What the merge recorded for each source: the ids it turned each flag on for, sorted. */
  async function turnedOn(
    mergeId: string,
  ): Promise<Map<string, Record<Flag, string[] | undefined>>> {
    const [record] = await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))
    const sorted = (ids?: readonly string[]): string[] | undefined => ids && [...ids].sort()
    return new Map(
      record!.sources.map((source) => [
        source.seriesId,
        { tracked: sorted(source.trackedOn), fixed: sorted(source.fixedOn) },
      ]),
    )
  }

  async function checkInOn(eventId: string, seriesId: string): Promise<void> {
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId, seriesId, occurredAt: new Date(), results: [] })
  }

  /** A Monday `Push` with `first` and a Tuesday `Pull` with `second`. */
  async function seedFlagged(first: Flags, second: Flags): Promise<{ push: string; pull: string }> {
    const push = await seedSeries('Push', { weekdays: [MONDAY], ...first })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY], ...second })
    return { push, pull }
  }

  it.each(EACH_FLAG)(
    'turns %s on for every moved session, and records per source the ones it was off for',
    async (flag, other) => {
      const { push, pull } = await seedFlagged({ ...NEITHER, [flag]: true }, NEITHER)
      const pushIds = await idsOf(push)
      const pullIds = await idsOf(pull)
      // One session of each series differs from it.
      await db
        .update(events)
        .set({ [flag]: false })
        .where(eq(events.id, pushIds[0]!))
      await db
        .update(events)
        .set({ [flag]: true })
        .where(eq(events.id, pullIds[0]!))
      const stamps = new Map((await allEvents()).map((row) => [row.id, row.updatedAt]))

      const { id, mergeId } = await merged([push, pull])

      const moved = [...pushIds, ...pullIds]
      expect((await idsOf(id)).sort()).toEqual([...moved].sort())
      expect(await flagsOf(moved)).toEqual(all(moved, { ...NEITHER, [flag]: true }))
      expect(await turnedOn(mergeId)).toEqual(
        new Map([
          [push, { [flag]: [pushIds[0]], [other]: [] }],
          [pull, { [flag]: pullIds.slice(1).sort(), [other]: [] }],
        ]),
      )
      for (const row of await allEvents()) expect(row.updatedAt).toEqual(stamps.get(row.id))
    },
  )

  it.each(EACH_FLAG)(
    'turns %s off on Undo only for the sessions the merge turned it on for',
    async (flag) => {
      const { push, pull } = await seedFlagged({ ...NEITHER, [flag]: true }, NEITHER)
      const pullIds = await idsOf(pull)
      await db
        .update(events)
        .set({ [flag]: true })
        .where(eq(events.id, pullIds[0]!))
      const eventsBefore = await allEvents()
      const seriesBefore = await allSeries()
      const { mergeId } = await merged([push, pull])
      expect(await flagsOf(pullIds)).toEqual(all(pullIds, { ...NEITHER, [flag]: true }))

      await undone(mergeId)

      expect((await flagsOf(pullIds)).get(pullIds[0]!)![flag]).toBe(true)
      expect(await allEvents()).toEqual(eventsBefore)
      expect(await allSeries()).toEqual(seriesBefore)
    },
  )

  it('leaves a session its own flags when no series has them, and records none', async () => {
    const { push, pull } = await seedFlagged(NEITHER, NEITHER)
    const [alone, ...rest] = [...(await idsOf(push)), ...(await idsOf(pull))]
    await db.update(events).set(BOTH).where(eq(events.id, alone!))
    const expected = new Map([[alone!, BOTH], ...all(rest, NEITHER)])

    const { mergeId } = await merged([push, pull])

    expect(await flagsOf([alone!, ...rest])).toEqual(expected)
    const none = { tracked: [], fixed: [] }
    expect(await turnedOn(mergeId)).toEqual(
      new Map([
        [push, none],
        [pull, none],
      ]),
    )
    await undone(mergeId)
    expect(await flagsOf([alone!, ...rest])).toEqual(expected)
  })

  it('turns neither on for any session when no series has them', async () => {
    const { push, pull } = await seedFlagged(NEITHER, NEITHER)
    const ids = [...(await idsOf(push)), ...(await idsOf(pull))]

    const { id } = await merged([push, pull])

    expect((await idsOf(id)).sort()).toEqual([...ids].sort())
    expect(await flagsOf(ids)).toEqual(all(ids, NEITHER))
  })

  it('gives caught-up sessions the merged series’ flags, and records none of them', async () => {
    const { push, pull } = await seedFlagged(BOTH, NEITHER)
    const cut = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
    await db.delete(events).where(and(eq(events.seriesId, pull), gt(events.startAt, cut)))
    await db.update(eventSeries).set({ generatedThrough: cut }).where(eq(eventSeries.id, pull))
    const pullIds = await idsOf(pull)

    const { mergeId } = await merged([push, pull])

    const inserted = await db
      .select({ eventId: seriesMergeEvents.eventId })
      .from(seriesMergeEvents)
      .where(and(eq(seriesMergeEvents.mergeId, mergeId), eq(seriesMergeEvents.kind, 'inserted')))
    const caughtUp = inserted.map((record) => record.eventId)
    expect(caughtUp.length).toBeGreaterThan(0)
    expect(await flagsOf(caughtUp)).toEqual(all(caughtUp, BOTH))
    const own = [...pullIds].sort()
    expect((await turnedOn(mergeId)).get(pull)).toEqual({ tracked: own, fixed: own })
  })

  it.each([
    ['the flags it turned on', ['trackedOn', 'fixedOn']],
    ['those or any sharing', ['trackedOn', 'fixedOn', 'sharingBefore']],
  ])('touches no flag on Undo of a merge recorded without %s', async (_what, keys) => {
    const push = await seedSeries('Push', { weekdays: [MONDAY], sharing: PUBLIC_SHOWN, ...BOTH })
    const pull = await seedSeries('Pull', {
      weekdays: [TUESDAY],
      sharing: PRIVATE_SHOWN,
      ...NEITHER,
    })
    const pushRows = await eventsOf(push)
    const pullIds = await idsOf(pull)
    const { mergeId } = await merged([push, pull])
    expect(await flagsOf(pullIds)).toEqual(all(pullIds, BOTH))
    // As an earlier merge left one: this session's own flags, never turned on.
    await db.update(events).set(NEITHER).where(eq(events.id, pullIds[0]!))
    const stripped = sql.join(
      keys.map((key) => sql`${key}::text`),
      sql` - `,
    )
    await db.execute(sql`update series_merges set sources = (
      select jsonb_agg(source.entry - ${stripped} order by source.place)
      from jsonb_array_elements(sources) with ordinality as source (entry, place))
      where id = ${mergeId}`)
    const [record] = await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))
    for (const source of record!.sources) {
      for (const key of keys) expect(source).not.toHaveProperty(key)
    }
    const sharingKept = !keys.includes('sharingBefore')
    expect(record!.sources.every((source) => source.sharingBefore !== undefined)).toBe(sharingKept)
    const ids = [...pushRows.map((row) => row.id), ...pullIds]
    const flags = await flagsOf(ids)

    await undone(mergeId)

    expect(await flagsOf(ids)).toEqual(flags)
    expect(await idsOf(pull)).toEqual(pullIds)
    // Their own sharing back when it was recorded, else what the merge gave them.
    const sharing = sharingKept ? PUBLIC_SHOWN : PRIVATE_SHOWN
    expect(await sharingOfEach(pushRows)).toEqual(pushRows.map(() => sharing))
  })

  const TRACKED: Flags = { tracked: true, fixed: false }
  const FIXED: Flags = { tracked: false, fixed: true }

  /** A session of `Pull` checked in while merged, and what Undo leaves it with. */
  interface CheckedInCase {
    readonly name: string
    readonly push: Flags
    readonly pull: Flags
    /** What else the person did to it while merged. */
    readonly whileMerged?: Partial<typeof events.$inferInsert>
    readonly after: Flags
  }

  // Undo keeps tracking on for it, and keeps fixed only where the TTL sweep
  // would otherwise delete it: pending and untracked.
  const CHECKED_IN: readonly CheckedInCase[] = [
    { name: 'both turned on: tracking stays', push: BOTH, pull: NEITHER, after: TRACKED },
    { name: 'fixed turned on, its own tracking', push: BOTH, pull: TRACKED, after: TRACKED },
    { name: 'tracking turned on, its own fixed', push: BOTH, pull: FIXED, after: BOTH },
    {
      name: 'only fixed turned on, pending: fixed stays',
      push: FIXED,
      pull: NEITHER,
      after: FIXED,
    },
    {
      name: 'only fixed turned on, completed',
      push: FIXED,
      pull: NEITHER,
      whileMerged: { status: 'completed' },
      after: NEITHER,
    },
    {
      name: 'both turned on, tracking switched off since: fixed stays',
      push: BOTH,
      pull: NEITHER,
      whileMerged: { tracked: false },
      after: FIXED,
    },
  ]

  it.each(CHECKED_IN)(
    'gives a checked-in session its flags on Undo ($name), and its neighbours their own',
    async ({ push: first, pull: second, whileMerged, after }) => {
      const { push, pull } = await seedFlagged(first, second)
      const [checkedIn, ...rest] = await idsOf(pull)
      const { id, mergeId } = await merged([push, pull])
      await checkInOn(checkedIn!, id)
      if (whileMerged !== undefined) {
        await db.update(events).set(whileMerged).where(eq(events.id, checkedIn!))
      }

      await undone(mergeId)

      expect(await idsOf(pull)).toEqual([checkedIn, ...rest])
      expect(await flagsOf([checkedIn!])).toEqual(all([checkedIn!], after))
      expect(await flagsOf(rest)).toEqual(all(rest, second))
    },
  )

  it('leaves the TTL sweep no session checked in while merged, once it is past', async () => {
    const { push, pull } = await seedFlagged(FIXED, NEITHER)
    const [checkedIn, neighbour] = await idsOf(pull)
    const { id, mergeId } = await merged([push, pull])
    await checkInOn(checkedIn!, id)
    await undone(mergeId)
    const endAt = new Date(Date.now() - 2 * DAYS_PER_WEEK * MS_PER_DAY)
    const startAt = new Date(endAt.getTime() - DURATION_MIN * MS_PER_MINUTE)
    await db
      .update(events)
      .set({ startAt, endAt })
      .where(inArray(events.id, [checkedIn!, neighbour!]))
    await db.insert(calendarPrefs).values({ userId: OWNER, ttlDays: DAYS_PER_WEEK })
    onTestFinished(async () => {
      await db.delete(calendarPrefs).where(eq(calendarPrefs.userId, OWNER))
    })
    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)

    expect(await deleteExpiredEvents()).toEqual({ data: { deleted: 1 } })

    const left = await idsOf(pull)
    expect(left).toContain(checkedIn)
    expect(left).not.toContain(neighbour)
  })

  it('turns them off on Undo for a session edited while merged, its edit and stamp kept', async () => {
    const { push, pull } = await seedFlagged(BOTH, NEITHER)
    const [edited] = await idsOf(pull)
    const { mergeId } = await merged([push, pull])
    await editAlone(edited!, { title: 'Pull heavy' })
    const [whileMerged] = await db.select().from(events).where(eq(events.id, edited!))
    expect(whileMerged).toMatchObject(BOTH)

    await undone(mergeId)

    const [after] = await db.select().from(events).where(eq(events.id, edited!))
    expect(after).toEqual({ ...whileMerged!, ...NEITHER, seriesId: pull })
  })

  it('never writes another person’s session, in the merge or its Undo', async () => {
    const { push, pull } = await seedFlagged(BOTH, NEITHER)
    const pullIds = await idsOf(pull)
    const theirSeries = await seedSeries('Row', {
      weekdays: [TUESDAY],
      userId: STRANGER,
      ...NEITHER,
    })
    const [theirs] = await db.select().from(events).where(eq(events.seriesId, theirSeries))
    const theirRow = async (): Promise<unknown> =>
      (await db.select().from(events).where(eq(events.id, theirs!.id)))[0]
    // Rows no app path writes: only the owner's id in each statement can hold them apart.
    await db.update(events).set({ seriesId: pull }).where(eq(events.id, theirs!.id))

    const { id, mergeId } = await merged([push, pull])

    expect(await theirRow()).toEqual({ ...theirs!, seriesId: pull })
    const own = [...pullIds].sort()
    expect((await turnedOn(mergeId)).get(pull)).toEqual({ tracked: own, fixed: own })

    const planted = { ...theirs!, ...BOTH, seriesId: id }
    await db
      .update(events)
      .set({ ...BOTH, seriesId: id })
      .where(eq(events.id, theirs!.id))
    const [record] = await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))
    await db
      .update(seriesMerges)
      .set({
        sources: record!.sources.map((source) => ({
          ...source,
          trackedOn: [...(source.trackedOn ?? []), theirs!.id],
          fixedOn: [...(source.fixedOn ?? []), theirs!.id],
        })),
      })
      .where(eq(seriesMerges.id, mergeId))

    await undone(mergeId)

    // The merged series is gone, and the foreign key with it; nothing else changed.
    expect(await theirRow()).toEqual({ ...planted, seriesId: null })
    expect(await flagsOf(pullIds)).toEqual(all(pullIds, NEITHER))
  })

  it('ends with the flags it began with after two merges undone in reverse', async () => {
    const { push, pull } = await seedFlagged({ tracked: true, fixed: false }, NEITHER)
    const legs = await seedSeries('Legs', { weekdays: [WEDNESDAY], tracked: false, fixed: true })
    const pushIds = await idsOf(push)
    const pullIds = await idsOf(pull)
    const legsIds = await idsOf(legs)
    const ids = [...pushIds, ...pullIds, ...legsIds]
    const before = await allEvents()

    const first = await merged([push, pull], 'Upper')
    const afterFirst = await allEvents()
    const second = await merged([first.id, legs])

    expect(await flagsOf(ids)).toEqual(all(ids, BOTH))
    expect(await turnedOn(first.mergeId)).toEqual(
      new Map([
        [push, { tracked: [], fixed: [] }],
        [pull, { tracked: [...pullIds].sort(), fixed: [] }],
      ]),
    )
    expect(await turnedOn(second.mergeId)).toEqual(
      new Map([
        [first.id, { tracked: [], fixed: [...pushIds, ...pullIds].sort() }],
        [legs, { tracked: [...legsIds].sort(), fixed: [] }],
      ]),
    )

    await undone(second.mergeId)
    expect(await allEvents()).toEqual(afterFirst)
    await undone(first.mergeId)
    expect(await allEvents()).toEqual(before)
  })
})

describe('undoSeriesMergeFor on Postgres (cybond-specs#57)', () => {
  it('restores every source exactly and removes the merged series', async () => {
    const push = await seedSeries('Gym - push', { weekdays: [MONDAY, WEDNESDAY] })
    const pull = await seedSeries('Gym - pull', { weekdays: [TUESDAY] })
    const [, checkedIn] = await eventsOf(pull)
    const pushBefore = await seriesRow(push)
    const pullBefore = await seriesRow(pull)
    const pushEvents = await eventsOf(push)
    const pullEvents = await eventsOf(pull)
    const { id, mergeId } = await merged([push, pull])
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checkedIn!.id,
      seriesId: id,
      occurredAt: checkedIn!.startAt!,
      results: [],
    })

    const result = await undoSeriesMergeFor(OWNER, { mergeId })

    expect(result).toEqual({ data: { seriesIds: [push, pull] } })
    // Every field as it was but the stamp: a restored source gets a fresh one.
    expect(await seriesRow(push)).toEqual({ ...pushBefore!, updatedAt: expect.any(Date) })
    expect(await seriesRow(pull)).toEqual({ ...pullBefore!, updatedAt: expect.any(Date) })
    expect(await seriesRow(id)).toBeUndefined()
    expect(await eventsOf(push)).toEqual(pushEvents)
    expect(await eventsOf(pull)).toEqual(pullEvents)
    const [checkIn] = await db
      .select({ seriesId: checkIns.seriesId })
      .from(checkIns)
      .where(eq(checkIns.eventId, checkedIn!.id))
    expect(checkIn!.seriesId).toBe(pull)
    expect(await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))).toEqual([])
    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({ error: 'Not found' })
  })

  it('stays open after a rename and closes once the merged series is edited', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const first = await merged([push, pull])
    await updateSeriesFor(OWNER, { id: first.id, title: 'Training' })

    expect(await undoSeriesMergeFor(OWNER, { mergeId: first.mergeId })).toEqual({
      data: { seriesIds: [push, pull] },
    })

    const second = await merged([push, pull])
    await updateSeriesFor(OWNER, { id: second.id, durationMin: LONGER_MIN })

    expect(await undoSeriesMergeFor(OWNER, { mergeId: second.mergeId })).toEqual({
      error:
        'This merge can no longer be undone: you changed the merged series, or a check-in changed its plan.',
    })
    expect((await seriesRow(push))!.mergedIntoId).toBe(second.id)
  })

  it('carries the goal links the merged series gained back to every source, and drops lost ones', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const [strength, mobility, cardio] = await db
      .insert(goals)
      .values(
        ['Strength', 'Mobility', 'Cardio'].map((title) => ({
          userId: OWNER,
          title,
          kind: 'ongoing' as const,
          startedOn: '2026-01-01',
        })),
      )
      .returning({ id: goals.id })
    const [strangerGoal] = await db
      .insert(goals)
      .values({ userId: STRANGER, title: 'Theirs', kind: 'ongoing', startedOn: '2026-01-01' })
      .returning({ id: goals.id })
    await db.insert(goalSeriesLinks).values([
      { goalId: strength!.id, userId: OWNER, seriesId: push },
      { goalId: mobility!.id, userId: OWNER, seriesId: pull },
    ])
    const { id, mergeId } = await merged([push, pull])
    // After the merge: Mobility unlinked from the merged series, Cardio linked to it.
    await db
      .delete(goalSeriesLinks)
      .where(and(eq(goalSeriesLinks.goalId, mobility!.id), eq(goalSeriesLinks.seriesId, id)))
    await db.insert(goalSeriesLinks).values({ goalId: cardio!.id, userId: OWNER, seriesId: id })

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')

    const links = await db
      .select({ goalId: goalSeriesLinks.goalId, seriesId: goalSeriesLinks.seriesId })
      .from(goalSeriesLinks)
      .where(eq(goalSeriesLinks.userId, OWNER))
    const linked = (seriesId: string): string[] =>
      links
        .filter((link) => link.seriesId === seriesId)
        .map((link) => link.goalId)
        .sort()
    expect(linked(push)).toEqual([strength!.id, cardio!.id].sort())
    expect(linked(pull)).toEqual([cardio!.id])
    expect(linked(id)).toEqual([])
    expect(strangerGoal).toBeDefined()
    expect(
      await db.select().from(goalSeriesLinks).where(eq(goalSeriesLinks.userId, STRANGER)),
    ).toEqual([])
  })

  it("answers Not found for another person's merge", async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const { id, mergeId } = await merged([push, pull])

    expect(await undoSeriesMergeFor(STRANGER, { mergeId })).toEqual({ error: 'Not found' })
    expect((await seriesRow(push))!.mergedIntoId).toBe(id)
  })
})

describe('the measure a merge keeps for each goal on Postgres (cybond-specs#57)', () => {
  // Chosen ids, so neither an index's order nor the table's own happens to be the week's.
  const LOW = '57100000-0000-4000-8000-000000000001'
  const MIDDLE = '57100000-0000-4000-8000-000000000002'
  const HIGH = '57100000-0000-4000-8000-000000000003'
  const LOW_GOAL = '57200000-0000-4000-8000-000000000001'
  const HIGH_GOAL = '57200000-0000-4000-8000-000000000002'

  /** A series under `id`, with the events its create made. */
  async function seedSeriesAs(id: string, title: string, weekday: number): Promise<string> {
    const made = await seedSeries(title, { weekdays: [weekday] })
    await db.insert(eventSeries).values({ ...(await seriesRow(made))!, id })
    await db.update(events).set({ seriesId: id }).where(eq(events.seriesId, made))
    await db.delete(eventSeries).where(eq(eventSeries.id, made))
    return id
  }

  /** Push on Monday, Pull on Tuesday and Legs on Friday: that is their week order. */
  async function seedWeek(
    ids: readonly [string, string, string] = [HIGH, MIDDLE, LOW],
  ): Promise<{ push: string; pull: string; legs: string }> {
    return {
      push: await seedSeriesAs(ids[0], 'Push day', MONDAY),
      pull: await seedSeriesAs(ids[1], 'Pull day', TUESDAY),
      legs: await seedSeriesAs(ids[2], 'Leg day', FRIDAY),
    }
  }

  async function seedGoal(
    title: string,
    { userId = OWNER, id }: { readonly userId?: string; readonly id?: string } = {},
  ): Promise<string> {
    const [goal] = await db
      .insert(goals)
      .values({ id, userId, title, kind: 'ongoing', startedOn: '2026-01-01' })
      .returning({ id: goals.id })
    return goal!.id
  }

  async function seedMeasure(name: string, userId = OWNER): Promise<string> {
    const [measure] = await db
      .insert(measures)
      .values({ userId, name, dimension: 'count' })
      .returning({ id: measures.id })
    return measure!.id
  }

  /** Links one series at a time, so the rows lie in the table in the order given. */
  async function link(
    goalId: string,
    links: readonly (readonly [seriesId: string, promptMeasureId: string | null])[],
    userId = OWNER,
  ): Promise<void> {
    for (const [seriesId, promptMeasureId] of links) {
      await db.insert(goalSeriesLinks).values({ goalId, userId, seriesId, promptMeasureId })
    }
  }

  interface StoredLink {
    readonly goal: string
    readonly measure: string | null
  }

  /** The series' links, whoever owns them, by goal title then goal id. */
  async function storedLinks(seriesId: string): Promise<StoredLink[]> {
    return db
      .select({ goal: goals.title, measure: measures.name })
      .from(goalSeriesLinks)
      .innerJoin(goals, eq(goals.id, goalSeriesLinks.goalId))
      .leftJoin(measures, eq(measures.id, goalSeriesLinks.promptMeasureId))
      .where(eq(goalSeriesLinks.seriesId, seriesId))
      .orderBy(asc(goals.title), asc(goals.id))
  }

  /** What the preview says it keeps, then what the merge of the same series stored. */
  async function previewedAndStored(seriesIds: string[]): Promise<{
    previewed: unknown
    stored: StoredLink[]
  }> {
    const preview = await previewSeriesMergeFor(OWNER, { seriesIds })
    if (!('data' in preview)) throw new Error('the preview was refused')
    const { id } = await merged(seriesIds)
    return { previewed: preview.data.keptMeasures, stored: await storedLinks(id) }
  }

  it.each([
    {
      arrangement: 'linked last, with the highest id',
      ids: [HIGH, MIDDLE, LOW] as const,
      linkOrder: ['legs', 'pull', 'push'] as const,
    },
    {
      arrangement: 'linked last, with the lowest id',
      ids: [LOW, MIDDLE, HIGH] as const,
      linkOrder: ['pull', 'legs', 'push'] as const,
    },
    {
      arrangement: 'linked first, with the highest id',
      ids: [HIGH, LOW, MIDDLE] as const,
      linkOrder: ['push', 'legs', 'pull'] as const,
    },
  ])(
    'stores the measure of the first series in the week when it was $arrangement',
    async ({ ids, linkOrder }) => {
      const week = await seedWeek(ids)
      const strength = await seedGoal('Strength')
      // By name, the first series' measure is neither the first nor the last.
      const asked = {
        push: await seedMeasure('Push reps'),
        pull: await seedMeasure('Chin-ups'),
        legs: await seedMeasure('Squat reps'),
      }
      await link(
        strength,
        linkOrder.map((day) => [week[day], asked[day]] as const),
      )

      const stored: StoredLink[][] = []
      for (const sent of [
        [week.push, week.pull, week.legs],
        [week.legs, week.push, week.pull],
      ]) {
        const { id, mergeId } = await merged(sent)
        stored.push(await storedLinks(id))
        expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')
      }

      const kept = [{ goal: 'Strength', measure: 'Push reps' }]
      expect(stored).toEqual([kept, kept])
    },
  )

  it('stores a later series’ measure when an earlier one is linked with none', async () => {
    // Lowest id and linked first: the link with no measure is the first one read.
    const { push, pull, legs } = await seedWeek([LOW, HIGH, MIDDLE])
    const strength = await seedGoal('Strength')
    const chinUps = await seedMeasure('Chin-ups')
    const squats = await seedMeasure('Squat reps')
    await link(strength, [
      [push, null],
      [legs, squats],
      [pull, chinUps],
    ])

    const { id } = await merged([push, pull, legs])

    expect(await storedLinks(id)).toEqual([{ goal: 'Strength', measure: 'Chin-ups' }])
  })

  it('links the merged series with no measure when no series has one', async () => {
    const { push, pull, legs } = await seedWeek()
    const strength = await seedGoal('Strength')
    await link(strength, [
      [legs, null],
      [pull, null],
      [push, null],
    ])

    const { id } = await merged([push, pull, legs])

    expect(await storedLinks(id)).toEqual([{ goal: 'Strength', measure: null }])
  })

  it('previews, goal by goal, the measure the merge then stores, and the series it is from', async () => {
    const { push, pull, legs } = await seedWeek()
    const strength = await seedGoal('Strength')
    const mobility = await seedGoal('Mobility')
    const chinUps = await seedMeasure('Chin-ups')
    const squats = await seedMeasure('Squat reps')
    const stretch = await seedMeasure('Stretches')
    const hips = await seedMeasure('Hip circles')
    await link(strength, [
      [legs, squats],
      [push, null],
      [pull, chinUps],
    ])
    await link(mobility, [
      [legs, hips],
      [pull, null],
      [push, stretch],
    ])

    const { previewed, stored } = await previewedAndStored([legs, push, pull])

    expect(previewed).toEqual([
      { goal: 'Mobility', measure: 'Stretches', from: '“Push day”' },
      { goal: 'Strength', measure: 'Chin-ups', from: '“Pull day”' },
    ])
    expect(stored).toEqual(
      (previewed as StoredLink[]).map(({ goal, measure }) => ({ goal, measure })),
    )
  })

  it('previews two goals of one title in the order of their ids', async () => {
    const { push, pull } = await seedWeek()
    const later = await seedGoal('Strength', { id: HIGH_GOAL })
    const earlier = await seedGoal('Strength', { id: LOW_GOAL })
    const [pushReps, chinUps, dips, rows] = [
      await seedMeasure('Push reps'),
      await seedMeasure('Chin-ups'),
      await seedMeasure('Dips'),
      await seedMeasure('Rows'),
    ]
    await link(later, [
      [pull, chinUps],
      [push, dips],
    ])
    await link(earlier, [
      [pull, rows],
      [push, pushReps],
    ])

    const { previewed, stored } = await previewedAndStored([push, pull])

    expect(previewed).toEqual([
      { goal: 'Strength', measure: 'Push reps', from: '“Push day”' },
      { goal: 'Strength', measure: 'Dips', from: '“Push day”' },
    ])
    expect(stored).toEqual(
      (previewed as StoredLink[]).map(({ goal, measure }) => ({ goal, measure })),
    )
  })

  it('previews nothing for a goal whose series ask for one measure, or for none', async () => {
    const { push, pull, legs } = await seedWeek()
    const same = await seedGoal('All the same')
    const none = await seedGoal('None asked')
    const one = await seedGoal('Only one asks')
    const alone = await seedGoal('Only one linked')
    const squats = await seedMeasure('Squat reps')
    await link(same, [
      [legs, squats],
      [pull, squats],
      [push, squats],
    ])
    await link(none, [
      [legs, null],
      [push, null],
    ])
    await link(one, [
      [push, null],
      [pull, null],
      [legs, squats],
    ])
    await link(alone, [[pull, squats]])

    const { previewed, stored } = await previewedAndStored([push, pull, legs])

    expect(previewed).toEqual([])
    expect(stored).toEqual([
      { goal: 'All the same', measure: 'Squat reps' },
      { goal: 'None asked', measure: null },
      { goal: 'Only one asks', measure: 'Squat reps' },
      { goal: 'Only one linked', measure: 'Squat reps' },
    ])
  })

  // Check-ins skip an archived goal, but it can come back.
  it('leaves an archived goal out of the preview, and still links it as any other', async () => {
    const { push, pull } = await seedWeek()
    const strength = await seedGoal('Strength')
    const mobility = await seedGoal('Mobility')
    const pushReps = await seedMeasure('Push reps')
    const chinUps = await seedMeasure('Chin-ups')
    for (const goalId of [strength, mobility]) {
      await link(goalId, [
        [pull, chinUps],
        [push, pushReps],
      ])
    }
    await db.update(goals).set({ archivedAt: new Date() }).where(eq(goals.id, mobility))

    const { previewed, stored } = await previewedAndStored([push, pull])

    expect(previewed).toEqual([{ goal: 'Strength', measure: 'Push reps', from: '“Push day”' }])
    expect(stored).toEqual([
      { goal: 'Mobility', measure: 'Push reps' },
      { goal: 'Strength', measure: 'Push reps' },
    ])
  })

  it('leaves every series’ own link and measure as it was after Undo', async () => {
    const { push, pull, legs } = await seedWeek()
    const strength = await seedGoal('Strength')
    const chinUps = await seedMeasure('Chin-ups')
    const squats = await seedMeasure('Squat reps')
    await link(strength, [
      [legs, squats],
      [pull, chinUps],
      [push, null],
    ])
    const links = async (): Promise<(typeof goalSeriesLinks.$inferSelect)[]> =>
      db
        .select()
        .from(goalSeriesLinks)
        .where(eq(goalSeriesLinks.userId, OWNER))
        .orderBy(asc(goalSeriesLinks.seriesId))
    const before = await links()
    const { id, mergeId } = await merged([push, pull, legs])
    expect(await storedLinks(id)).toHaveLength(1)

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')

    expect(before).toHaveLength(3)
    expect(await links()).toEqual(before)
  })

  // A link names its own owner, and neither its series nor its measure is held
  // to that owner by the schema, so both rows below can exist.
  it('neither previews nor stores another person’s goal linked to these series', async () => {
    const { push, pull } = await seedWeek()
    const mine = await seedGoal('Strength')
    const theirs = await seedGoal('Their goal', { userId: STRANGER })
    await link(mine, [
      [pull, await seedMeasure('Chin-ups')],
      [push, await seedMeasure('Push reps')],
    ])
    await link(
      theirs,
      [
        [pull, await seedMeasure('Their laps', STRANGER)],
        [push, await seedMeasure('Their steps', STRANGER)],
      ],
      STRANGER,
    )

    const { previewed, stored } = await previewedAndStored([push, pull])

    expect(previewed).toEqual([{ goal: 'Strength', measure: 'Push reps', from: '“Push day”' }])
    expect(stored).toEqual([{ goal: 'Strength', measure: 'Push reps' }])
  })

  it('counts another person’s measure on a link as none, in the preview and the write', async () => {
    const { push, pull, legs } = await seedWeek()
    const strength = await seedGoal('Strength')
    const mobility = await seedGoal('Mobility')
    const theirs = await seedMeasure('Their steps', STRANGER)
    const chinUps = await seedMeasure('Chin-ups')
    const squats = await seedMeasure('Squat reps')
    await link(strength, [
      [push, theirs],
      [legs, squats],
      [pull, chinUps],
    ])
    await link(mobility, [
      [push, theirs],
      [pull, chinUps],
    ])

    const { previewed, stored } = await previewedAndStored([push, pull, legs])

    expect(previewed).toEqual([{ goal: 'Strength', measure: 'Chin-ups', from: '“Pull day”' }])
    expect(stored).toEqual([
      { goal: 'Mobility', measure: 'Chin-ups' },
      { goal: 'Strength', measure: 'Chin-ups' },
    ])
  })
})

describe('unlinking a merged series from a goal on Postgres (cybond-specs#57)', () => {
  it('removes the links of every series merged into it, and the owner’s only', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const [strength] = await db
      .insert(goals)
      .values({ userId: OWNER, title: 'Strength', kind: 'ongoing', startedOn: '2026-01-01' })
      .returning({ id: goals.id })
    await db.insert(goalSeriesLinks).values([
      { goalId: strength!.id, userId: OWNER, seriesId: push },
      { goalId: strength!.id, userId: OWNER, seriesId: pull },
    ])
    const { id, mergeId } = await merged([push, pull])
    const linksOf = async (): Promise<string[]> =>
      (
        await db
          .select({ seriesId: goalSeriesLinks.seriesId })
          .from(goalSeriesLinks)
          .where(eq(goalSeriesLinks.goalId, strength!.id))
      )
        .map((link) => link.seriesId)
        .sort()
    expect(await linksOf()).toEqual([push, pull, id].sort())

    vi.mocked(auth).mockResolvedValue({ user: { id: STRANGER } } as never)
    expect(await unlinkSeries({ goalId: strength!.id, seriesId: id })).toEqual({
      error: 'Link not found',
    })
    expect(await linksOf()).toEqual([push, pull, id].sort())

    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
    expect(await unlinkSeries({ goalId: strength!.id, seriesId: id })).toEqual({
      data: { goalId: strength!.id, seriesId: id },
    })
    expect(await linksOf()).toEqual([])

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({
      data: { seriesIds: [push, pull] },
    })
    expect(await linksOf()).toEqual([])
  })
})

describe('a merged-away series on Postgres (cybond-specs#57)', () => {
  it('refuses every series write, in the app and through MCP, and changes nothing', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const [done] = await eventsOf(push)
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))
    await merged([push, pull])
    const before = await seriesRow(push)
    const eventsBefore = await eventsOf(push)

    for (const write of [
      () => updateSeriesFor(OWNER, { id: push, title: 'Renamed' }),
      () => updateSeriesFor(OWNER, { id: push, durationMin: LONGER_MIN }),
      () => deleteSeriesFor(OWNER, { id: push, mode: 'keep' }),
      () => deleteSeriesFor(OWNER, { id: push, mode: 'deleteFuture' }),
      () => deleteSeriesFor(OWNER, { id: push, mode: 'deleteFuture' }, { unlessFixed: true }),
      () => updateSeriesOccurrencesFor(OWNER, { eventId: done!.id, fields: { title: 'Renamed' } }),
      () => updateSeriesDayFor(OWNER, { eventId: done!.id, title: 'Renamed' }),
    ]) {
      expect(await write()).toEqual({ error: SERIES_MERGED })
    }
    expect(await seriesRow(push)).toEqual(before)
    expect(await eventsOf(push)).toEqual(eventsBefore)
    // Another person's series id answers Not found, as before.
    expect(await deleteSeriesFor(STRANGER, { id: push, mode: 'keep' })).toEqual({
      error: 'Not found',
    })
  })

  it('keeps a done or checked-in source event the only one on its day through a rebuild', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const [done] = await eventsOf(push)
    const [, checkedIn] = await eventsOf(pull)
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checkedIn!.id,
      seriesId: pull,
      occurredAt: checkedIn!.startAt!,
      results: [],
    })
    const { id } = await merged([push, pull])
    const staying = [done!, checkedIn!]

    // A rule edit rebuilds every upcoming row of the merged series from its
    // rule, at the same times; the sweep runs after it.
    expect(await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })).toHaveProperty('data')
    expect(
      await updateSeriesFor(OWNER, { id, weekdays: [MONDAY, TUESDAY, FRIDAY] }),
    ).toHaveProperty('data')
    await generateEvents(OWNER)

    expect((await eventsOf(id)).length).toBeGreaterThan(0)
    const family = [...(await eventsOf(id)), ...(await eventsOf(push)), ...(await eventsOf(pull))]
    for (const row of staying) {
      const sameInstant = family.filter(
        (event) => event.startAt!.getTime() === row.startAt!.getTime(),
      )
      expect(sameInstant.map((event) => event.id)).toEqual([row.id])
    }
  })
})

describe('reads of a merged series on Postgres (cybond-specs#57)', () => {
  it('show only the merged series, with every merged-away series rolled up into it at any depth', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const legs = await seedSeries('Legs', { weekdays: [FRIDAY] })
    const doneAt = new Date(Date.now() - 2 * DAYS_PER_WEEK * MS_PER_DAY)
    const [done] = await db
      .insert(events)
      .values({
        userId: OWNER,
        seriesId: push,
        title: 'Push',
        startAt: doneAt,
        endAt: new Date(doneAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
        status: 'completed',
      })
      .returning({ id: events.id })
    const stranger = await seedSeries('Push', { weekdays: [MONDAY], userId: STRANGER })
    const first = await merged([push, pull], 'Upper')
    const second = await merged([first.id, legs], 'Gym')
    const upcoming = await eventsOf(second.id)
    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
    const now = new Date()

    const table = await getEventTable({ ...DEFAULT_EVENTS_VIEW, past: true }, now, 'UTC')
    const series = await getSeriesEvents(
      { seriesId: second.id, upcoming: SERIES_EVENTS_FIRST, past: SERIES_EVENTS_FIRST },
      now,
    )

    expect(
      table.recurring.entries.map((entry) => entry.kind === 'series' && entry.series.id),
    ).toEqual([second.id])
    expect(table.recurring.count).toBe(1)
    expect(table.past.entries).toEqual([])
    expect(table.past.count).toBe(0)
    expect(table.weekCounts).toEqual([expect.objectContaining({ seriesId: second.id, count: 1 })])
    expect(series?.past.events.map((event) => event.id)).toEqual([done!.id])
    expect(series?.past.count).toBe(1)
    expect(series?.upcoming.count).toBe(upcoming.length)
    // Another person's series is no part of the family, nor its events.
    expect((await seriesRow(stranger))!.mergedIntoId).toBeNull()
  })

  it('count every event of the family for MCP, and its next start, at any depth', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const legs = await seedSeries('Legs', { weekdays: [FRIDAY] })
    // The earliest upcoming event of all, done, stays on its source.
    const [done] = (await Promise.all([push, pull, legs].map(eventsOf)))
      .flat()
      .sort((a, b) => a.startAt!.getTime() - b.startAt!.getTime())
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))
    await seedPast(pull, 'Pull')
    await seedSeries('Push', { weekdays: [MONDAY], userId: STRANGER })
    const first = await merged([push, pull], 'Upper')
    const second = await merged([first.id, legs], 'Gym')
    const family = [
      ...(await eventsOf(second.id)),
      ...(await eventsOf(first.id)),
      ...(await eventsOf(push)),
      ...(await eventsOf(pull)),
      ...(await eventsOf(legs)),
    ]
    const now = Date.now()
    const next = Math.min(
      ...family.map((row) => row.startAt!.getTime()).filter((start) => start >= now),
    )

    const listed = await listSeriesFor(OWNER, {})

    expect(listed).toEqual({
      data: expect.objectContaining({
        series: [
          expect.objectContaining({
            id: second.id,
            occurrenceCount: family.length,
            nextOccurrence: new Date(next).toISOString(),
            mergedFrom: [first.id, legs]
              .sort()
              .map((sourceId) => ({ id: sourceId, name: expect.any(String) })),
          }),
        ],
      }),
    })
    expect(next).toBe(done!.startAt!.getTime())
  })
})
