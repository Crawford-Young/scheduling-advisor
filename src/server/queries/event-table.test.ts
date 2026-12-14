import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getTableColumns } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'
import { events, eventSeries } from '@/db/schema'
import { DEFAULT_EVENTS_VIEW, type EventsView } from '@/lib/events-view'

// The query runs through a real drizzle query builder over the pg-proxy
// driver, so these tests read the SQL and the bound params that would reach
// Postgres. Ordering, filtering and paging themselves are proven against a
// real Postgres by the signed-in e2e (tests/e2e/signed-in/events-table.spec.ts),
// and the "when" order case by case by tests/integration/event-table-order.pg.test.ts.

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

/** A row as the driver returns it: values in the table's column order. */
function driverRow(table: PgTable, values: Record<string, unknown>): unknown[] {
  return Object.keys(getTableColumns(table)).map((key) => values[key] ?? null)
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
  readonly seriesCount?: number
  readonly eventCount?: number
  /** `[kind, id]` in the order the page query returns them. */
  readonly keys?: readonly (readonly ['series' | 'event', string])[]
  readonly series?: readonly Record<string, unknown>[]
  readonly events?: readonly Record<string, unknown>[]
  readonly occurrences?: readonly (readonly [string, string, Date | null, string, boolean])[]
}

function serve(data: FakeData): void {
  proxy.respond = ({ sql }) => {
    if (sql.startsWith('select count(*) as count from "event_series"')) {
      return [{ count: String(data.seriesCount ?? 0) }]
    }
    if (sql.startsWith('select count(*) as count from "events"')) {
      return [{ count: String(data.eventCount ?? 0) }]
    }
    if (sql.includes('"sort_title"')) {
      return (data.keys ?? []).map(([kind, id]) => [kind, id, id, 0, null, null])
    }
    if (sql.includes('from "event_series"')) {
      return (data.series ?? []).map((row) => driverRow(eventSeries, row))
    }
    if (sql.includes('"events"."series_id" in')) return [...(data.occurrences ?? [])]
    if (sql.includes('from "events"')) {
      return (data.events ?? []).map((row) => driverRow(events, row))
    }
    throw new Error(`unexpected query: ${sql}`)
  }
}

function view(patch: Partial<EventsView> = {}): EventsView {
  return { ...DEFAULT_EVENTS_VIEW, ...patch }
}

function keysCall(): Call {
  const call = proxy.calls.find((c) => c.sql.includes('"sort_title"'))
  if (!call) throw new Error('no page query ran')
  return call
}

async function signIn(id: string | null = USER_ID): Promise<void> {
  const { auth } = await import('@/auth')
  vi.mocked(auth).mockResolvedValue((id === null ? null : { user: { id } }) as never)
}

beforeEach(async () => {
  proxy.calls.length = 0
  serve({})
  await signIn()
})

describe('getEventTable', () => {
  it('signed out: an empty first page, and no query runs', async () => {
    await signIn(null)
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ page: 3 }), NOW)

    expect(result).toEqual({ entries: [], occurrences: [], total: 0, page: 1, pageCount: 1 })
    expect(proxy.calls).toHaveLength(0)
  })

  it('no matching rows: counts only, no page query', async () => {
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view(), NOW)

    expect(result).toEqual({ entries: [], occurrences: [], total: 0, page: 1, pageCount: 1 })
    expect(proxy.calls.map((c) => c.sql.split(' where ')[0])).toEqual([
      'select count(*) as count from "event_series"',
      'select count(*) as count from "events"',
    ])
  })

  it("scopes every query to the session user's own rows", async () => {
    serve({
      seriesCount: 1,
      eventCount: 1,
      keys: [
        ['series', 's1'],
        ['event', 'e1'],
      ],
      series: [seriesRow('s1', 'Run')],
      events: [eventRow('e1', 'Dentist')],
    })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view(), NOW)

    // Two counts, the page, and the three row reads.
    expect(proxy.calls).toHaveLength(6)
    for (const call of proxy.calls) {
      const userParams = [...call.sql.matchAll(/"user_id" = \$(\d+)/g)].map(
        (match) => call.params[Number(match[1]) - 1],
      )
      expect(userParams.length).toBeGreaterThan(0)
      expect(new Set(userParams)).toEqual(new Set([USER_ID]))
    }
    // The page's series branch reads the next start from the user's own events too.
    expect(keysCall().sql).toMatch(
      /select min\("e"."start_at"\) from "events" as "e" where "e"."series_id" = "event_series"."id" and "e"."user_id" = \$\d+ and "e"."start_at" > \$\d+::timestamptz/,
    )
    // ...and its last start, kept only when nothing is scheduled after now.
    expect(keysCall().sql).toMatch(
      /case when \(select min\("e"."start_at"\) [^)]+\) is null then \(select max\("e"."start_at"\) from "events" as "e" where "e"."series_id" = "event_series"."id" and "e"."user_id" = \$\d+ and "e"."start_at" <= \$\d+::timestamptz\) end as "past_at"/,
    )
    expect(keysCall().params).toContain(NOW.toISOString())
  })

  it('a one-off is upcoming only when it starts after now and is not completed', async () => {
    serve({ eventCount: 1, keys: [['event', 'e1']], events: [eventRow('e1', 'Dentist')] })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ type: 'one-off' }), NOW)

    const { sql, params } = keysCall()
    const upcoming =
      /case when \("events"."start_at" > \$(\d+)::timestamptz and "events"."status" <> \$(\d+)\) then (?:"events".)?"start_at" end as "upcoming_at"/
    const past =
      /case when \("events"."start_at" > \$(\d+)::timestamptz and "events"."status" <> \$(\d+)\) then null else (?:"events".)?"start_at" end as "past_at"/
    for (const pattern of [upcoming, past]) {
      const match = sql.match(pattern)
      expect(match).not.toBeNull()
      expect(params[Number(match![1]) - 1]).toBe(NOW.toISOString())
      expect(params[Number(match![2]) - 1]).toBe('completed')
    }
  })

  it('lists one-off events as events with no series', async () => {
    serve({ eventCount: 1, keys: [['event', 'e1']], events: [eventRow('e1', 'Dentist')] })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ type: 'one-off' }), NOW)

    const counts = proxy.calls.filter((c) => c.sql.startsWith('select count(*)'))
    expect(counts.map((c) => c.sql)).toEqual([expect.stringContaining('from "events"')])
    expect(counts[0]!.sql).toContain('"events"."series_id" is null')
    expect(keysCall().sql).toContain('"events"."series_id" is null')
  })

  it('a type filter leaves the other branch out of the count and the page', async () => {
    serve({ seriesCount: 1, keys: [['series', 's1']], series: [seriesRow('s1', 'Run')] })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ type: 'repeating' }), NOW)

    expect(result.total).toBe(1)
    const counts = proxy.calls.filter((c) => c.sql.startsWith('select count(*)'))
    expect(counts.map((c) => c.sql)).toEqual([expect.stringContaining('from "event_series"')])
    // The excluded branch is written off in SQL, never by a missing user predicate.
    expect(keysCall().sql).toMatch(/"events"."series_id" is null\) and false\)/)
    // No one-off on the page, so no one-off row read.
    expect(proxy.calls.some((c) => /from "events" where .*"events"."id" in/.test(c.sql))).toBe(
      false,
    )
  })

  it('searches titles case-insensitively, escaping LIKE wildcards', async () => {
    serve({ eventCount: 1 })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ q: 'a%b_c\\' }), NOW)

    for (const call of proxy.calls) {
      expect(call.sql).toMatch(/"title" ilike \$\d+/)
      expect(call.params).toContain('%a\\%b\\_c\\\\%')
    }
  })

  it('filters by tracking on both kinds of row', async () => {
    serve({ seriesCount: 1, eventCount: 1 })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view({ tracking: 'untracked' }), NOW)

    const [seriesCount, eventCount] = proxy.calls
    expect(seriesCount!.sql).toMatch(/"event_series"."tracked" = \$\d+/)
    expect(seriesCount!.params).toContain(false)
    expect(eventCount!.sql).toMatch(/"events"."tracked" = \$\d+/)
    expect(eventCount!.params).toContain(false)
    expect(keysCall().params.filter((p) => p === false)).toHaveLength(2)
  })

  it.each([
    [{ sort: 'title', dir: 'asc' }, 'order by "sort_title" asc, "id" asc'],
    [{ sort: 'title', dir: 'desc' }, 'order by "sort_title" desc, "id" asc'],
    [{ sort: 'type', dir: 'asc' }, 'order by "type_rank" asc, "sort_title" asc, "id" asc'],
    // Upcoming first by next start, then the past and completed, most recent first.
    [
      { sort: 'when', dir: 'asc' },
      'order by "upcoming_at" asc nulls last, "past_at" desc nulls last, "sort_title" asc, "id" asc',
    ],
    [
      { sort: 'when', dir: 'desc' },
      'order by "upcoming_at" desc nulls last, "past_at" desc nulls last, "sort_title" asc, "id" asc',
    ],
  ] as const)('sorts %o with a stable tiebreak', async (sort, orderBy) => {
    serve({ seriesCount: 1 })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view(sort), NOW)

    // Drizzle leaves the offset out at zero, so the order is followed by the limit.
    expect(keysCall().sql.replace(/\s+/g, ' ')).toContain(`${orderBy} limit $`)
  })

  it('opens on what comes next: the default view sorts by "when", soonest first', async () => {
    serve({ seriesCount: 1 })
    const { getEventTable } = await import('./event-table')

    await getEventTable(view(), NOW)

    expect(keysCall().sql.replace(/\s+/g, ' ')).toContain(
      'order by "upcoming_at" asc nulls last, "past_at" desc nulls last, "sort_title" asc, "id" asc limit $',
    )
  })

  it('never splices the direction into the SQL as raw text', async () => {
    serve({ seriesCount: 1 })
    const { getEventTable } = await import('./event-table')
    // A value the schema can never produce, forced past the type to prove the mapping.
    const injected = 'desc; drop table events' as EventsView['dir']

    await getEventTable(view({ sort: 'title', dir: injected }), NOW)

    const sql = keysCall().sql.replace(/\s+/g, ' ')
    expect(sql).not.toContain('drop table')
    expect(sql).toContain('order by "sort_title" asc, "id" asc limit $')
  })

  it('pages 20 rows at a time and clamps a page past the end to the last one', async () => {
    serve({ seriesCount: 5, eventCount: 20 })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view({ page: 9 }), NOW)

    expect(result).toMatchObject({ total: 25, page: 2, pageCount: 2 })
    expect(keysCall().params.slice(-2)).toEqual([20, 20])
  })

  it('returns full rows in page order, dropping a row deleted since the page query', async () => {
    const occurrence = ['o1', 's1', NOW, 'completed', false] as const
    serve({
      seriesCount: 2,
      eventCount: 3,
      keys: [
        ['event', 'e2'],
        ['series', 's1'],
        ['event', 'gone'],
        ['series', 'gone-series'],
        ['event', 'e1'],
      ],
      series: [seriesRow('s1', 'Run')],
      events: [eventRow('e1', 'Dentist'), eventRow('e2', 'Dinner')],
      occurrences: [occurrence],
    })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view(), NOW)

    expect(result.entries.map((entry) => [entry.kind, entryTitle(entry)])).toEqual([
      ['event', 'Dinner'],
      ['series', 'Run'],
      ['event', 'Dentist'],
    ])
    expect(result.occurrences).toEqual([
      { id: 'o1', seriesId: 's1', startAt: NOW, status: 'completed', tracked: false },
    ])
    const rowReads = proxy.calls.filter((c) => / in \(/.test(c.sql))
    expect(rowReads).toHaveLength(3)
    expect(rowReads.find((c) => c.sql.includes('"events"."series_id" in'))!.params).toContain('s1')
  })

  it('with no series on the page, reads neither series rows nor occurrences', async () => {
    serve({ eventCount: 1, keys: [['event', 'e1']], events: [eventRow('e1', 'Dentist')] })
    const { getEventTable } = await import('./event-table')

    const result = await getEventTable(view(), NOW)

    expect(result.entries).toHaveLength(1)
    expect(result.occurrences).toEqual([])
    expect(proxy.calls.filter((c) => / in \(/.test(c.sql))).toHaveLength(1)
  })
})

function entryTitle(
  entry: Awaited<ReturnType<typeof import('./event-table').getEventTable>>['entries'][number],
): string {
  return entry.kind === 'series' ? entry.series.title : entry.event.title
}
