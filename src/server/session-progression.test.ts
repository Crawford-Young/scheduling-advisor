import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { CheckInResults } from '@/lib/schemas/session-plan'

// The reads and writes around the plan of session-progression-plan.ts, without
// a database. The behaviour is held on a real Postgres
// (tests/integration/session-progression.pg.test.ts). Here drizzle's own query
// builder runs over a driver that records each statement and answers each
// selected column by its name, so no query shape is pinned.

interface Statement {
  readonly sql: string
  readonly params: readonly unknown[]
}

type Row = Readonly<Record<string, unknown>>

interface Fake {
  sent: Statement[]
  /** The number of statements in each batch. */
  batches: number[]
  series: Row[]
  sessions: Row[]
  /** The series is gone once its root was found, for this many tries. */
  goneAfterRoot: number
  /** Whether each write of the series finds the row as it was read, in order. */
  seriesHits: boolean[]
}

const fake = vi.hoisted((): Fake => {
  return { sent: [], batches: [], series: [], sessions: [], goneAfterRoot: 0, seriesHits: [] }
})

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  // No session here has a check-in: every joined check-in column is null.
  const answer = (row: Row, columns: string): unknown[] =>
    columns
      .split(', ')
      .map((column) => row[column.replaceAll('"', '').replace(/^(?:events|event_series)\./, '')])
      .map((value) => value ?? null)
  const db = drizzle(async (sql: string, params: unknown[]) => {
    fake.sent.push({ sql, params })
    if (sql.startsWith('update "event_series"')) {
      return { rows: (fake.seriesHits.shift() ?? true) ? [['series']] : [] }
    }
    if (sql.startsWith('update')) return { rows: [] }
    const columns = /^select (?:distinct )?([^]*?) from "/.exec(sql)?.[1] ?? ''
    if (columns.includes('"day_variants"') && fake.goneAfterRoot > 0) {
      fake.goneAfterRoot -= 1
      return { rows: [] }
    }
    const rows = sql.includes('from "events" left join') ? fake.sessions : fake.series
    return { rows: rows.map((row) => answer(row, columns)) }
  })
  // neon-http has `batch`, pg-proxy does not: run the queries one by one.
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    fake.batches.push(queries.length)
    const answers: unknown[] = []
    for (const query of queries) answers.push(await query)
    return answers
  }
  return { db: Object.assign(db, { batch }) }
})

import { progressUpcomingSessions } from './session-progression'

const USER_ID = 'user-1'
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const NEXT_ID = '8e2a1d3f-5c9b-4f8b-8d4c-3a7e6f5b2c1d'
const SERIES_ID = '1c9e2b7a-3d4f-4a5b-8c6d-7e8f9a0b1c2d'
const START_AT = new Date('2027-01-04T09:00:00.000Z')
const NOW = new Date('2027-01-04T10:00:00.000Z')

function plan(holdSec: number): DetailBlock[] {
  const dose = { kind: 'hold', holds: 1, holdSec } as const
  const route = {
    id: 'main',
    name: 'Main',
    items: [{ id: 'plank', name: 'Plank', dose, cues: [] }],
  }
  return [{ id: 'ex', kind: 'exercise', shared: false, plan: { routes: [route] } } as DetailBlock]
}

const RESULTS: CheckInResults = [
  { itemId: 'plank', status: 'done', actual: { kind: 'hold', holdSec: [30] } },
]

function input(seriesId: string | null): Parameters<typeof progressUpcomingSessions>[0] {
  return {
    userId: USER_ID,
    eventId: EVENT_ID,
    seriesId,
    startAt: START_AT,
    details: plan(30),
    routeId: 'main',
    results: RESULTS,
    previous: null,
    now: NOW,
  }
}

/** The series on `holdSec` seconds, and its next session at 30, two days on. */
function stored(holdSec: number): void {
  fake.series = [
    {
      id: SERIES_ID,
      time_zone: 'UTC',
      weekdays: [1, 3, 5],
      start_minutes: 540,
      duration_min: 60,
      details: plan(holdSec),
      day_variants: [],
      slots: [],
    },
  ]
  fake.sessions = [
    {
      id: NEXT_ID,
      start_at: '2027-01-06 09:00:00+00',
      status: 'pending',
      details: plan(30),
    },
  ]
}

const startingWith = (start: string): Statement[] =>
  fake.sent.filter(({ sql }) => sql.startsWith(start))
const reads = (): Statement[] => startingWith('select')
const seriesWrites = (): Statement[] => startingWith('update "event_series"')
const sessionWrites = (): Statement[] => startingWith('update "events"')

/** The first value a write sets, which is the list of details. */
const setBy = (write: Statement | undefined): unknown => JSON.parse(String(write?.params[0]))

/** What a statement asks of a column: the value bound to `"table"."column" = $n`. */
function boundTo(statement: Statement | undefined, table: string, column: string): unknown {
  const at = new RegExp(`"${table}"\\."${column}" = \\$(\\d+)`).exec(statement?.sql ?? '')
  return at === null ? undefined : statement?.params[Number(at[1]) - 1]
}

beforeEach(() => {
  Object.assign(fake, {
    sent: [],
    batches: [],
    series: [],
    sessions: [],
    goneAfterRoot: 0,
    seriesHits: [],
  })
})

describe('progressUpcomingSessions', () => {
  it('sends no query for a session with no series', async () => {
    await progressUpcomingSessions(input(null))

    expect(fake.sent).toEqual([])
  })

  it('writes nothing when the series is gone', async () => {
    await progressUpcomingSessions(input(SERIES_ID))

    expect(reads()).toHaveLength(1)
    expect(startingWith('update')).toEqual([])
  })

  it('binds the user in every read, and reads the series and its sessions by one root', async () => {
    stored(30)

    await progressUpcomingSessions(input(SERIES_ID))

    const [root, series, sessions, lock, ...more] = reads()
    expect(more).toEqual([])
    expect(boundTo(root, 'event_series', 'user_id')).toBe(USER_ID)
    expect(boundTo(series, 'event_series', 'user_id')).toBe(USER_ID)
    expect(boundTo(series, 'event_series', 'id')).toBe(SERIES_ID)
    expect(sessions?.params).toContain(SERIES_ID)
    expect(boundTo(sessions, 'events', 'user_id')).toBe(USER_ID)
    expect(boundTo(sessions, 'check_ins', 'user_id')).toBe(USER_ID)
    expect(boundTo(lock, 'event_series', 'user_id')).toBe(USER_ID)
    expect(boundTo(lock, 'event_series', 'id')).toBe(SERIES_ID)
  })

  it('locks the series, writes it, then its sessions, in one batch that binds the user', async () => {
    stored(30)

    await progressUpcomingSessions(input(SERIES_ID))

    const [series, session, ...more] = startingWith('update')
    expect(more).toEqual([])
    expect(series?.sql).toMatch(/^update "event_series"/)
    expect(session?.sql).toMatch(/^update "events"/)
    expect(fake.batches).toEqual([3])
    expect(fake.sent.at(-3)?.sql).toMatch(/ for no key update$/)
    for (const write of [series, session]) {
      expect(boundTo(write, 'event_series', 'user_id')).toBe(USER_ID)
      expect(setBy(write)).toEqual(plan(33))
    }
    expect(boundTo(session, 'events', 'user_id')).toBe(USER_ID)
    expect(boundTo(session, 'events', 'status')).toBe('pending')
    expect(session?.params).toContain(NEXT_ID)
    // The import reads a newer stamp on an event as a person's own edit.
    expect(session?.sql).not.toContain('updated_at')
  })

  it('writes only the sessions when the plan of the series stays', async () => {
    stored(45)

    await progressUpcomingSessions(input(SERIES_ID))

    expect(seriesWrites()).toEqual([])
    expect(sessionWrites()).toHaveLength(1)
    expect(setBy(sessionWrites()[0])).toEqual(plan(45))
  })

  it('writes nothing when the plan stays and every session is on it', async () => {
    stored(30)

    await progressUpcomingSessions({
      ...input(SERIES_ID),
      results: [{ itemId: 'plank', status: 'partial', actual: { kind: 'hold', holdSec: [28] } }],
    })

    expect(reads().length).toBeGreaterThan(0)
    expect(startingWith('update')).toEqual([])
  })

  it('reads again and tries once more when the series changed under it', async () => {
    stored(30)
    fake.seriesHits = [false, true]

    await progressUpcomingSessions(input(SERIES_ID))

    const [first, second, ...more] = seriesWrites()
    expect(second).toBeDefined()
    expect(more).toEqual([])
    const between = fake.sent.slice(fake.sent.indexOf(first!), fake.sent.indexOf(second!))
    expect(between.some(({ sql }) => sql.startsWith('select'))).toBe(true)
  })

  it('reads again when the series went between the read of the root and its own', async () => {
    stored(30)
    fake.goneAfterRoot = 1

    await progressUpcomingSessions(input(SERIES_ID))

    expect(seriesWrites()).toHaveLength(1)
    expect(fake.batches).toEqual([3])
  })

  it('gives up after the second miss, for the caller to log', async () => {
    stored(30)
    fake.seriesHits = [false, false, true]

    await expect(progressUpcomingSessions(input(SERIES_ID))).rejects.toThrow()

    expect(seriesWrites()).toHaveLength(2)
  })
})
