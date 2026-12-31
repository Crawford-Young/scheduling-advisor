import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sql as sqlTag } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { DEFAULT_EVENTS_VIEW, EVENTS_GROUP_LIMIT, type EventsView } from '@/lib/events-view'
import { EVENT_ROW_COLUMNS, SERIES_ROW_COLUMNS } from '@/server/row-columns'
import { zoneClock } from '@/server/zone-clock'

// The query runs through a real drizzle query builder over the pg-proxy
// driver, so these tests read the SQL and the bound params that would reach
// Postgres. Group membership, order, the cap and the SQL week keys are proven
// against a real Postgres by tests/integration/event-table-order.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
  readonly method: string
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[],
}))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[], method: string) => {
      const call = { sql, params, method }
      proxy.calls.push(call)
      return { rows: proxy.respond(call) }
    }),
  }
})

vi.mock('@/auth', () => ({ auth: vi.fn() }))

const USER_ID = 'user-1'
const NOW = new Date('2026-01-07T12:00:00.000Z')
const NEXT = new Date('2026-01-08T09:00:00.000Z')
const ZONE = 'America/New_York'
/** A start on a zone's clock, as sent, and the offsets and instants bound for it. */
const ON_CLOCK = String.raw`\(\("events"\."start_at" at time zone 'UTC'\) \+ \(\$\d+::int\[\]\)\[width_bucket\("events"\."start_at", \$\d+::timestamptz\[\]\)\] \* interval '1 second'\)`
const clockParams = (zone: string): unknown[] =>
  new PgDialect().sqlToQuery(zoneClock(zone)(sqlTag``)).params
// A series and every series merged into it, at any depth, within the user
// (cybond-specs#57): the occurrence subqueries read them all.
const FAMILY = String.raw`\(with recursive "family"\("id"\) as \(select "event_series"."id" union select "m"."id" from "event_series" as "m" join "family" on "m"."merged_into_id" = "family"."id" where "m"."user_id" = \$\d+\) select "family"."id" from "family"\)`
/** Each series of a family probed on its own, so each read takes one index row (#208). */
const MEMBER = String.raw`from "events" as "e" where "e"."user_id" = \$\d+ and "e"."series_id" = "f"."id"`

/** A row as the driver returns it: values in the order the query selects the columns. */
function driverRow(
  columns: typeof EVENT_ROW_COLUMNS | typeof SERIES_ROW_COLUMNS,
  values: Record<string, unknown>,
): unknown[] {
  return Object.keys(columns).map((key) => values[key] ?? null)
}

function seriesRow(id: string, title: string): Record<string, unknown> {
  return {
    id,
    userId: USER_ID,
    title,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: true,
    fixed: false,
    freq: 'daily',
    startMinutes: 540,
    durationMin: 30,
    details: [],
    generatedThrough: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  }
}

function eventRow(id: string, title: string): Record<string, unknown> {
  return {
    id,
    userId: USER_ID,
    title,
    startAt: NOW,
    endAt: NOW,
    allDay: false,
    status: 'pending',
    fixed: false,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    details: [],
    createdAt: NOW,
    updatedAt: NOW,
  }
}

interface FakeData {
  readonly counts?: {
    readonly recurring?: number
    readonly seriesPast?: number
    readonly upcoming?: number
    readonly eventsPast?: number
  }
  readonly upcoming?: readonly Record<string, unknown>[]
  /** `[series row, next start, its end when all-day]` in the order the query returns them. */
  readonly recurring?: readonly (readonly [Record<string, unknown>, Date | null, Date?])[]
  /** `[kind, id]` in the order the Past key query returns them. */
  readonly pastKeys?: readonly (readonly ['series' | 'event', string])[]
  readonly pastSeries?: readonly Record<string, unknown>[]
  readonly pastEvents?: readonly Record<string, unknown>[]
  /** `[seriesId, week, count, trackedCount]` rows of the week-count query. */
  readonly weeks?: readonly (readonly [string, string, number, number])[]
  /** `[seriesId, upcoming, past]` rows of the session-count query. */
  readonly sessions?: readonly (readonly [string, number, number])[]
  /** `[seriesId, upcoming, past]` rows of the added-event count query. */
  readonly added?: readonly (readonly [string, number, number])[]
  /** A failure of the week-count query. */
  readonly weekFailure?: Error
}

/** A driver error as the Neon driver raises it: a message and a SQLSTATE `code`. */
function dbError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

function serve(data: FakeData): void {
  const counts = data.counts ?? {}
  proxy.respond = ({ sql, params }) => {
    if (sql.includes('as "recurring"')) {
      return [[String(counts.recurring ?? 0), String(counts.seriesPast ?? 0)]]
    }
    if (sql.includes('as "upcoming"')) {
      return [[String(counts.upcoming ?? 0), String(counts.eventsPast ?? 0)]]
    }
    if (sql.includes('"past_at"')) {
      return (data.pastKeys ?? []).map(([kind, id]) => [kind, id, id, null])
    }
    if (sql.includes('"next_start"')) {
      return (data.recurring ?? []).map(([row, next, allDayEnd]) => [
        ...driverRow(SERIES_ROW_COLUMNS, row),
        next?.toISOString() ?? null,
        allDayEnd?.toISOString() ?? null,
      ])
    }
    const grouped = sql.includes('group by "events"."series_id"')
      ? data.sessions
      : sql.includes('group by "series_merges"."target_series_id"')
        ? data.added
        : null
    if (grouped !== null) {
      return (grouped ?? []).map(([id, upcoming, past]) => [id, String(upcoming), String(past)])
    }
    if (sql.includes('to_char(')) {
      if (data.weekFailure) throw data.weekFailure
      return (data.weeks ?? []).map(([id, week, count, tracked]) => [
        id,
        week,
        String(count),
        String(tracked),
      ])
    }
    if (sql.includes('from "event_series"')) {
      return (data.pastSeries ?? []).map((row) => driverRow(SERIES_ROW_COLUMNS, row))
    }
    if (isUpcomingRows({ sql, params, method: 'all' })) {
      return (data.upcoming ?? []).map((row) => driverRow(EVENT_ROW_COLUMNS, row))
    }
    if (sql.includes('from "events"')) {
      return (data.pastEvents ?? []).map((row) => driverRow(EVENT_ROW_COLUMNS, row))
    }
    throw new Error(`unexpected query: ${sql}`)
  }
}

function view(patch: Partial<EventsView> = {}): EventsView {
  return { ...DEFAULT_EVENTS_VIEW, ...patch }
}

function callWith(marker: string): Call {
  const call = proxy.calls.find((c) => c.sql.includes(marker))
  if (!call) throw new Error(`no query with ${marker} ran`)
  return call
}

/** Upcoming's row read: one-offs in start order (Recurring and Past have their own markers). */
function isUpcomingRows(call: Call): boolean {
  return (
    call.sql.includes('from "events" where') &&
    call.sql.includes('nulls last') &&
    !call.sql.includes('"next_start"') &&
    !call.sql.includes('"past_at"')
  )
}

function upcomingCall(): Call {
  const call = proxy.calls.find(isUpcomingRows)
  if (!call) throw new Error('no Upcoming query ran')
  return call
}

/** The bound value of the `limit $n` placeholder. */
function limitOf(call: Call): unknown {
  const match = /limit \$(\d+)/.exec(call.sql)
  if (!match) throw new Error(`no limit in ${call.sql}`)
  return call.params[Number(match[1]) - 1]
}

async function signIn(id: string | null = USER_ID): Promise<void> {
  const { auth } = await import('@/auth')
  vi.mocked(auth).mockResolvedValue((id === null ? null : { user: { id } }) as never)
}

const EMPTY = {
  upcoming: { entries: [], count: 0 },
  recurring: { entries: [], count: 0 },
  past: { entries: [], count: 0 },
  weekCounts: [],
  sessionCounts: [],
  weekZone: ZONE,
}

beforeEach(async () => {
  proxy.calls.length = 0
  serve({})
  await signIn()
})

describe('getEventTable', () => {
  it('signed out: three empty groups, and no query runs', async () => {
    await signIn(null)
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ past: true }), NOW, ZONE)

    expect(result).toEqual(EMPTY)
    expect(proxy.calls).toHaveLength(0)
  })

  it('no matching rows: the group reads only, nothing in the second round', async () => {
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ past: true }), NOW, ZONE)

    expect(result).toEqual(EMPTY)
    // Two counts, Upcoming, Recurring and Past's keys, all at once.
    expect(proxy.calls).toHaveLength(5)
  })

  it("scopes every query to the session user's own rows", async () => {
    serve({
      counts: { recurring: 1, seriesPast: 1, upcoming: 1, eventsPast: 1 },
      upcoming: [eventRow('e1', 'Dentist')],
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      pastKeys: [
        ['series', 's2'],
        ['event', 'e2'],
      ],
      pastSeries: [seriesRow('s2', 'Course')],
      pastEvents: [eventRow('e2', 'Checkup')],
      weeks: [['s1', '2026-01-04', 1, 1]],
    })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ past: true }), NOW, ZONE)

    // Two counts, three group reads, then Past's two row reads, the week and session
    // counts, and the count of the events added to the series shown.
    expect(proxy.calls).toHaveLength(10)
    for (const call of proxy.calls) {
      const userParams = [...call.sql.matchAll(/"user_id" = \$(\d+)/g)].map(
        (match) => call.params[Number(match[1]) - 1],
      )
      expect(userParams.length).toBeGreaterThan(0)
      expect(new Set(userParams)).toEqual(new Set([USER_ID]))
    }
    // Every subquery over occurrences reads the user's own events.
    for (const call of proxy.calls) {
      for (const match of call.sql.matchAll(/from "events" as "e" where ([^)]+)\)/g)) {
        expect(match[1]).toMatch(/"e"."user_id" = \$\d+/)
      }
    }
  })

  it('splits series into Recurring and Past: running on, or with an occurrence ahead', async () => {
    const { getEventTable } = await import('./event-table')

    await getEventTable(view(), NOW, ZONE)

    const counts = callWith('as "recurring"')
    expect(counts.sql).toMatch(
      new RegExp(
        String.raw`count\(\*\) filter \(where \("event_series"."until" is null or "event_series"."until" > \$\d+::timestamptz or exists \(select 1 from ${FAMILY} as "f"\("id"\) where exists \(select 1 ${MEMBER} and "e"."start_at" > \$\d+::timestamptz\)\)\)\) as "recurring"`,
      ),
    )
    expect(counts.sql).toMatch(/count\(\*\) filter \(where not \(.+\)\) as "past"/)
    expect(counts.params).toContain(NOW.toISOString())
  })

  it('never shows a series merged into another, in any group or count (cybond-specs#57)', async () => {
    serve({ pastKeys: [['series', 's2']], pastSeries: [seriesRow('s2', 'Course')] })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ past: true }), NOW, ZONE)

    for (const marker of ['as "recurring"', '"next_start"', '"past_at"']) {
      expect(callWith(marker).sql).toContain('"event_series"."merged_into_id" is null')
    }
  })

  it('splits one-offs into Upcoming and Past: one not over yet, or a timeless to-do, is upcoming', async () => {
    const { getEventTable } = await import('./event-table')

    await getEventTable(view(), NOW, ZONE)

    const counts = callWith('as "upcoming"')
    // Until it ends (its start when it has no end), so an all-day to-do or a
    // meeting under way today stays in Upcoming.
    expect(counts.sql).toMatch(
      /count\(\*\) filter \(where \("events"."status" <> \$\d+ and \("events"."start_at" is null or coalesce\("events"."end_at", "events"."start_at"\) > \$\d+::timestamptz\)\)\) as "upcoming"/,
    )
    expect(counts.sql).toMatch(/"events"."series_id" is null/)
    expect(counts.params).toContain('completed')
  })

  it('reads each group in its own order, capped at EVENTS_GROUP_LIMIT rows', async () => {
    serve({
      counts: { recurring: 1, upcoming: 1, eventsPast: 1 },
      upcoming: [eventRow('e1', 'Dentist')],
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      pastKeys: [['event', 'e2']],
      pastEvents: [eventRow('e2', 'Checkup')],
    })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ past: true }), NOW, ZONE)

    expect(upcomingCall().sql).toMatch(
      /order by "events"."start_at" asc nulls last, lower\("events"."title"\) asc, "events"."id" asc limit \$\d+/,
    )
    expect(callWith('"next_start"').sql).toMatch(
      /order by "next_start" asc nulls last, lower\("event_series"."title"\) asc, "event_series"."id" asc limit \$\d+/,
    )
    expect(callWith('"past_at"').sql).toMatch(
      /order by "past_at" desc nulls last, "sort_title" asc, "id" asc\s+limit \$\d+/,
    )
    for (const call of [upcomingCall(), callWith('"next_start"'), callWith('"past_at"')]) {
      expect(limitOf(call)).toBe(EVENTS_GROUP_LIMIT)
    }
  })

  it('sorted by name: each group A–Z by title, case and leading symbols aside, then its own date order', async () => {
    serve({
      counts: { recurring: 1, upcoming: 1, eventsPast: 1 },
      upcoming: [eventRow('e1', 'Dentist')],
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      pastKeys: [['event', 'e2']],
      pastEvents: [eventRow('e2', 'Checkup')],
    })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ sort: 'name', past: true }), NOW, ZONE)

    expect(upcomingCall().sql).toMatch(
      /order by lower\(regexp_replace\("events"."title" collate "und-x-icu", '\^\[\^\[:alnum:\]\]\+', ''\)\) asc, "events"."start_at" asc nulls last, "events"."id" asc limit \$\d+/,
    )
    expect(callWith('"next_start"').sql).toMatch(
      /order by lower\(regexp_replace\("event_series"."title" collate "und-x-icu", '\^\[\^\[:alnum:\]\]\+', ''\)\) asc, "next_start" asc nulls last, "event_series"."id" asc limit \$\d+/,
    )
    expect(callWith('"past_at"').sql).toMatch(
      /order by "sort_title" asc, "past_at" desc nulls last, "id" asc\s+limit \$\d+/,
    )
    // Sorted before the cap, so the rows past the first ones go on in the same order.
    for (const call of [upcomingCall(), callWith('"next_start"'), callWith('"past_at"')]) {
      expect(limitOf(call)).toBe(EVENTS_GROUP_LIMIT)
    }
  })

  it('sorted by name with one kind filtered out: Past keys still go A–Z', async () => {
    serve({ counts: { seriesPast: 1 }, pastKeys: [['series', 's1']], pastSeries: [] })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ sort: 'name', type: 'repeating', past: true }), NOW, ZONE)

    expect(callWith('"past_at"').sql).toMatch(
      /order by "sort_title" asc, "past_at" desc nulls last/,
    )
  })

  it('a series comes next at its earliest occurrence after now', async () => {
    serve({ counts: { recurring: 1 }, recurring: [[seriesRow('s1', 'Run'), NEXT]] })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view(), NOW, ZONE)

    expect(callWith('"next_start"').sql).toMatch(
      new RegExp(
        String.raw`\(select min\(\(select min\("e"."start_at"\) ${MEMBER} and "e"."start_at" > \$\d+::timestamptz\)\) from ${FAMILY} as "f"\("id"\)\) as "next_start"`,
      ),
    )
    expect(result.recurring).toEqual({
      entries: [
        {
          kind: 'series',
          series: expect.objectContaining({ id: 's1' }),
          nextStart: NEXT,
          nextAllDayEnd: null,
        },
      ],
      count: 1,
    })
  })

  it('a series whose next occurrence is all-day comes with the end of that day', async () => {
    const end = new Date(NEXT.getTime() + 60_000)
    serve({ counts: { recurring: 1 }, recurring: [[seriesRow('s1', 'Rest day'), NEXT, end]] })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view(), NOW, ZONE)

    expect(callWith('"next_all_day_end"').sql).toMatch(
      new RegExp(
        String.raw`cross join lateral \(select "e"."start_at", "e"."end_at", "e"."all_day" ${MEMBER} and "e"."start_at" > \$\d+::timestamptz order by "e"."start_at" limit 1\) as "n" order by "n"."start_at" limit 1\) as "next_all_day_end"`,
      ),
    )
    expect(result.recurring.entries[0]).toMatchObject({ nextStart: NEXT, nextAllDayEnd: end })
  })

  it('Past closed: its count only, never its rows', async () => {
    serve({
      counts: { seriesPast: 2, eventsPast: 3 },
      pastKeys: [['event', 'e2']],
      pastEvents: [eventRow('e2', 'Checkup')],
    })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view(), NOW, ZONE)

    expect(result.past).toEqual({ entries: [], count: 5 })
    expect(proxy.calls.some((c) => c.sql.includes('"past_at"'))).toBe(false)
  })

  it('Past open: rows in key order, most recent first, a row deleted since skipped', async () => {
    serve({
      counts: { seriesPast: 1, eventsPast: 2 },
      pastKeys: [
        ['event', 'e2'],
        ['series', 's2'],
        ['event', 'gone'],
        ['series', 'gone-too'],
      ],
      pastSeries: [seriesRow('s2', 'Course')],
      pastEvents: [eventRow('e2', 'Checkup')],
    })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ past: true }), NOW, ZONE)

    expect(result.past.count).toBe(3)
    expect(result.past.entries).toEqual([
      { kind: 'event', event: expect.objectContaining({ id: 'e2' }) },
      {
        kind: 'series',
        series: expect.objectContaining({ id: 's2' }),
        nextStart: null,
        nextAllDayEnd: null,
      },
    ])
    // A past series has no start ahead; it is Past as of its latest occurrence.
    expect(callWith('"past_at"').sql).toMatch(
      new RegExp(
        String.raw`\(select max\(\(select max\("e"."start_at"\) ${MEMBER}\)\) from ${FAMILY} as "f"\("id"\)\) as "past_at"`,
      ),
    )
  })

  it('Past open with only one-offs in it: no series row read by id', async () => {
    serve({
      counts: { eventsPast: 1 },
      pastKeys: [['event', 'e2']],
      pastEvents: [eventRow('e2', 'Checkup')],
    })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ past: true }), NOW, ZONE)

    expect(result.past.entries).toHaveLength(1)
    const seriesById = proxy.calls.filter(
      (c) =>
        c.sql.includes('from "event_series"') &&
        !['as "recurring"', '"next_start"', '"past_at"'].some((marker) => c.sql.includes(marker)),
    )
    expect(seriesById).toHaveLength(0)
  })

  it('counts completed sessions per week, in the zone, for the shown series only, and apart those done tracked (#798)', async () => {
    serve({
      counts: { recurring: 1, seriesPast: 1 },
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      pastKeys: [['series', 's2']],
      pastSeries: [seriesRow('s2', 'Course')],
      weeks: [
        ['s1', '2026-01-04', 2, 1],
        ['s2', '2025-12-28', 1, 0],
      ],
    })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ past: true }), NOW, ZONE)

    const weeks = callWith('to_char(')
    expect(weeks.sql).toMatch(
      new RegExp(
        String.raw`to_char\(${ON_CLOCK}::date - extract\(dow from ${ON_CLOCK}\)::int, \$\d+\)`,
      ),
    )
    // The shown series and every series merged into them, each counted as the one shown.
    expect(weeks.sql).toMatch(
      /"events"."series_id" in \(with recursive "family"\("id"\) as \(select "r"."id" from "event_series" as "r" where "r"."user_id" = \$\d+ and "r"."id" in \(\$\d+, \$\d+\) union select "m"."id" from "event_series" as "m" join "family" on "m"."merged_into_id" = "family"."id" where "m"."user_id" = \$\d+\) select "family"."id" from "family"\)/,
    )
    expect(weeks.sql).toMatch(
      /^select \(with recursive "up"\("id", "parent"\) as \(select "s"."id", "s"."merged_into_id" from "event_series" as "s" where "s"."id" = "events"."series_id" and "s"."user_id" = \$\d+ union select "s"."id", "s"."merged_into_id" from "event_series" as "s" join "up" on "s"."id" = "up"."parent" where "s"."user_id" = \$\d+\) select "up"."id" from "up" where "up"."parent" is null\), to_char/,
    )
    expect(weeks.sql).toMatch(/"events"."status" = \$\d+/)
    expect(weeks.sql).toMatch(/"events"."start_at" is not null/)
    // Only a session done while tracked counts toward the streak; the week's fit takes them all.
    expect(weeks.sql).toMatch(/count\(\*\), count\(\*\) filter \(where "tracked"\)/)
    // Positional: the clock's params repeated in GROUP BY would not match the select's.
    expect(weeks.sql).toMatch(/group by 1, 2$/)
    expect(weeks.params).toEqual(
      expect.arrayContaining([...clockParams(ZONE), 's1', 's2', 'completed', 'YYYY-MM-DD']),
    )
    expect(weeks.params).not.toContain(ZONE)
    expect(result.weekCounts).toEqual([
      { seriesId: 's1', week: '2026-01-04', count: 2, trackedCount: 1 },
      { seriesId: 's2', week: '2025-12-28', count: 1, trackedCount: 0 },
    ])
    expect(result.weekZone).toBe(ZONE)
  })

  it('counts the shown series’ sessions in one grouped query, merged members under the series shown', async () => {
    serve({
      counts: { recurring: 1, seriesPast: 1 },
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      pastKeys: [['series', 's2']],
      pastSeries: [seriesRow('s2', 'Course')],
      sessions: [
        ['s1', 12, 34],
        ['s2', 0, 3],
      ],
    })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ past: true }), NOW, ZONE)

    const reads = proxy.calls.filter((c) => c.sql.includes('group by "events"."series_id"'))
    expect(reads).toHaveLength(1)
    const [counted] = reads
    expect(counted!.sql).toMatch(
      /where \("events"\."user_id" = \$\d+ and "events"\."series_id" in \(with recursive "family"/,
    )
    expect(counted!.sql).toMatch(/where "up"\."parent" is null\), count\(\*\) filter \(where/)
    // Upcoming as the expanded series lists it: not over yet, or with no time.
    expect(counted!.sql).toMatch(
      /coalesce\("events"\."end_at", "events"\."start_at"\) > \$\d+::timestamptz or "events"\."start_at" is null/,
    )
    expect(counted!.params).toEqual(
      expect.arrayContaining([USER_ID, 's1', 's2', NOW.toISOString()]),
    )
    expect(result.sessionCounts).toEqual([
      { seriesId: 's1', upcoming: 12, past: 34 },
      { seriesId: 's2', upcoming: 0, past: 3 },
    ])
  })

  it('counts the events added to a shown series apart, under the series shown (cybond-specs#46)', async () => {
    serve({
      counts: { recurring: 1 },
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      sessions: [['s1', 12, 34]],
      added: [['s1', 2, 1]],
    })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view(), NOW, ZONE)

    const counted = callWith('group by "series_merges"."target_series_id"')
    expect(counted.sql).toMatch(
      /where \("events"\."user_id" = \$\d+ and "events"\."series_id" is null and \("series_merges"\."user_id" = \$\d+ and not "series_merges"\."target_created" and "series_merges"\."target_series_id" in \(with recursive "family"/,
    )
    expect(result.sessionCounts).toEqual([
      { seriesId: 's1', upcoming: 12, past: 34 },
      { seriesId: 's1', upcoming: 2, past: 1 },
    ])
  })

  it('lists an event added to a series under it, not as a one-off (cybond-specs#46)', async () => {
    serve({ counts: { upcoming: 1 } })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ past: true }), NOW, ZONE)

    const oneOffs = proxy.calls.filter((c) =>
      c.sql.includes('"events"."series_id" is null and not ("events"."series_id" is null'),
    )
    // The two counts, Upcoming's rows and Past's keys.
    expect(oneOffs).toHaveLength(3)
    for (const { sql } of oneOffs) {
      expect(sql).toMatch(/"add"\."user_id" = \$\d+ and not "add"\."target_created"\)\)/)
    }
  })

  it('no series shown: no week counts read', async () => {
    serve({ counts: { upcoming: 1 }, upcoming: [eventRow('e1', 'Dentist')] })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view(), NOW, ZONE)

    expect(result.upcoming).toEqual({
      entries: [{ kind: 'event', event: expect.objectContaining({ id: 'e1' }) }],
      count: 1,
    })
    expect(proxy.calls.some((c) => c.sql.includes('to_char('))).toBe(false)
  })

  it('a zone nobody knows is read as UTC, in one query that names no zone', async () => {
    serve({
      counts: { recurring: 1 },
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      weeks: [['s1', '2026-01-04', 1, 1]],
    })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view(), NOW, 'Mars/Olympus')

    expect(result.weekZone).toBe('UTC')
    expect(result.weekCounts).toEqual([
      { seriesId: 's1', week: '2026-01-04', count: 1, trackedCount: 1 },
    ])
    const sent = proxy.calls.filter((c) => c.sql.includes('to_char('))
    expect(sent).toHaveLength(1)
    expect(sent[0]!.params).toEqual(expect.arrayContaining(clockParams('UTC')))
    expect(sent[0]!.params).not.toContain('Mars/Olympus')
  })

  it('a week-count failure is thrown, never retried', async () => {
    serve({
      counts: { recurring: 1 },
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      weekFailure: dbError('canceling statement due to statement timeout', '57014'),
    })
    const { getEventTable } = await import('./event-table')

    await expect(getEventTable(view(), NOW, ZONE)).rejects.toThrow(
      /Failed query: select \(with recursive "up".*\), to_char/,
    )
    expect(proxy.calls.filter((c) => c.sql.includes('to_char('))).toHaveLength(1)
  })

  it('an invalid-parameter failure is thrown too', async () => {
    serve({
      counts: { recurring: 1 },
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      weekFailure: dbError('invalid value for parameter', '22023'),
    })
    const { getEventTable } = await import('./event-table')

    await expect(getEventTable(view(), NOW, ZONE)).rejects.toThrow(/Failed query/)
    expect(proxy.calls.filter((c) => c.sql.includes('to_char('))).toHaveLength(1)
  })

  it('a one-off type filter reads no series at all', async () => {
    serve({ counts: { upcoming: 1 }, upcoming: [eventRow('e1', 'Dentist')] })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ type: 'one-off', past: true }), NOW, ZONE)

    expect(proxy.calls.some((c) => c.sql.includes('"event_series"'))).toBe(false)
    expect(result.recurring).toEqual({ entries: [], count: 0 })
  })

  it('a repeating type filter reads no one-offs at all', async () => {
    serve({ counts: { recurring: 1 }, recurring: [[seriesRow('s1', 'Run'), null]] })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ type: 'repeating', past: true }), NOW, ZONE)

    expect(proxy.calls.some((c) => c.sql.includes('as "upcoming"'))).toBe(false)
    expect(proxy.calls.some(isUpcomingRows)).toBe(false)
    expect(result.upcoming).toEqual({ entries: [], count: 0 })
    expect(result.recurring.entries[0]).toMatchObject({
      kind: 'series',
      nextStart: null,
      nextAllDayEnd: null,
    })
  })

  it('the Past type opens Past with both kinds, and reads no Upcoming rows', async () => {
    serve({
      counts: { upcoming: 2, recurring: 1, seriesPast: 1, eventsPast: 1 },
      recurring: [[seriesRow('s1', 'Run'), NEXT]],
      pastKeys: [
        ['series', 's2'],
        ['event', 'e2'],
      ],
      pastSeries: [seriesRow('s2', 'Course')],
      pastEvents: [eventRow('e2', 'Checkup')],
    })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ type: 'past' }), NOW, ZONE)

    expect(result.past.count).toBe(2)
    expect(result.past.entries.map((entry) => entry.kind)).toEqual(['series', 'event'])
    expect(proxy.calls.some(isUpcomingRows)).toBe(false)
    expect(result.upcoming).toEqual({ entries: [], count: 0 })
    // Still read: "Merge series" picks from the running series, whatever the list shows.
    expect(result.recurring.count).toBe(1)
    expect(result.recurring.entries).toHaveLength(1)
  })

  it('searches titles case-insensitively, escaping LIKE wildcards', async () => {
    serve({ counts: { recurring: 1, upcoming: 1 } })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ q: '50%_off\\' }), NOW, ZONE)

    for (const call of proxy.calls) {
      expect(call.sql).toMatch(/"title" ilike \$\d+/)
      expect(call.params).toContain('%50\\%\\_off\\\\%')
    }
  })

  it('filters by tracking on both kinds of row', async () => {
    serve({ counts: { recurring: 1, upcoming: 1 } })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ tracking: 'untracked' }), NOW, ZONE)

    expect(callWith('as "recurring"').sql).toMatch(/"event_series"."tracked" = \$\d+/)
    expect(callWith('as "upcoming"').sql).toMatch(/"events"."tracked" = \$\d+/)
    expect(upcomingCall().sql).toMatch(/"events"."tracked" = \$\d+/)
    expect(callWith('"next_start"').sql).toMatch(/"event_series"."tracked" = \$\d+/)
  })
})
