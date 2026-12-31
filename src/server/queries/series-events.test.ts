import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SERIES_EVENTS_FIRST, SERIES_EVENTS_MAX, type SeriesOpen } from '@/lib/events-view'
import { WHOLE_EVENT_ITEM_ID } from '@/lib/day-check-in'

// The query runs through a real drizzle query builder over the pg-proxy
// driver, so these tests read the SQL and the bound params that would reach
// Postgres (cybond-specs#57).

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[],
}))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      const call = { sql, params }
      proxy.calls.push(call)
      return { rows: proxy.respond(call) }
    }),
  }
})

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { reportMessage } from '@/lib/report-error'

const USER_ID = 'user-1'
const SERIES_ID = '0b6f3d2a-9c4e-4f1a-8b7d-2e5c6a9f1d3b'
const SERIES_TITLE = 'Run'
const NOW = new Date('2026-03-04T12:00:00.000Z')
/** The end every listed event with a time is served with. */
const END = '2026-03-09T10:00:00.000Z'
const OPEN: SeriesOpen = {
  seriesId: SERIES_ID,
  upcoming: SERIES_EVENTS_FIRST,
  past: SERIES_EVENTS_FIRST,
}

/** `[id, title, startAt ISO or null, allDay, status]` as the driver returns an event. */
type EventValues = readonly [string, string, string | null, boolean, 'pending' | 'completed']
/** `[eventId, routeId, results]` as the driver returns a check-in. */
type CheckInValues = readonly [string, string | null, unknown]

interface FakeData {
  readonly owned?: boolean
  readonly counts?: readonly [number, number]
  readonly upcoming?: readonly EventValues[]
  readonly past?: readonly EventValues[]
  readonly checkIns?: readonly CheckInValues[]
  /** The listed events added to the series by hand: they have no series of their own. */
  readonly added?: readonly string[]
  /** The series' per-day overrides. */
  readonly dayVariants?: readonly unknown[]
}

const isUpcomingRows = (call: Call): boolean => call.sql.includes('"start_at" asc')
const isPastRows = (call: Call): boolean => call.sql.includes('"start_at" desc')

function serve(data: FakeData): void {
  const listed = (rows: readonly EventValues[] | undefined): unknown[] =>
    (rows ?? []).map((row) => [
      ...row,
      data.added?.includes(row[0]) === true ? null : SERIES_ID,
      row[2] === null ? null : END,
    ])
  proxy.respond = (call) => {
    if (call.sql.includes('from "event_series" where')) {
      // `[id, title, freq, weekdays, startMinutes, durationMin, slots, dayVariants]`: Tuesdays 9:00.
      const row = [SERIES_ID, SERIES_TITLE, 'weekly', [2], 540, 30, [], data.dayVariants ?? []]
      return data.owned === false ? [] : [row]
    }
    if (call.sql.includes('count(*)')) {
      const [upcoming, past] = data.counts ?? [0, 0]
      return [[String(upcoming), String(past)]]
    }
    if (isUpcomingRows(call)) return listed(data.upcoming)
    if (isPastRows(call)) return listed(data.past)
    if (call.sql.includes('from "check_ins"')) {
      return (data.checkIns ?? []).map(([id, route, results]) => [id, route, results])
    }
    throw new Error(`unexpected query: ${call.sql}`)
  }
}

function callWhere(test: (call: Call) => boolean, name: string): Call {
  const call = proxy.calls.find(test)
  if (!call) throw new Error(`no ${name} query ran`)
  return call
}

/** The bound value of the `limit $n` placeholder. */
function limitOf(call: Call): unknown {
  const match = /limit \$(\d+)/.exec(call.sql)
  if (!match) throw new Error(`no limit in ${call.sql}`)
  return call.params[Number(match[1]) - 1]
}

/** The values bound to every `<column> = $n` of a query. */
function boundTo(call: Call, column: string): unknown[] {
  const pattern = new RegExp(`${column} = \\$(\\d+)`, 'g')
  return [...call.sql.matchAll(pattern)].map((match) => call.params[Number(match[1]) - 1])
}

/** The series ids an events query reads the family of (cybond-specs#57). */
function familyRoots(call: Call): unknown[] {
  const match =
    /"events"."series_id" in \(with recursive "family"\("id"\) as \(select "r"."id" from "event_series" as "r" where "r"."user_id" = \$\d+ and "r"."id" in \(\$(\d+)\) union select "m"."id" from "event_series" as "m" join "family" on "m"."merged_into_id" = "family"."id" where "m"."user_id" = \$\d+\) select "family"."id" from "family"\)/.exec(
      call.sql,
    )
  return match ? [call.params[Number(match[1]) - 1]] : []
}

async function signIn(id: string | null = USER_ID): Promise<void> {
  const { auth } = await import('@/auth')
  vi.mocked(auth).mockResolvedValue((id === null ? null : { user: { id } }) as never)
}

const EVENT_A = 'a1111111-1111-4111-8111-111111111111'
const EVENT_B = 'b2222222-2222-4222-8222-222222222222'
const EVENT_C = 'c3333333-3333-4333-8333-333333333333'
const EVENT_D = 'd4444444-4444-4444-8444-444444444444'

beforeEach(async () => {
  proxy.calls.length = 0
  vi.mocked(reportMessage).mockClear()
  serve({})
  await signIn()
})

describe('getSeriesEvents', () => {
  it('signed out: null, and no query runs', async () => {
    await signIn(null)
    const { getSeriesEvents } = await import('./series-events')

    expect(await getSeriesEvents(OPEN, NOW)).toBeNull()
    expect(proxy.calls).toHaveLength(0)
  })

  it("a series that is not the user's own shows nothing: null, and no check-in is read", async () => {
    serve({ owned: false, counts: [0, 0] })
    const { getSeriesEvents } = await import('./series-events')

    expect(await getSeriesEvents(OPEN, NOW)).toBeNull()
    expect(proxy.calls.some((call) => call.sql.includes('"check_ins"'))).toBe(false)
  })

  it('reads both counts as zero when the count query returns no row', async () => {
    serve({})
    const served = proxy.respond
    proxy.respond = (call) => (call.sql.includes('count(*)') ? [] : served(call))
    const { getSeriesEvents } = await import('./series-events')

    const result = await getSeriesEvents(OPEN, NOW)

    expect(result?.upcoming.count).toBe(0)
    expect(result?.past.count).toBe(0)
  })

  it("scopes every query to the session user's own rows and the series asked for", async () => {
    serve({
      counts: [1, 1],
      upcoming: [[EVENT_A, 'Run', '2026-03-05T09:00:00.000Z', false, 'pending']],
      past: [[EVENT_B, 'Run', '2026-03-03T09:00:00.000Z', false, 'completed']],
    })
    const { getSeriesEvents } = await import('./series-events')

    await getSeriesEvents(OPEN, NOW)

    // Ownership, the counts and both directions at once, then the check-ins.
    expect(proxy.calls).toHaveLength(5)
    for (const call of proxy.calls) {
      const users = boundTo(call, '"user_id"')
      expect(users.length).toBeGreaterThan(0)
      expect(new Set(users)).toEqual(new Set([USER_ID]))
    }
    const ownership = callWhere(
      (call) => call.sql.includes('from "event_series" where'),
      'ownership',
    )
    expect(boundTo(ownership, '"event_series"."id"')).toEqual([SERIES_ID])
    for (const call of proxy.calls.filter((c) => c.sql.includes('from "events"'))) {
      expect(familyRoots(call)).toEqual([SERIES_ID])
    }
    const checkIns = callWhere((call) => call.sql.includes('from "check_ins"'), 'check-in')
    expect(checkIns.sql).toMatch(/"check_ins"."event_id" in \(\$\d+, \$\d+\)/)
    expect(checkIns.params).toEqual(expect.arrayContaining([EVENT_A, EVENT_B]))
  })

  it('lists the events kept by every series merged into this one, at any depth (cybond-specs#57)', async () => {
    const { getSeriesEvents } = await import('./series-events')

    await getSeriesEvents(OPEN, NOW)

    const reads = proxy.calls.filter((call) => call.sql.includes('from "events"'))
    // The counts and both directions.
    expect(reads).toHaveLength(3)
    for (const call of reads) expect(familyRoots(call)).toEqual([SERIES_ID])
  })

  it('reads upcoming events soonest first (no time last) and past ones latest first', async () => {
    const { getSeriesEvents } = await import('./series-events')

    await getSeriesEvents(OPEN, NOW)

    // Not over yet: an event under way counts from its end, one with none from its start.
    const ahead = String.raw`\(coalesce\("events"\."end_at", "events"\."start_at"\) > \$\d+::timestamptz or "events"\."start_at" is null\)`
    const upcoming = callWhere(isUpcomingRows, 'upcoming')
    expect(upcoming.sql).toMatch(
      new RegExp(
        String.raw`${ahead}\)* order by "events"\."start_at" asc, "events"\."id" asc limit \$\d+`,
      ),
    )
    const past = callWhere(isPastRows, 'past')
    expect(past.sql).toMatch(
      new RegExp(
        String.raw`not ${ahead}\)* order by "events"\."start_at" desc, "events"\."id" desc limit \$\d+`,
      ),
    )
    expect(upcoming.params).toContain(NOW.toISOString())
    expect(past.params).toContain(NOW.toISOString())
    const counts = callWhere((call) => call.sql.includes('count(*)'), 'count')
    expect(counts.sql).toMatch(new RegExp(String.raw`count\(\*\) filter \(where ${ahead}\)`))
    expect(counts.sql).toMatch(new RegExp(String.raw`count\(\*\) filter \(where not ${ahead}\)`))
  })

  it('lists the first few in each direction, or as many as "Show more" asked for', async () => {
    const { getSeriesEvents } = await import('./series-events')

    await getSeriesEvents(OPEN, NOW)
    expect(limitOf(callWhere(isUpcomingRows, 'upcoming'))).toBe(SERIES_EVENTS_FIRST)
    expect(limitOf(callWhere(isPastRows, 'past'))).toBe(SERIES_EVENTS_FIRST)

    proxy.calls.length = 0
    await getSeriesEvents({ ...OPEN, upcoming: 25, past: 45 }, NOW)
    expect(limitOf(callWhere(isUpcomingRows, 'upcoming'))).toBe(25)
    expect(limitOf(callWhere(isPastRows, 'past'))).toBe(45)
  })

  it('never reads more than the named max, whatever it is asked', async () => {
    const { getSeriesEvents } = await import('./series-events')

    await getSeriesEvents({ ...OPEN, upcoming: 10_000, past: 0 }, NOW)

    expect(limitOf(callWhere(isUpcomingRows, 'upcoming'))).toBe(SERIES_EVENTS_MAX)
    expect(limitOf(callWhere(isPastRows, 'past'))).toBe(SERIES_EVENTS_FIRST)
  })

  it('returns each event with its status and check-in, in the order read, and both counts', async () => {
    serve({
      counts: [7, 12],
      upcoming: [
        [EVENT_A, 'Run', '2026-03-05T09:00:00.000Z', false, 'pending'],
        [EVENT_B, 'Long run', null, false, 'pending'],
      ],
      past: [
        [EVENT_C, 'Run', '2026-03-03T09:00:00.000Z', false, 'completed'],
        [EVENT_D, 'Run', '2026-03-01T00:00:00.000Z', true, 'pending'],
      ],
      checkIns: [
        [EVENT_C, 'main', [{ itemId: 'squat', status: 'partial' }]],
        [EVENT_D, null, [{ itemId: WHOLE_EVENT_ITEM_ID, status: 'skipped' }]],
      ],
    })
    const { getSeriesEvents } = await import('./series-events')

    expect(await getSeriesEvents(OPEN, NOW)).toEqual({
      seriesId: SERIES_ID,
      title: SERIES_TITLE,
      days: [],
      upcoming: {
        count: 7,
        events: [
          {
            id: EVENT_A,
            title: 'Run',
            startAt: new Date('2026-03-05T09:00:00.000Z'),
            endAt: new Date(END),
            allDay: false,
            status: 'pending',
            checkIn: null,
            added: false,
          },
          {
            id: EVENT_B,
            title: 'Long run',
            startAt: null,
            endAt: null,
            allDay: false,
            status: 'pending',
            checkIn: null,
            added: false,
          },
        ],
      },
      past: {
        count: 12,
        events: [
          {
            id: EVENT_C,
            title: 'Run',
            startAt: new Date('2026-03-03T09:00:00.000Z'),
            endAt: new Date(END),
            allDay: false,
            status: 'completed',
            checkIn: 'did',
            added: false,
          },
          {
            id: EVENT_D,
            title: 'Run',
            startAt: new Date('2026-03-01T00:00:00.000Z'),
            endAt: new Date(END),
            allDay: true,
            status: 'pending',
            checkIn: 'didnt',
            added: false,
          },
        ],
      },
    })
    expect(reportMessage).not.toHaveBeenCalled()
  })

  it('lists the events added to the series among its own, marked as added (cybond-specs#46)', async () => {
    serve({
      counts: [2, 0],
      upcoming: [
        [EVENT_A, 'Run', '2026-03-05T09:00:00.000Z', false, 'pending'],
        [EVENT_B, 'Park loop', '2026-03-06T09:00:00.000Z', false, 'pending'],
      ],
      added: [EVENT_B],
    })
    const { getSeriesEvents } = await import('./series-events')

    const data = await getSeriesEvents(OPEN, NOW)

    expect(data?.upcoming.events.map(({ id, added }) => [id, added])).toEqual([
      [EVENT_A, false],
      [EVENT_B, true],
    ])
    for (const call of proxy.calls.filter((c) => c.sql.includes('from "events"'))) {
      expect(call.sql).toMatch(
        /"events"\."series_id" is null and "events"\."user_id" = \$\d+ and "events"\."id" in \(select "a"\."event_id".* where "add"\."user_id" = \$\d+ and not "add"\."target_created" and "add"\."target_series_id" in \(with recursive/,
      )
    }
  })

  it('an owned series with no events: empty directions, and no check-in read', async () => {
    const { getSeriesEvents } = await import('./series-events')

    expect(await getSeriesEvents(OPEN, NOW)).toEqual({
      seriesId: SERIES_ID,
      title: SERIES_TITLE,
      days: [],
      upcoming: { count: 0, events: [] },
      past: { count: 0, events: [] },
    })
    expect(proxy.calls.some((call) => call.sql.includes('"check_ins"'))).toBe(false)
  })

  it("reads the series' days when one says more than the series does", async () => {
    serve({ dayVariants: [{ weekday: 2, title: 'Hill run' }] })
    const { getSeriesEvents } = await import('./series-events')

    const data = await getSeriesEvents(OPEN, NOW)

    expect(data?.days).toEqual([
      { weekday: 2, slot: 0, title: 'Hill run', startMinutes: 540, durationMin: 30 },
    ])
  })

  it('reports a stored check-in that no longer reads, and shows the event unanswered', async () => {
    serve({
      counts: [0, 1],
      past: [[EVENT_C, 'Run', '2026-03-03T09:00:00.000Z', false, 'completed']],
      checkIns: [[EVENT_C, null, [{ itemId: WHOLE_EVENT_ITEM_ID, status: 'maybe' }]]],
    })
    const { getSeriesEvents } = await import('./series-events')

    const data = await getSeriesEvents(OPEN, NOW)

    expect(data?.past.events[0]?.checkIn).toBeNull()
    expect(reportMessage).toHaveBeenCalledWith(`Invalid check-in results on event ${EVENT_C}`)
  })
})
