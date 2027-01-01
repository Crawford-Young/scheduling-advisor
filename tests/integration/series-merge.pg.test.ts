import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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

import { and, asc, eq, gt, inArray } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  goals,
  friendships,
  goalSeriesLinks,
  googleEventLinks,
  googleImportCalendars,
  seriesMergeEvents,
  seriesMerges,
  users,
} from '@/db/schema'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { SERIES_MERGED } from '@/lib/refusals'
import { VISIBILITY_STRICTNESS } from '@/lib/series-merge'
import { unlinkSeries } from '@/server/actions/goal-links'
import { saveDayCheckInFor } from '@/server/core/check-ins'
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
const SUNDAY = 0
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
  /** Empty for a series that runs every day. */
  readonly weekdays: number[]
  readonly hour?: number
  readonly durationMin?: number
  readonly userId?: string
  readonly fixed?: boolean
  readonly sharing?: SeedSharing
  /** The series' zone, `ZONE` unless given. */
  readonly timeZone?: string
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

afterEach(() => {
  vi.useRealTimers()
})

beforeEach(async () => {
  for (const userId of [OWNER, STRANGER]) {
    await db.delete(googleEventLinks).where(eq(googleEventLinks.userId, userId))
    await db.delete(checkIns).where(eq(checkIns.userId, userId))
    await db.delete(goals).where(eq(goals.userId, userId))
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
    ...(options.weekdays.length === 0
      ? { freq: 'daily' as const }
      : { freq: 'weekly' as const, weekdays: options.weekdays }),
    startMinutes: (options.hour ?? START_HOUR) * MINUTES_PER_HOUR,
    durationMin: options.durationMin ?? DURATION_MIN,
    timeZone: options.timeZone ?? ZONE,
    fixed: options.fixed ?? false,
    ...(options.sharing && {
      ...options.sharing,
      location: 'North hall',
      description: 'Bring a towel',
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
        baseTitle: 'Gym - push',
        days: [
          {
            weekday: MONDAY,
            sourceId: push,
            sourceTitle: 'Gym - push',
            title: 'Gym - push',
            startMinutes: START_HOUR * MINUTES_PER_HOUR,
            durationMin: DURATION_MIN,
            description: null,
          },
          {
            weekday: TUESDAY,
            sourceId: pull,
            sourceTitle: 'Gym - pull',
            title: 'Gym - pull',
            startMinutes: LATER_HOUR * MINUTES_PER_HOUR,
            durationMin: DURATION_MIN,
            description: null,
          },
          {
            weekday: WEDNESDAY,
            sourceId: push,
            sourceTitle: 'Gym - push',
            title: 'Gym - push',
            startMinutes: START_HOUR * MINUTES_PER_HOUR,
            durationMin: DURATION_MIN,
            description: null,
          },
        ],
        moving: pushRows.length + pullRows.length,
        fixedMoving: pushRows.length,
        notices: [],
        refusals: [],
        sharing: {
          visibility: 'private',
          locationVisible: false,
          descriptionVisible: false,
          mixed: false,
        },
      },
    })
  })

  it('merges a series that has not started yet, with no session before its start', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const later = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY], anchorStartAt: later })

    const preview = await previewSeriesMergeFor(OWNER, { seriesIds: [push, pull] })
    const merge = await mergeSeriesFor(OWNER, { seriesIds: [push, pull], title: 'Gym' })

    expect(preview).toMatchObject({ data: { refusals: [] } })
    const into = (await seriesRow(pull))!.mergedIntoId!
    expect(merge).toHaveProperty('data.seriesId', into)
    const pulls = (await eventsOf(into)).filter((row) => row.title === 'Pull')
    expect(pulls.length).toBeGreaterThan(0)
    expect(pulls.every((row) => row.startAt! >= later)).toBe(true)
  })

  it('says why two series that start together cannot merge, one from Google Calendar too', async () => {
    const push = await seedSeries('Push', { weekdays: [SUNDAY, MONDAY] })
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
        refusals: ['“Push” and “Pull” both start at the same time on Monday.'],
      },
    })
    expect(merge).toEqual({
      error: '“Push” and “Pull” both start at the same time on Monday.',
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

  it('takes a series that runs every day as all seven weekdays, and Undo gives it back', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const daily = await seedSeries('Stretch', { weekdays: [], hour: START_HOUR + 3 })
    const [pushBefore, dailyBefore] = [await eventsOf(push), await eventsOf(daily)]
    const ruleBefore = await seriesRow(daily)
    expect(ruleBefore).toMatchObject({ freq: 'daily', weekdays: null })

    const { id, mergeId } = await merged([push, daily])

    expect(await seriesRow(id)).toMatchObject({
      freq: 'weekly',
      weekdays: [0, 1, 2, 3, 4, 5, 6],
    })
    const idsOf = (rows: readonly EventRow[]): string[] => rows.map((row) => row.id).sort()
    expect(idsOf(await eventsOf(id))).toEqual(idsOf([...pushBefore, ...dailyBefore]))
    expect(await generateEvents(OWNER)).toBe(0)

    await undone(mergeId)
    expect(await eventsOf(push)).toEqual(pushBefore)
    expect(await eventsOf(daily)).toEqual(dailyBefore)
    expect(await seriesRow(daily)).toMatchObject({
      freq: 'daily',
      weekdays: null,
      until: null,
      mergedIntoId: null,
    })
    expect(await generateEvents(OWNER)).toBe(0)
  })
})

// A time two series share on a weekday gets a number of its own there, and
// keeps the merged series' own on the other days: the weekday is the series' own.
describe.each([
  { timeZone: ZONE, hour: 0 },
  { timeZone: ZONE, hour: 22 },
  { timeZone: 'Asia/Calcutta', hour: 0 },
])('numbering moved sessions in $timeZone at $hour:00', ({ timeZone, hour }) => {
  it('goes by the weekday there, across a clock change', async () => {
    // Berlin's clocks go forward on 2027-03-28.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-03-15T12:00:00.000Z') })
    const push = await seedSeries('Push', { weekdays: [MONDAY], hour, timeZone })
    const pull = await seedSeries('Pull', {
      weekdays: [MONDAY, TUESDAY],
      hour: hour + 1,
      timeZone,
      durationMin: LONGER_MIN,
    })
    // A create stores a zone's current name, so an older one is set on the rows.
    await db
      .update(eventSeries)
      .set({ timeZone })
      .where(inArray(eventSeries.id, [push, pull]))

    const { id } = await merged([push, pull])

    const rows = await db
      .select({ startAt: events.startAt, title: events.title, slot: events.seriesSlot })
      .from(events)
      .where(and(eq(events.userId, OWNER), eq(events.seriesId, id)))
    const weekdayThere = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' })
    const numbers = new Set(
      rows.map((row) => `${row.title} ${weekdayThere.format(row.startAt!)} ${row.slot}`),
    )
    expect(numbers).toEqual(new Set(['Push Mon 0', 'Pull Mon 1', 'Pull Tue 0']))
    expect(rows.some((row) => row.startAt! > new Date('2027-03-29T00:00:00.000Z'))).toBe(true)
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

/** Generation on a visit some weeks later: the sessions it adds past the series' mark. */
async function madeLater(seriesId: string): Promise<EventRow[]> {
  const before = new Set((await eventsOf(seriesId)).map((row) => row.id))
  const later = Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY
  vi.useFakeTimers({ toFake: ['Date'], now: later })
  await generateEvents(OWNER)
  return (await eventsOf(seriesId)).filter((row) => !before.has(row.id))
}

/** An "All in series" visibility change through one of the series' rows. */
async function setAllVisibility(
  seriesId: string,
  visibility: SeedSharing['visibility'],
): Promise<void> {
  const [row] = await eventsOf(seriesId)
  expect(
    await updateSeriesOccurrencesFor(OWNER, {
      eventId: row!.id,
      fields: { visibility },
      upcomingSharing: 'share',
    }),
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
    const made = await madeLater(id)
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
    const made = await madeLater(id)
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
    const made = await madeLater(id)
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
      error: 'This merge can no longer be undone: the merged series was changed since.',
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

// cybond-specs#58: a weekday two series share becomes two times of the merged one.
describe('merging series that share a weekday on Postgres (cybond-specs#58)', () => {
  /** Every event of the series: its id, start, title and slot, in start order. */
  async function slotsOf(seriesId: string): Promise<string[]> {
    const rows = await db
      .select({
        id: events.id,
        startAt: events.startAt,
        title: events.title,
        slot: events.seriesSlot,
      })
      .from(events)
      .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
      .orderBy(asc(events.startAt), asc(events.id))
    return rows.map((row) => `${row.id} ${row.startAt!.toISOString()} ${row.title} #${row.slot}`)
  }

  /** The same rows by weekday, title and slot, each once. */
  async function weekOf(seriesId: string): Promise<string[]> {
    const rows = await db
      .select({ startAt: events.startAt, title: events.title, slot: events.seriesSlot })
      .from(events)
      .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    return [
      ...new Set(rows.map((row) => `${row.startAt!.getUTCDay()} ${row.title} #${row.slot}`)),
    ].sort()
  }

  const seedShared = async (): Promise<{ push: string; pull: string }> => ({
    push: await seedSeries('Push', { weekdays: [MONDAY] }),
    pull: await seedSeries('Pull', { weekdays: [MONDAY, TUESDAY], hour: LATER_HOUR }),
  })

  it('makes the second one an extra time, and a sweep and a rebuild add no twin', async () => {
    const { push, pull } = await seedShared()
    const before = (await eventsOf(push)).length + (await eventsOf(pull)).length

    const { id } = await merged([pull, push])

    const week = [`${MONDAY} Pull #1`, `${MONDAY} Push #0`, `${TUESDAY} Pull #0`]
    expect(await weekOf(id)).toEqual(week)
    expect((await seriesRow(id))!.slots).toEqual([
      {
        slot: 1,
        startMinutes: LATER_HOUR * MINUTES_PER_HOUR,
        durationMin: DURATION_MIN,
        title: 'Pull',
        weekdays: [MONDAY],
      },
    ])
    await generateEvents(OWNER)
    expect(await eventsOf(id)).toHaveLength(before)
    // The merged series' own rule makes the same week again.
    expect(await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })).toHaveProperty('data')
    expect(await weekOf(id)).toEqual(week)
    expect(await eventsOf(id)).toHaveLength(before)
  })

  it('gives every event its own slot back on Undo, and the sources as they were', async () => {
    const { push, pull } = await seedShared()
    const before = {
      push: await slotsOf(push),
      pull: await slotsOf(pull),
      slots: (await seriesRow(pull))!.slots,
    }
    const { id, mergeId } = await merged([push, pull])
    // One done since: it still goes back to its own series, at its own time.
    const [done] = (await eventsOf(id)).filter((row) => row.title === 'Pull')
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')

    expect(await slotsOf(push)).toEqual(before.push)
    expect(await slotsOf(pull)).toEqual(before.pull)
    expect((await seriesRow(pull))!.slots).toEqual(before.slots)
    await generateEvents(OWNER)
    expect(await slotsOf(pull)).toEqual(before.pull)
  })

  it('merges a series that has extra times, and never takes a kept number for a new one', async () => {
    const { push, pull } = await seedShared()
    const noon = { startMinutes: 12 * MINUTES_PER_HOUR, durationMin: DURATION_MIN }
    const evening = { startMinutes: 21 * MINUTES_PER_HOUR, durationMin: DURATION_MIN }
    const atNoon = [{ slot: 1, ...noon, title: 'Noon' }]
    await updateSeriesFor(OWNER, { id: push, slots: atNoon, expectedSlots: [] })
    // A fixed event of a time since removed keeps its number, 1.
    const [kept] = (await eventsOf(push)).filter((row) => row.title === 'Noon')
    await db.update(events).set({ fixed: true }).where(eq(events.id, kept!.id))
    await updateSeriesFor(OWNER, {
      id: push,
      slots: [{ slot: 2, ...evening, title: 'Evening' }],
      expectedSlots: atNoon,
    })
    const before = { push: await slotsOf(push), pull: await slotsOf(pull) }

    const { id, mergeId } = await merged([push, pull])

    expect(await weekOf(id)).toEqual([
      `${MONDAY} Evening #3`,
      `${MONDAY} Noon #1`,
      `${MONDAY} Pull #4`,
      `${MONDAY} Push #0`,
      `${TUESDAY} Pull #0`,
    ])
    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')
    expect(await slotsOf(push)).toEqual(before.push)
    expect(await slotsOf(pull)).toEqual(before.pull)
  })

  it('catches an extra time up at its own number', async () => {
    const { push, pull } = await seedShared()
    const rows = (await eventsOf(pull)).length
    const mark = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
    await db.delete(events).where(and(eq(events.seriesId, pull), gt(events.startAt, mark)))
    await db.update(eventSeries).set({ generatedThrough: mark }).where(eq(eventSeries.id, pull))

    const { id } = await merged([push, pull])

    expect(await weekOf(id)).toEqual([
      `${MONDAY} Pull #1`,
      `${MONDAY} Push #0`,
      `${TUESDAY} Pull #0`,
    ])
    expect((await eventsOf(id)).filter((row) => row.title === 'Pull')).toHaveLength(rows)
  })

  describe('with check-ins on both times of a day', () => {
    const EVENING_HOUR = 21
    const evening = {
      slot: 1,
      startMinutes: EVENING_HOUR * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      title: 'Evening',
    }

    /** Push on Mondays at two times and Pull on Mondays between them, the first of each checked in. */
    async function seedCheckedIn(): Promise<{ push: string; pull: string }> {
      const { push, pull } = await seedShared()
      expect(
        await updateSeriesFor(OWNER, { id: push, slots: [evening], expectedSlots: [] }),
      ).toHaveProperty('data')
      const rows = [...(await eventsOf(push)), ...(await eventsOf(pull))]
      for (const title of ['Push', 'Evening', 'Pull']) {
        await checkIn(rows.find((row) => row.title === title)!.id)
      }
      return { push, pull }
    }

    async function checkIn(eventId: string): Promise<void> {
      const answer = { entries: [{ eventId, answer: 'did' }] }
      expect(await saveDayCheckInFor(OWNER, answer)).not.toHaveProperty('error')
    }

    /** Every session of the owner, whichever series holds it, by its start and title. */
    async function sessions(): Promise<string[]> {
      const rows = await db
        .select({ startAt: events.startAt, title: events.title })
        .from(events)
        .where(eq(events.userId, OWNER))
      return rows.map((row) => `${row.startAt!.toISOString()} ${row.title}`).sort()
    }

    /** Every check-in with the start and title of the session it is on. */
    async function checkedIn(): Promise<string[]> {
      const rows = await db
        .select({
          id: checkIns.id,
          eventId: checkIns.eventId,
          startAt: events.startAt,
          title: events.title,
        })
        .from(checkIns)
        .leftJoin(events, eq(events.id, checkIns.eventId))
        .where(eq(checkIns.userId, OWNER))
      return rows
        .map((row) => `${row.id} ${row.eventId} ${row.startAt?.toISOString()} ${row.title}`)
        .sort()
    }

    it('a merge and an edit of every time drop and double none', async () => {
      const { push, pull } = await seedCheckedIn()
      const before = { sessions: await sessions(), checkedIn: await checkedIn() }
      expect(before.checkedIn).toHaveLength(3)
      expect(new Set(before.sessions).size).toBe(before.sessions.length)

      const { id } = await merged([push, pull])
      await generateEvents(OWNER)
      expect(await sessions()).toEqual(before.sessions)
      expect(await checkedIn()).toEqual(before.checkedIn)

      const { slots } = (await seriesRow(id))!
      expect(slots).toHaveLength(2)
      const longer = slots.map((slot) => ({ ...slot, durationMin: LONGER_MIN }))
      expect(
        await updateSeriesFor(OWNER, {
          id,
          durationMin: LONGER_MIN,
          slots: longer,
          expectedSlots: slots,
        }),
      ).toHaveProperty('data')
      await generateEvents(OWNER)
      expect(await sessions()).toEqual(before.sessions)
      expect(await checkedIn()).toEqual(before.checkedIn)
    })

    it('Undo, and an edit after it, drop and double none, one checked in while merged too', async () => {
      const { push, pull } = await seedCheckedIn()
      const before = {
        sessions: await sessions(),
        push: await slotsOf(push),
        pull: await slotsOf(pull),
      }
      const { id, mergeId } = await merged([push, pull])
      await checkIn((await eventsOf(id)).find((row) => row.title === 'Evening')!.id)
      const answered = await checkedIn()
      expect(answered).toHaveLength(4)

      expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')
      await generateEvents(OWNER)
      expect(await slotsOf(push)).toEqual(before.push)
      expect(await slotsOf(pull)).toEqual(before.pull)
      expect(await checkedIn()).toEqual(answered)

      expect(
        await updateSeriesFor(OWNER, {
          id: push,
          durationMin: LONGER_MIN,
          slots: [{ ...evening, durationMin: LONGER_MIN }],
          expectedSlots: [evening],
        }),
      ).toHaveProperty('data')
      await generateEvents(OWNER)
      expect(await sessions()).toEqual(before.sessions)
      expect(await checkedIn()).toEqual(answered)
    })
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
