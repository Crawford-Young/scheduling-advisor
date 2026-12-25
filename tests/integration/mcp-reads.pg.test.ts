import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

// The MCP reads against a real Postgres (#304, docs/agents/testing-and-qa.md,
// "Postgres integration tests"): every owner condition in src/server/core/
// reads.ts, and in the shared series query the habits read uses, is the one
// thing between the caller and another user's rows. Each case plants another
// user's row where only that condition keeps it out (in the range, matching
// the query, on the person's own event or in the person's own series), then
// reads as the person, through the core and through the tool, and expects
// none of it back. Each case also expects the person's own row, so an empty
// answer cannot pass it.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { db } from '@/db'
import { checkIns, dayRatings, events, eventSeries, users } from '@/db/schema'
import { MAX_PAGE_LIMIT } from '@/server/core/paging'
import { WHOLE_EVENT_ITEM_ID } from '@/lib/day-check-in'
import type { CheckInResults } from '@/lib/schemas/session-plan'
import { zonedWeekBounds } from '@/lib/weekly-fit'
import {
  NOT_FOUND,
  getDayRatingsFor,
  getEventFor,
  getHabitsFor,
  getScheduleFor,
  listSeriesFor,
  searchEventsFor,
} from '@/server/core/reads'
import type { McpActorClaims, McpScope } from '@/server/mcp/actor'
import { createMcpServer } from '@/server/mcp/server'
import { connectTo, type ToolCallReply } from '../mocks/mcp-connection'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '1a000000-0000-4000-8000-00000000001a'
const OTHER = '1b000000-0000-4000-8000-00000000001b'
const EVERY_SCOPE: readonly McpScope[] = ['cybond.read', 'cybond.write', 'cybond.checkins']
/** The person's stored zone, and another one for the other user: a read of the wrong row shows. */
const OWNER_ZONE = 'Europe/Paris'
const OTHER_ZONE = 'Asia/Tokyo'
const DAY = '2027-05-10'
const DAY_START = new Date(`${DAY}T09:00:00Z`)
const DAY_END = new Date(`${DAY}T10:00:00Z`)
/** Text both users' events hold, so only the owner condition tells the hits apart. */
const SHARED_WORD = 'zebrafinch'
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 86_400_000
/** A Wednesday noon UTC: well inside a week, for the case that reads this week's habits. */
const HABITS_REFERENCE_NOW = new Date('2031-06-11T12:00:00.000Z')
/** How far ahead the search cases' upcoming hits are seeded, and the length of `YYYY-MM-DD`. */
const UPCOMING_LEAD_DAYS = 30
const ISO_DATE_LENGTH = 10
const OWNER_RATING = 4
const OTHER_RATING = 1
/** Rows sharing one start in the paging cases, and a page size that splits them. */
const TIED_ROWS = 5
const TIE_PAGE_LIMIT = 2
/** A bound on the pages one paging case follows, so a cursor that never ends fails the case. */
const MAX_PAGES_READ = 20

type EventRow = typeof events.$inferSelect
type NewEvent = Partial<typeof events.$inferInsert>

function actor(): McpActorClaims {
  return {
    userId: OWNER,
    grantId: 'pg-read-grant',
    clientName: 'pg-read-client',
    scopes: EVERY_SCOPE,
    timeZone: OWNER_ZONE,
    planActive: true,
  }
}

/** One `tools/call` through the real server as the person. */
async function call(name: string, args: Record<string, unknown>): Promise<ToolCallReply> {
  const connection = await connectTo(createMcpServer(actor()))
  const reply = await connection.request('tools/call', { name, arguments: args })
  expect(reply.error).toBeUndefined()
  return reply.result as ToolCallReply
}

async function seedEvent(userId: string, values: NewEvent = {}): Promise<EventRow> {
  const [row] = await db
    .insert(events)
    .values({ userId, title: 'Seeded', startAt: DAY_START, endAt: DAY_END, ...values })
    .returning()
  return row!
}

async function seedTrackedSeries(userId: string, title: string): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({ userId, title, freq: 'weekly', startMinutes: 600, durationMin: 60, tracked: true })
    .returning({ id: eventSeries.id })
  return row!.id
}

type NewSeries = Partial<typeof eventSeries.$inferInsert>

/** A weekly series that is not a habit, so the habits cases above never see it. */
async function seedSeries(userId: string, values: NewSeries = {}): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId,
      title: 'Series',
      freq: 'weekly',
      startMinutes: 600,
      durationMin: 60,
      ...values,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

function idsOf(list: unknown): string[] {
  return (list as readonly { readonly id: string }[]).map((item) => item.id)
}

function dataOf<T>(result: { data: T } | { error: unknown }): T {
  if (!('data' in result)) throw new Error(`expected data, got ${JSON.stringify(result.error)}`)
  return result.data
}

beforeAll(async () => {
  await resetDatabase()
  // The other user goes in first: a read that lost its owner condition and
  // takes the first row it finds then answers theirs.
  await db.insert(users).values([
    { id: OTHER, email: 'pg-read-other@example.test', name: 'Other', timezone: OTHER_ZONE },
    { id: OWNER, email: 'pg-read-owner@example.test', name: 'Owner', timezone: OWNER_ZONE },
  ])
})

describe('another user’s rows never reach a read (the owner condition of each query)', () => {
  it('get_schedule answers the person’s events in the range and none of theirs', async () => {
    const mine = await seedEvent(OWNER, { title: 'Mine' })
    const theirs = await seedEvent(OTHER, { title: 'Theirs' })

    const core = dataOf(await getScheduleFor(OWNER, { from: DAY, to: DAY, timeZone: 'UTC' }))
    const tool = await call('get_schedule', { from: DAY, to: DAY, timeZone: 'UTC' })

    expect(idsOf(core.events)).toEqual([mine.id])
    expect(idsOf(tool.structuredContent!.events)).toEqual([mine.id])
    expect(idsOf(core.events)).not.toContain(theirs.id)
  })

  it('get_schedule with no zone reads the person’s stored zone, not another user’s', async () => {
    const core = dataOf(await getScheduleFor(OWNER, { from: DAY, to: DAY }))

    expect(core.timeZone).toBe(OWNER_ZONE)
  })

  it('search_events finds the person’s matching events and none of theirs', async () => {
    const mine = await seedEvent(OWNER, { title: `Mine ${SHARED_WORD}` })
    await seedEvent(OTHER, { title: `Theirs ${SHARED_WORD}` })
    await seedEvent(OTHER, { title: 'Theirs', description: SHARED_WORD })
    await seedEvent(OTHER, { title: 'Theirs', location: SHARED_WORD })

    const core = dataOf(await searchEventsFor(OWNER, { query: SHARED_WORD, limit: MAX_PAGE_LIMIT }))
    const tool = await call('search_events', { query: SHARED_WORD, limit: MAX_PAGE_LIMIT })

    expect(idsOf(core.events)).toEqual([mine.id])
    expect(idsOf(tool.structuredContent!.events)).toEqual([mine.id])
  })

  it('get_event answers Not found for their event, and the person’s own event', async () => {
    const mine = await seedEvent(OWNER, { title: 'Mine' })
    const theirs = await seedEvent(OTHER, { title: 'Theirs' })

    expect(await getEventFor(OWNER, { id: theirs.id })).toEqual({ error: NOT_FOUND })
    const refused = await call('get_event', { id: theirs.id })
    expect(refused.isError).toBe(true)
    expect(refused.content?.[0]?.text).toBe(NOT_FOUND)
    expect(dataOf(await getEventFor(OWNER, { id: mine.id })).event.id).toBe(mine.id)
  })

  it('get_event answers no check-in when the only one on the person’s event is theirs', async () => {
    // Planted: no write makes this state (check_ins.event_id is unique and
    // every writer inserts under the caller's id), so the check-in read's own
    // user_id is all that keeps their note out.
    const mine = await seedEvent(OWNER, { title: 'Mine' })
    const results: CheckInResults = [
      { itemId: WHOLE_EVENT_ITEM_ID, status: 'done', note: 'their note' },
    ]
    await db
      .insert(checkIns)
      .values({ userId: OTHER, eventId: mine.id, occurredAt: DAY_START, results })

    const core = dataOf(await getEventFor(OWNER, { id: mine.id }))
    const tool = await call('get_event', { id: mine.id })

    expect(core.event.checkIn).toBeNull()
    expect((tool.structuredContent!.event as { checkIn: unknown }).checkIn).toBeNull()
  })

  it('get_habits lists the person’s habits and none of theirs, and counts only the person’s occurrences', async () => {
    // The clock is pinned (Date only) to midweek, so "this week" cannot roll over mid-test.
    vi.useFakeTimers({ toFake: ['Date'], now: HABITS_REFERENCE_NOW })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const now = new Date()
    const weekStart = zonedWeekBounds(now, 'UTC').start
    const mine = await seedTrackedSeries(OWNER, 'Mine habit')
    const theirs = await seedTrackedSeries(OTHER, 'Their habit')
    // Their occurrences planted in the person's series: one completed this
    // week, one upcoming. Only the occurrence read's user_id keeps them out.
    await seedEvent(OTHER, {
      seriesId: mine,
      status: 'completed',
      startAt: new Date(weekStart.getTime() + MS_PER_MINUTE),
      endAt: null,
    })
    await seedEvent(OTHER, {
      seriesId: mine,
      startAt: new Date(now.getTime() + MS_PER_DAY),
      endAt: null,
    })

    const core = dataOf(await getHabitsFor(OWNER, { timeZone: 'UTC' }))
    const tool = await call('get_habits', { timeZone: 'UTC' })

    for (const habits of [core.habits, tool.structuredContent!.habits]) {
      expect(habits).toEqual([
        expect.objectContaining({ id: mine, completedThisWeek: 0, nextEventAt: null }),
      ])
      expect(idsOf(habits)).not.toContain(theirs)
    }
  })

  it('get_habits with no zone reads the person’s stored zone, not another user’s', async () => {
    expect(dataOf(await getHabitsFor(OWNER)).timeZone).toBe(OWNER_ZONE)
  })

  it('get_day_ratings answers the person’s ratings and none of theirs', async () => {
    await db.insert(dayRatings).values([
      { userId: OWNER, date: DAY, rating: OWNER_RATING },
      { userId: OTHER, date: DAY, rating: OTHER_RATING },
    ])

    const core = dataOf(await getDayRatingsFor(OWNER, { from: DAY, to: DAY }))
    const tool = await call('get_day_ratings', { from: DAY, to: DAY })

    expect(core.ratings).toEqual([{ date: DAY, rating: OWNER_RATING }])
    expect(tool.structuredContent!.ratings).toEqual([{ date: DAY, rating: OWNER_RATING }])
  })
})

/** The ids `read` answers over every page, `limit` at a time, following each nextCursor. */
async function readAllPages(
  read: (cursor: string | undefined) => Promise<{
    readonly events: readonly { readonly id: string }[]
    readonly nextCursor: string | null
  }>,
): Promise<string[]> {
  const ids: string[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES_READ; page += 1) {
    const answer = await read(cursor)
    ids.push(...idsOf(answer.events))
    if (answer.nextCursor === null) return ids
    cursor = answer.nextCursor
  }
  throw new Error(`still a nextCursor after ${MAX_PAGES_READ} pages`)
}

/** The ids sorted as Postgres sorts uuids: canonical lowercase hex compares byte by byte. */
function byId(rows: readonly { readonly id: string }[]): string[] {
  return rows.map((row) => row.id).sort()
}

describe('paging (the cursor is a position, never an identity, and ties resume by id)', () => {
  const PAGED_DAY = '2027-06-14'
  const at = (time: string): Date => new Date(`${PAGED_DAY}T${time}Z`)
  // A search orders hits by how they stand to the moment it runs, so its
  // upcoming hits are seeded from the clock: a fixed date turns past one day.
  const UPCOMING_DAY = new Date(Date.now() + UPCOMING_LEAD_DAYS * MS_PER_DAY)
    .toISOString()
    .slice(0, ISO_DATE_LENGTH)
  const upcomingAt = (time: string): Date => new Date(`${UPCOMING_DAY}T${time}Z`)
  const PAGE_WORD = 'quokkapage'
  const TIE_WORD = 'pangolintie'

  it('get_schedule with another user’s nextCursor answers only the person’s rows after it', async () => {
    // Their events before and after the place their cursor marks, and the
    // person's events on both sides of it: the cursor query's owner condition
    // is all that keeps their later events out of the person's page.
    await seedEvent(OTHER, { title: 'Their first', startAt: at('08:00:00'), endAt: null })
    await seedEvent(OTHER, { title: 'Their second', startAt: at('10:00:00'), endAt: null })
    await seedEvent(OTHER, { title: 'Their third', startAt: at('12:00:00'), endAt: null })
    await seedEvent(OWNER, { title: 'Mine before', startAt: at('07:00:00'), endAt: null })
    const mine = await seedEvent(OWNER, {
      title: 'Mine after',
      startAt: at('11:00:00'),
      endAt: null,
    })
    const range = { from: PAGED_DAY, to: PAGED_DAY, timeZone: 'UTC' }
    const theirCursor = dataOf(await getScheduleFor(OTHER, { ...range, limit: 1 })).nextCursor
    expect(theirCursor).not.toBeNull()

    const core = dataOf(await getScheduleFor(OWNER, { ...range, cursor: theirCursor }))
    const tool = await call('get_schedule', { ...range, cursor: theirCursor })

    expect(idsOf(core.events)).toEqual([mine.id])
    expect(idsOf(tool.structuredContent!.events)).toEqual([mine.id])
    expect(core.nextCursor).toBeNull()
  })

  it('search_events with another user’s nextCursor answers only the person’s hits after it', async () => {
    await seedEvent(OTHER, {
      title: `Their first ${PAGE_WORD}`,
      startAt: upcomingAt('08:00:00'),
      endAt: null,
    })
    await seedEvent(OTHER, {
      title: `Their second ${PAGE_WORD}`,
      startAt: upcomingAt('10:00:00'),
      endAt: null,
    })
    await seedEvent(OTHER, {
      title: 'Their undated',
      description: PAGE_WORD,
      startAt: null,
      endAt: null,
    })
    await seedEvent(OWNER, {
      title: `Mine before ${PAGE_WORD}`,
      startAt: upcomingAt('07:00:00'),
      endAt: null,
    })
    const mine = await seedEvent(OWNER, {
      title: 'Mine after',
      location: PAGE_WORD,
      startAt: upcomingAt('11:00:00'),
      endAt: null,
    })
    const theirCursor = dataOf(
      await searchEventsFor(OTHER, { query: PAGE_WORD, limit: 1 }),
    ).nextCursor
    expect(theirCursor).not.toBeNull()

    const core = dataOf(await searchEventsFor(OWNER, { query: PAGE_WORD, cursor: theirCursor }))
    const tool = await call('search_events', { query: PAGE_WORD, cursor: theirCursor })

    expect(idsOf(core.events)).toEqual([mine.id])
    expect(idsOf(tool.structuredContent!.events)).toEqual([mine.id])
    expect(core.nextCursor).toBeNull()
  })

  it('get_schedule pages through events with equal starts, each once, in start then id order', async () => {
    const TIE_DAY = '2027-06-21'
    const tied = new Date(`${TIE_DAY}T09:00:00Z`)
    const later = new Date(`${TIE_DAY}T09:00:00.001Z`)
    const first = await seedEvent(OWNER, {
      title: 'Earliest',
      startAt: new Date(`${TIE_DAY}T08:00:00Z`),
      endAt: null,
    })
    const ties: EventRow[] = []
    for (let index = 0; index < TIED_ROWS; index += 1)
      ties.push(await seedEvent(OWNER, { title: `Tie ${index}`, startAt: tied, endAt: null }))
    const last = await seedEvent(OWNER, {
      title: 'A millisecond later',
      startAt: later,
      endAt: null,
    })
    const range = { from: TIE_DAY, to: TIE_DAY, timeZone: 'UTC', limit: TIE_PAGE_LIMIT }

    const ids = await readAllPages(async (cursor) =>
      dataOf(await getScheduleFor(OWNER, { ...range, cursor })),
    )

    expect(ids).toEqual([first.id, ...byId(ties), last.id])
  })

  it('search_events pages through tied upcoming, tied past and undated hits, each once, in order', async () => {
    // Upcoming hits nearest first, then past hits latest first, then undated
    // ones; every tie by id. Each group has a tie that straddles a page.
    const upcoming = upcomingAt('09:00:00')
    const past = new Date('2020-07-01T09:00:00Z')
    const seed = (title: string, startAt: Date | null): Promise<EventRow> =>
      seedEvent(OWNER, { title: `${title} ${TIE_WORD}`, startAt, endAt: null })
    const upcomingTies: EventRow[] = []
    const pastTies: EventRow[] = []
    const undated: EventRow[] = []
    for (let index = 0; index < TIED_ROWS; index += 1) {
      upcomingTies.push(await seed(`Upcoming ${index}`, upcoming))
      pastTies.push(await seed(`Past ${index}`, past))
      undated.push(await seed(`Undated ${index}`, null))
    }
    const furtherUpcoming = await seed(
      'Further upcoming',
      new Date(upcoming.getTime() + MS_PER_DAY),
    )
    const earlierPast = await seed('Earlier past', new Date('2020-06-30T09:00:00Z'))

    const ids = await readAllPages(async (cursor) =>
      dataOf(await searchEventsFor(OWNER, { query: TIE_WORD, limit: TIE_PAGE_LIMIT, cursor })),
    )

    expect(ids).toEqual([
      ...byId(upcomingTies),
      furtherUpcoming.id,
      ...byId(pastTies),
      earlierPast.id,
      ...byId(undated),
    ])
  })
})

describe('series reads (cybond-specs#46): own series only, merged sources under their target', () => {
  // The person's Tuesday run, with a Tuesday variant, and the jog merged into
  // it; the other user's series, one of them planted as merged into the
  // person's run. Only each query's owner condition keeps theirs out.
  const RUN_WORDS = 'Every Tuesday: 1 variant'
  const seedRun = (): Promise<string> =>
    seedSeries(OWNER, {
      title: 'Robin run',
      weekdays: [2],
      dayVariants: [{ weekday: 2, title: 'Long run', startMinutes: 420 }],
    })

  it('list_series answers the person’s series with counts, next start, sources and variants', async () => {
    const now = Date.now()
    const run = await seedRun()
    const jog = await seedSeries(OWNER, { title: 'Robin jog', weekdays: [4], mergedIntoId: run })
    const theirs = await seedSeries(OTHER, { title: 'Their series', weekdays: [1] })
    const theirSource = await seedSeries(OTHER, {
      title: 'Their source',
      weekdays: [3],
      mergedIntoId: run,
    })
    const next = new Date(now + MS_PER_DAY)
    await seedEvent(OWNER, { seriesId: run, startAt: new Date(now - MS_PER_DAY), endAt: null })
    await seedEvent(OWNER, { seriesId: run, startAt: next, endAt: null })
    await seedEvent(OWNER, { seriesId: run, startAt: new Date(now + 2 * MS_PER_DAY), endAt: null })
    // Their occurrence in the person's run, sooner than any of the person's.
    await seedEvent(OTHER, { seriesId: run, startAt: new Date(now + MS_PER_MINUTE), endAt: null })

    const core = dataOf(await listSeriesFor(OWNER, { limit: MAX_PAGE_LIMIT }))
    const tool = await call('list_series', { limit: MAX_PAGE_LIMIT })

    for (const list of [core.series, tool.structuredContent!.series]) {
      const ids = idsOf(list)
      expect(ids).toContain(run)
      expect(ids).not.toContain(jog)
      expect(ids).not.toContain(theirs)
      expect(ids).not.toContain(theirSource)
      expect((list as readonly { readonly id: string }[]).find((s) => s.id === run)).toEqual({
        id: run,
        name: 'Robin run',
        pattern: RUN_WORDS,
        tracked: false,
        nextOccurrence: next.toISOString(),
        occurrenceCount: 3,
        mergedFrom: [{ id: jog, name: 'Robin jog' }],
        slots: [{ slot: 0, title: null, time: '10:00', durationMin: 60, weekdays: null }],
        variants: [{ weekday: 2, slot: 0, title: 'Long run', time: '07:00' }],
      })
    }
    expect(core.nextCursor).toBeNull()
    const theirList = dataOf(await listSeriesFor(OTHER, { limit: MAX_PAGE_LIMIT })).series
    expect(theirList.find((series) => series.id === theirs)).toMatchObject({
      mergedFrom: [],
      occurrenceCount: 0,
    })
    expect(idsOf(theirList)).not.toContain(theirSource)
    expect(idsOf(theirList)).not.toContain(run)
  })

  it('list_series answers no next start when every occurrence is past', async () => {
    const past = await seedSeries(OWNER, { title: 'Robin past', weekdays: [5] })
    await seedEvent(OWNER, { seriesId: past, startAt: new Date('2020-01-03T09:00:00Z') })

    const core = dataOf(await listSeriesFor(OWNER, { limit: MAX_PAGE_LIMIT }))

    expect(core.series.find((series) => series.id === past)).toMatchObject({
      pattern: 'Every Friday',
      nextOccurrence: null,
      occurrenceCount: 1,
    })
  })

  it('get_schedule and get_event name the series’ pattern, and none for their series', async () => {
    const run = await seedRun()
    const theirs = await seedSeries(OTHER, { title: 'Their series', weekdays: [1] })
    const SERIES_DAY = '2027-05-11'
    const start = new Date(`${SERIES_DAY}T09:00:00Z`)
    const inRun = await seedEvent(OWNER, { seriesId: run, startAt: start, endAt: null })
    // Planted: the person's event naming their series. Only the series read's
    // owner condition keeps their series' words out.
    const inTheirs = await seedEvent(OWNER, { seriesId: theirs, startAt: start, endAt: null })
    const oneOff = await seedEvent(OWNER, { startAt: start, endAt: null })
    const range = { from: SERIES_DAY, to: SERIES_DAY, timeZone: 'UTC' }

    const core = dataOf(await getScheduleFor(OWNER, range))
    const tool = await call('get_schedule', range)

    for (const list of [core.events, tool.structuredContent!.events]) {
      const patterns = Object.fromEntries(
        (list as readonly { readonly id: string; readonly seriesPattern: string | null }[]).map(
          (event) => [event.id, event.seriesPattern],
        ),
      )
      expect(patterns).toEqual({ [inRun.id]: RUN_WORDS, [inTheirs.id]: null, [oneOff.id]: null })
    }
    expect(dataOf(await getEventFor(OWNER, { id: inRun.id })).event.seriesPattern).toBe(RUN_WORDS)
    const event = (await call('get_event', { id: inRun.id })).structuredContent!.event
    expect((event as { seriesPattern: unknown }).seriesPattern).toBe(RUN_WORDS)
  })
})

describe('typed text with a line break comes back as one line (#365)', () => {
  const BROKEN_WORD = 'linebreakfinch'
  const TYPED = 'Line one\nLine two'
  const FLATTENED = 'Line one Line two'

  it('search_events flattens a hit’s title and location, as the core and the tool both answer', async () => {
    const mine = await seedEvent(OWNER, {
      title: `${BROKEN_WORD}\nsecond line`,
      location: TYPED,
      description: TYPED,
    })

    const core = dataOf(await searchEventsFor(OWNER, { query: BROKEN_WORD }))
    const tool = await call('search_events', { query: BROKEN_WORD })

    for (const found of [core.events, tool.structuredContent!.events]) {
      expect(found).toEqual([
        expect.objectContaining({
          id: mine.id,
          title: `${BROKEN_WORD} second line`,
          location: FLATTENED,
        }),
      ])
    }
  })

  it('get_habits flattens a habit’s title, as the core and the tool both answer', async () => {
    const mine = await seedTrackedSeries(OWNER, TYPED)

    const core = dataOf(await getHabitsFor(OWNER, { timeZone: 'UTC' }))
    const tool = await call('get_habits', { timeZone: 'UTC' })

    for (const habits of [core.habits, tool.structuredContent!.habits]) {
      const habit = (habits as readonly { id: string; title: string }[]).find(
        (item) => item.id === mine,
      )
      expect(habit?.title).toBe(FLATTENED)
    }
  })
})
