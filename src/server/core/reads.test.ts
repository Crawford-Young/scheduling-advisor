import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The MCP read core (cybond-specs#37). Every case runs against an in-memory
// database that really applies each query's `where`, holding two users' rows
// side by side. So "user B's data never comes back" is observed, not assumed
// from a mock's return value, and every recorded query is checked for the
// caller's `user_id` bind.

interface Column {
  readonly table: string
  readonly name: string
}
type Row = Record<string, unknown>
interface Condition {
  readonly op: string
  readonly col?: Column
  readonly val?: unknown
  readonly args?: readonly (Condition | undefined)[]
}
interface OrderTerm {
  readonly op?: string
  readonly col?: Column
  readonly table?: string
  readonly name?: string
  readonly text?: string
  readonly values?: readonly unknown[]
}
interface RecordedQuery {
  readonly table: string
  /** The keys of the select shape; undefined for a whole-row select. */
  readonly columns: readonly string[] | undefined
  readonly where: Condition | undefined
  readonly orderBy: readonly OrderTerm[]
  readonly limit: number | undefined
  /** The columns a grouped (aggregate) query groups by; empty for any other query. */
  readonly groupBy: readonly Column[]
}
/** A select shape's value: a column, or an aggregate the fake knows how to apply. */
type Selected = Column | Condition

const fake = vi.hoisted(() => {
  const tables: Record<string, Row[]> = {}
  const queries: RecordedQuery[] = []
  // Set `error` and every query rejects with it, as a lost connection would.
  const failure: { error?: unknown } = {}

  const table = (name: string): Record<string, Column> & { readonly tableName: string } =>
    new Proxy({ tableName: name } as Record<string, Column> & { readonly tableName: string }, {
      get: (target, key: string) =>
        key === 'tableName' ? target.tableName : { table: name, name: key },
    })

  // An `ilike` pattern as Postgres reads it: `\x` is a literal x, `%` any run, `_` one character.
  const likeToRegExp = (pattern: string): RegExp => {
    let source = ''
    for (let i = 0; i < pattern.length; i += 1) {
      const char = pattern[i]!
      if (char === '\\') {
        i += 1
        source += pattern[i]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      } else if (char === '%') source += '.*'
      else if (char === '_') source += '.'
      else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
    return new RegExp(`^${source}$`, 'is')
  }

  const matches = (row: Row, condition: Condition | undefined): boolean => {
    if (condition === undefined) return true
    const value = condition.col === undefined ? undefined : row[condition.col.name]
    const operand = condition.val as never
    switch (condition.op) {
      case 'and':
        return condition.args!.every((arg) => matches(row, arg))
      case 'or':
        return condition.args!.some((arg) => matches(row, arg))
      case 'eq':
        // An instant is compared by its time, as Postgres compares a timestamp.
        return value instanceof Date && (operand as unknown) instanceof Date
          ? value.getTime() === (operand as Date).getTime()
          : value === operand
      case 'gt':
        return value !== null && (value as never) > operand
      case 'gte':
        return value !== null && (value as never) >= operand
      case 'lte':
        return value !== null && (value as never) <= operand
      case 'lt':
        return value !== null && (value as never) < operand
      case 'isNotNull':
        return value !== null
      case 'isNull':
        return value === null
      case 'ilike':
        return typeof value === 'string' && likeToRegExp(operand).test(value)
      case 'inArray':
        return (operand as readonly unknown[]).includes(value)
      default:
        throw new Error(`fake db: unsupported operator ${condition.op}`)
    }
  }

  // The aggregates a grouped query may select: a count of the group's rows,
  // and the earliest instant at or after a bound (`min(col) filter (where col >= now)`,
  // the same column in both places).
  const aggregate = (group: readonly Row[], selected: Condition): unknown => {
    if (selected.op === 'count') return group.length
    const term = selected as OrderTerm
    if (term.op === 'sql' && term.text === 'min(?) filter (where ? >= ?)') {
      const [col, , from] = term.values as [Column, Column, Date]
      const times = group
        .map((row) => row[col.name])
        .filter((start): start is Date => start instanceof Date && start >= from)
        .map((start) => start.getTime())
      return times.length === 0 ? null : new Date(Math.min(...times))
    }
    throw new Error(`fake db: unsupported aggregate ${JSON.stringify(selected)}`)
  }

  const select = (shape?: Record<string, Selected>) => ({
    from: (source: { readonly tableName: string }) => {
      let where: Condition | undefined
      let order: readonly Column[] = []
      let orderBy: readonly OrderTerm[] = []
      let limit: number | undefined
      let groupBy: readonly Column[] = []
      const run = (): Row[] => {
        const columns = shape === undefined ? undefined : Object.keys(shape)
        queries.push({ table: source.tableName, columns, where, orderBy, limit, groupBy })
        if ('error' in failure) throw failure.error
        let rows = (tables[source.tableName] ?? []).filter((row) => matches(row, where))
        if (groupBy.length > 0) {
          const groups = new Map<string, Row[]>()
          for (const row of rows) {
            const key = JSON.stringify(groupBy.map(({ name }) => row[name]))
            groups.set(key, [...(groups.get(key) ?? []), row])
          }
          return [...groups.values()].map((group) =>
            Object.fromEntries(
              Object.entries(shape!).map(([key, selected]) => [
                key,
                'table' in selected ? group[0]![selected.name] : aggregate(group, selected),
              ]),
            ),
          )
        }
        // Each column term in turn (a raw sql term is recorded, not applied).
        if (order.length > 0) {
          const compare = (a: Row, b: Row): number => {
            for (const { name } of order) {
              if ((a[name] as never) < (b[name] as never)) return -1
              if ((a[name] as never) > (b[name] as never)) return 1
            }
            return 0
          }
          rows = [...rows].sort(compare)
        }
        if (limit !== undefined) rows = rows.slice(0, limit)
        if (shape === undefined) return rows.map((row) => ({ ...row }))
        return rows.map((row) =>
          Object.fromEntries(
            Object.entries(shape).map(([key, col]) => [key, row[(col as Column).name]]),
          ),
        )
      }
      const query = {
        where: (condition: Condition) => {
          where = condition
          return query
        },
        groupBy: (...cols: Column[]) => {
          groupBy = cols
          return query
        },
        orderBy: (...terms: (Column | Condition)[]) => {
          orderBy = terms as readonly OrderTerm[]
          order = terms.flatMap((term) =>
            'name' in term ? [term] : term.op === 'asc' ? [term.col!] : [],
          )
          return query
        },
        limit: (count: number) => {
          limit = count
          return query
        },
        then: (resolve: (rows: Row[]) => unknown, reject: (error: unknown) => unknown) =>
          Promise.resolve().then(run).then(resolve, reject),
      }
      return query
    },
  })

  return { tables, queries, failure, table, db: { select } }
})

const mockAuth = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('@/db', () => ({ db: fake.db }))
vi.mock('@/db/schema', () => ({
  events: fake.table('events'),
  users: fake.table('users'),
  checkIns: fake.table('checkIns'),
  dayRatings: fake.table('dayRatings'),
  eventSeries: fake.table('eventSeries'),
}))
// No list: the fake then answers a stored row whole.
vi.mock('@/server/row-columns', () => ({
  EVENT_ROW_COLUMNS: undefined,
  SERIES_ROW_COLUMNS: undefined,
}))
vi.mock('drizzle-orm', () => {
  const compare = (op: string) => (col: Column, val: unknown) => ({ op, col, val })
  const group =
    (op: string) =>
    (...args: unknown[]) => ({ op, args })
  // A tagged template is recorded as its text, each interpolation a `?`.
  // `mapWith` only says how the driver's value is read back: the fake has none
  // to read. It is not enumerable, so a term still equals its recorded shape.
  const sql = (strings: readonly string[], ...values: unknown[]) => {
    const term = { op: 'sql', text: strings.join('?'), values }
    return Object.defineProperty(term, 'mapWith', { value: () => term })
  }
  return {
    and: group('and'),
    or: group('or'),
    eq: compare('eq'),
    ne: compare('ne'),
    gt: compare('gt'),
    gte: compare('gte'),
    lte: compare('lte'),
    lt: compare('lt'),
    ilike: compare('ilike'),
    inArray: compare('inArray'),
    count: () => ({ op: 'count' }),
    isNotNull: (col: Column) => ({ op: 'isNotNull', col }),
    isNull: (col: Column) => ({ op: 'isNull', col }),
    asc: (col: Column) => ({ op: 'asc', col }),
    sql,
  }
})

import { DrizzleQueryError } from 'drizzle-orm/errors'
import { logger } from '@/lib/logger'
import { reportMessage } from '@/lib/report-error'
import { wholeEventResults } from '@/lib/day-check-in'
import { ANSWER_BYTE_BUDGET, answerFits, answerText } from '@/lib/mcp/answer-budget'
import {
  DEFAULT_PAGE_LIMIT,
  INVALID_CURSOR,
  MAX_CURSOR_LENGTH,
  MAX_PAGE_LIMIT,
  encodeCursor,
} from '@/server/core/paging'
import {
  NOT_FOUND,
  READ_FAILED,
  getDayRatingsFor,
  getEventFor,
  getHabitsFor,
  getScheduleFor,
  listSeriesFor,
  searchEventsFor,
} from '@/server/core/reads'

const USER_A = 'user-a'
const USER_B = 'user-b'
const A_ZONE = 'America/New_York'

const A_EVENT = '11111111-1111-4111-8111-111111111111'
const A_LATE_EVENT = '11111111-1111-4111-8111-222222222222'
const A_UNTIMED = '11111111-1111-4111-8111-333333333333'
const A_SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const A_SERIES_EVENT = '11111111-1111-4111-8111-444444444444'
const A_NEXT_EVENT = '11111111-1111-4111-8111-555555555555'
const B_EVENT = '22222222-2222-4222-8222-111111111111'
const B_SERIES = '22222222-2222-4222-8222-aaaaaaaaaaaa'
const B_SERIES_EVENT = '22222222-2222-4222-8222-444444444444'
const MISSING = '99999999-9999-4999-8999-999999999999'

// Invisible characters are written as code points so the source stays readable.
const RLO = String.fromCodePoint(0x202e)
const NUL = String.fromCodePoint(0)
const ELLIPSIS = String.fromCodePoint(0x2026)

const EVENT_KEYS = [
  'allDay',
  'description',
  'details',
  'endAt',
  'fixed',
  'id',
  'location',
  'seriesId',
  'seriesPattern',
  'startAt',
  'status',
  'title',
  'tracked',
]
const SUMMARY_KEYS = ['allDay', 'endAt', 'id', 'location', 'startAt', 'status', 'title']
const HABIT_KEYS = ['completedThisWeek', 'id', 'nextEventAt', 'pattern', 'title', 'weeklyTarget']
const RATING_KEYS = ['date', 'rating']
const EVENT_UNTRUSTED = ['title', 'description', 'location', 'details']

// Keys that must never leave the core, whatever the row holds.
const FORBIDDEN = [
  'visibility',
  'locationVisible',
  'descriptionVisible',
  'color',
  'reminderMinutes',
  'birthYear',
  'email',
  'tokenBalance',
  'userId',
]

function eventRow(overrides: Row): Row {
  return {
    id: A_EVENT,
    userId: USER_A,
    title: 'Dentist',
    description: 'Bring the form',
    location: 'Main St',
    startAt: new Date('2026-12-07T15:00:00Z'),
    endAt: new Date('2026-12-07T16:00:00Z'),
    allDay: false,
    status: 'pending',
    fixed: false,
    tracked: false,
    seriesId: null,
    details: [],
    color: '#ff0000',
    visibility: 'private',
    locationVisible: true,
    descriptionVisible: true,
    reminderMinutes: 10,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    ...overrides,
  }
}

function seriesRow(overrides: Row): Row {
  return {
    id: A_SERIES,
    userId: USER_A,
    title: 'Run',
    description: null,
    tracked: true,
    weeklyTarget: 3,
    freq: 'weekly',
    weekdays: [1, 3, 5],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 30,
    until: null,
    visibility: 'private',
    color: '#00ff00',
    dayVariants: [],
    slots: [],
    mergedIntoId: null,
    ...overrides,
  }
}

function seed(): void {
  fake.tables.users = [
    { id: USER_A, timezone: A_ZONE, email: 'a@example.com', birthYear: 1990, tokenBalance: 5 },
    { id: USER_B, timezone: 'UTC', email: 'b@example.com', birthYear: 1985, tokenBalance: 9 },
  ]
  fake.tables.events = [
    eventRow({}),
    // 03:00Z on the 8th is 22:00 on the 7th in New York.
    eventRow({
      id: A_LATE_EVENT,
      title: 'Late call',
      description: null,
      location: null,
      startAt: new Date('2026-12-08T03:00:00Z'),
      endAt: new Date('2026-12-08T03:30:00Z'),
    }),
    eventRow({ id: A_UNTIMED, title: 'Someday dentist', startAt: null, endAt: null }),
    eventRow({
      id: A_SERIES_EVENT,
      title: 'Run',
      seriesId: A_SERIES,
      tracked: true,
      status: 'completed',
      startAt: new Date('2026-12-07T12:00:00Z'),
      endAt: new Date('2026-12-07T12:30:00Z'),
    }),
    eventRow({
      id: A_NEXT_EVENT,
      title: 'Run',
      seriesId: A_SERIES,
      tracked: true,
      startAt: new Date('2026-12-09T12:00:00Z'),
      endAt: new Date('2026-12-09T12:30:00Z'),
    }),
    eventRow({
      id: B_EVENT,
      userId: USER_B,
      title: 'B secret dentist',
      description: 'B secret note',
      location: 'B secret place',
    }),
    // A corrupt row: B's completed event naming A's series must never count for A.
    eventRow({
      id: B_SERIES_EVENT,
      userId: USER_B,
      title: 'B secret run',
      seriesId: A_SERIES,
      status: 'completed',
      startAt: new Date('2026-12-08T12:00:00Z'),
    }),
  ]
  fake.tables.eventSeries = [
    seriesRow({}),
    seriesRow({ id: B_SERIES, userId: USER_B, title: 'B secret habit' }),
  ]
  fake.tables.checkIns = []
  fake.tables.dayRatings = [
    { id: 'r1', userId: USER_A, date: '2026-12-06', rating: 4, note: 'A private note' },
    { id: 'r2', userId: USER_A, date: '2026-12-05', rating: 2, note: 'A private note' },
    { id: 'r3', userId: USER_A, date: '2026-09-01', rating: 1, note: null },
    { id: 'r4', userId: USER_B, date: '2026-12-06', rating: 5, note: 'B secret note' },
    { id: 'r5', userId: USER_B, date: '2026-12-04', rating: 3, note: 'B secret note' },
  ]
}

/** True when the query's `where` pins the table's owner column to `userId`. */
function bindsUser(query: RecordedQuery, userId: string): boolean {
  const owner = query.table === 'users' ? 'id' : 'userId'
  const isBind = (condition: Condition | undefined): boolean =>
    condition?.op === 'eq' &&
    condition.col?.table === query.table &&
    condition.col.name === owner &&
    condition.val === userId
  const where = query.where
  return isBind(where) || (where?.op === 'and' && where.args!.some(isBind))
}

function expectEveryQueryBound(userId: string): void {
  expect(fake.queries.length).toBeGreaterThan(0)
  for (const query of fake.queries) expect(bindsUser(query, userId), query.table).toBe(true)
}

function data<T>(result: { data: T } | { error: unknown }): T {
  if ('error' in result) throw new Error(`expected data, got ${JSON.stringify(result.error)}`)
  return result.data
}

function expectNothingOfB(value: unknown): void {
  const text = JSON.stringify(value)
  expect(text).not.toContain('B secret')
  expect(text).not.toContain(B_EVENT)
  expect(text).not.toContain(B_SERIES)
  expect(text).not.toContain(B_SERIES_EVENT)
}

function expectNoForbiddenKeys(value: unknown): void {
  const text = JSON.stringify(value)
  for (const key of FORBIDDEN) expect(text).not.toContain(`"${key}"`)
}

/** The value a query on `table` compares `column` with under `op`. */
function boundValue(table: string, op: string, column: string): unknown {
  const where = fake.queries.find((query) => query.table === table)?.where
  return where?.args?.find((arg) => arg?.op === op && arg.col?.name === column)?.val
}

/** The caller's id for the nth seeded row: the ids sort as their numbers do. */
function idOf(n: number): string {
  return `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`
}

interface Page<Item> {
  readonly items: readonly Item[]
  readonly nextCursor: string | null
}

/** Every page of a list, read with `limit`, following each `nextCursor` to the end. */
async function allPages<Item>(
  read: (cursor: string | undefined) => Promise<Page<Item>>,
): Promise<Page<Item>[]> {
  const pages: Page<Item>[] = []
  let cursor: string | undefined
  do {
    const page = await read(cursor)
    pages.push(page)
    cursor = page.nextCursor ?? undefined
  } while (cursor !== undefined && pages.length <= MAX_PAGE_LIMIT)
  return pages
}

/** Cursors no list made: garbage, another list's, overlong, and not a string. */
const BAD_CURSORS: readonly unknown[] = [
  'garbage!',
  Buffer.from('{"k":"schedule"}').toString('base64url'),
  'A'.repeat(MAX_CURSOR_LENGTH + 1),
  42,
  null,
]

/** Limits outside 1..500 or not an integer. */
const BAD_LIMITS: readonly unknown[] = [0, MAX_PAGE_LIMIT + 1, 1.5, '5', -1]

// What a driver error carries: the statement and its bound values.
const DB_SECRET = 'select "title" from "events" where "user_id" = $1 -- params: secret-param'

/** The six reads, each with an input that reaches the database. */
const READS = [
  ['getScheduleFor', () => getScheduleFor(USER_A, { from: '2026-12-07', to: '2026-12-07' })],
  ['searchEventsFor', () => searchEventsFor(USER_A, { query: 'dentist' })],
  ['getEventFor', () => getEventFor(USER_A, { id: A_EVENT })],
  ['getHabitsFor', () => getHabitsFor(USER_A)],
  ['getDayRatingsFor', () => getDayRatingsFor(USER_A, { from: '2026-12-01', to: '2026-12-07' })],
  ['listSeriesFor', () => listSeriesFor(USER_A, {})],
] as const

beforeEach(() => {
  vi.resetAllMocks()
  fake.queries.length = 0
  delete fake.failure.error
  seed()
})

describe('a database failure', () => {
  it.each(READS)('%s answers a generic error and logs ids only', async (read, run) => {
    fake.failure.error = new Error(`Failed query: ${DB_SECRET}`)
    expect(await run()).toEqual({ error: READ_FAILED })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_A, read, errorName: 'Error' },
      'A read failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret-param')
  })

  it('names the driver error inside a DrizzleQueryError, not the wrapper', async () => {
    fake.failure.error = new DrizzleQueryError('select 1', [], new RangeError('driver failure'))
    expect(await getHabitsFor(USER_A)).toEqual({ error: READ_FAILED })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_A, read: 'getHabitsFor', errorName: 'RangeError' },
      'A read failed',
    )
  })

  it('names a thrown value that is not an Error as unknown, and never logs it', async () => {
    fake.failure.error = DB_SECRET
    expect(await getDayRatingsFor(USER_A, { from: '2026-12-01', to: '2026-12-07' })).toEqual({
      error: READ_FAILED,
    })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_A, read: 'getDayRatingsFor', errorName: 'unknown' },
      'A read failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('secret-param')
  })

  it('says nothing that tells a failure apart by its cause', () => {
    expect(READ_FAILED).toBe('Could not read that. Try again.')
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('getScheduleFor', () => {
  const DAY = { from: '2026-12-07', to: '2026-12-07' }

  it('returns the caller’s timed events in the range, in start order, in their stored zone', async () => {
    const result = data(await getScheduleFor(USER_A, DAY))
    expect(result.timeZone).toBe(A_ZONE)
    expect(result.events.map((e) => e.id)).toEqual([A_SERIES_EVENT, A_EVENT, A_LATE_EVENT])
    expect(result.untrustedFields).toEqual(EVENT_UNTRUSTED)
    expect(result.nextCursor).toBeNull()
    expect(Object.keys(result).sort()).toEqual([
      'events',
      'nextCursor',
      'timeZone',
      'untrustedFields',
    ])
    expectEveryQueryBound(USER_A)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('builds each event field by field: the allowlisted keys and nothing else', async () => {
    const result = data(await getScheduleFor(USER_A, DAY))
    for (const event of result.events) expect(Object.keys(event).sort()).toEqual(EVENT_KEYS)
    expect(result.events[1]).toEqual({
      id: A_EVENT,
      title: 'Dentist',
      startAt: '2026-12-07T15:00:00.000Z',
      endAt: '2026-12-07T16:00:00.000Z',
      allDay: false,
      status: 'pending',
      fixed: false,
      tracked: false,
      seriesId: null,
      seriesPattern: null,
      location: 'Main St',
      description: 'Bring the form',
      details: [],
    })
    expectNoForbiddenKeys(result)
  })

  it('returns nothing of user B’s, for A and for the same dates asked as B', async () => {
    expectNothingOfB(await getScheduleFor(USER_A, DAY))
    expectEveryQueryBound(USER_A)
    fake.queries.length = 0
    const asB = data(await getScheduleFor(USER_B, { from: '2026-12-07', to: '2026-12-08' }))
    expect(asB.events.map((e) => e.id)).toEqual([B_EVENT, B_SERIES_EVENT])
    expectEveryQueryBound(USER_B)
  })

  it('reads the dates in an explicit zone and then never looks the user up', async () => {
    const result = data(await getScheduleFor(USER_A, { ...DAY, timeZone: 'UTC' }))
    expect(result.timeZone).toBe('UTC')
    expect(result.events.map((e) => e.id)).toEqual([A_SERIES_EVENT, A_EVENT])
    expect(fake.queries.map((q) => q.table)).toEqual(['events', 'eventSeries'])
  })

  it('names a series event’s pattern in words, read in one owner-bound query', async () => {
    const result = data(await getScheduleFor(USER_A, { ...DAY, timeZone: 'UTC' }))
    expect(result.events.map((e) => [e.id, e.seriesPattern])).toEqual([
      [A_SERIES_EVENT, 'Mon, Wed, Fri'],
      [A_EVENT, null],
    ])
    expect(boundValue('eventSeries', 'inArray', 'id')).toEqual([A_SERIES])
    expectEveryQueryBound(USER_A)
  })

  it('reads each series once, however many of its events the page holds', async () => {
    const week = { from: '2026-12-07', to: '2026-12-09', timeZone: 'UTC' }
    const result = data(await getScheduleFor(USER_A, week))
    expect(result.events.filter((e) => e.seriesPattern === 'Mon, Wed, Fri')).toHaveLength(2)
    expect(fake.queries.map((q) => q.table)).toEqual(['events', 'eventSeries'])
    expect(boundValue('eventSeries', 'inArray', 'id')).toEqual([A_SERIES])
  })

  it('makes no series read for a page that holds no series event', async () => {
    const day = { from: '2026-12-08', to: '2026-12-08', timeZone: 'UTC' }
    const result = data(await getScheduleFor(USER_A, day))
    expect(result.events.map((e) => [e.id, e.seriesPattern])).toEqual([[A_LATE_EVENT, null]])
    expect(fake.queries.map((q) => q.table)).toEqual(['events'])
  })

  it('never reads another user’s series words: B’s row naming A’s series answers null', async () => {
    const day = { from: '2026-12-08', to: '2026-12-08', timeZone: 'UTC' }
    const asB = data(await getScheduleFor(USER_B, day))
    expect(asB.events.map((e) => [e.id, e.seriesPattern])).toEqual([[B_SERIES_EVENT, null]])
    expectEveryQueryBound(USER_B)
  })

  it.each([
    'Asia/Kolkata',
    'Europe/Kyiv',
    'Etc/UTC',
    'America/Argentina/Buenos_Aires',
    'US/Eastern',
    'GMT',
  ])('accepts the IANA name %s', async (timeZone) => {
    expect(await getScheduleFor(USER_A, { ...DAY, timeZone })).toHaveProperty('data')
  })

  it('reads a zone name in any case and answers in the spelling Intl resolves', async () => {
    const result = data(await getScheduleFor(USER_A, { ...DAY, timeZone: ' america/new_york ' }))
    expect(result.timeZone).toBe(A_ZONE)
    expect(result.events.map((e) => e.id)).toEqual([A_SERIES_EVENT, A_EVENT, A_LATE_EVENT])
  })

  it('reads a stored Asia/Kolkata day from 18:30 UTC the evening before', async () => {
    fake.tables.users![0]!.timezone = 'Asia/Kolkata'
    const result = data(await getScheduleFor(USER_A, DAY))
    // Older zone data spells it Asia/Calcutta; either is the same clock.
    expect(['Asia/Kolkata', 'Asia/Calcutta']).toContain(result.timeZone)
    expect(boundValue('events', 'gte', 'startAt')).toEqual(new Date('2026-12-06T18:30:00Z'))
    expect(boundValue('events', 'lt', 'startAt')).toEqual(new Date('2026-12-07T18:30:00Z'))
  })

  const MINUTE_MS = 60_000

  /** `count` events of the caller's on the 7th (UTC), `perStart` to each start, seeded last first. */
  function manyEvents(count: number, perStart = 1, userId = USER_A, idBase = 0): Row[] {
    const start = Date.parse('2026-12-07T00:00:00Z')
    return Array.from({ length: count }, (_, i) => {
      const n = count - 1 - i
      return eventRow({
        id: idOf(idBase + n),
        userId,
        startAt: new Date(start + Math.floor(n / perStart) * MINUTE_MS),
      })
    })
  }

  async function schedulePage(
    userId: string,
    limit: number,
    cursor: string | undefined,
  ): Promise<Page<{ readonly id: string }>> {
    const input = { ...DAY, timeZone: 'UTC', limit, ...(cursor === undefined ? {} : { cursor }) }
    const result = data(await getScheduleFor(userId, input))
    return { items: result.events, nextCursor: result.nextCursor }
  }

  it('answers 100 events by default, by start then id, with a cursor to the rest', async () => {
    fake.tables.events = manyEvents(DEFAULT_PAGE_LIMIT + 2)
    const result = data(await getScheduleFor(USER_A, { ...DAY, timeZone: 'UTC' }))
    expect(DEFAULT_PAGE_LIMIT).toBe(100)
    expect(result.events.map((e) => e.id)).toEqual(
      Array.from({ length: DEFAULT_PAGE_LIMIT }, (_, n) => idOf(n)),
    )
    expect(result.nextCursor).toEqual(expect.any(String))
    // One row past the page is asked for, so a cut is known without a count query.
    expect(fake.queries[0]!.limit).toBe(DEFAULT_PAGE_LIMIT + 1)
    expect(fake.queries[0]!.orderBy).toEqual([
      { op: 'asc', col: { table: 'events', name: 'startAt' } },
      { op: 'asc', col: { table: 'events', name: 'id' } },
    ])
  })

  it('takes a limit of 1 to 500 and answers no cursor when the range holds exactly the limit', async () => {
    fake.tables.events = manyEvents(MAX_PAGE_LIMIT)
    const most = data(await getScheduleFor(USER_A, { ...DAY, timeZone: 'UTC', limit: 500 }))
    expect(most.events).toHaveLength(MAX_PAGE_LIMIT)
    expect(most.nextCursor).toBeNull()
    const one = data(await getScheduleFor(USER_A, { ...DAY, timeZone: 'UTC', limit: 1 }))
    expect(one.events.map((e) => e.id)).toEqual([idOf(0)])
    expect(fake.queries.map((q) => q.limit)).toEqual([MAX_PAGE_LIMIT + 1, 2])
  })

  it('pages through events that share a start, each once and in order', async () => {
    fake.tables.events = manyEvents(7, 3)
    const pages = await allPages((cursor) => schedulePage(USER_A, 2, cursor))
    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 2, 1])
    expect(pages.flatMap((page) => page.items.map((e) => e.id))).toEqual(
      Array.from({ length: 7 }, (_, n) => idOf(n)),
    )
    expect(pages.at(-1)!.nextCursor).toBeNull()
    expectEveryQueryBound(USER_A)
  })

  it('reads a cursor as a position only: user B passing A’s cursor gets B’s rows after it', async () => {
    fake.tables.events = [...manyEvents(4), ...manyEvents(4, 1, USER_B, 100)]
    const first = await schedulePage(USER_A, 2, undefined)
    expect(first.items.map((e) => e.id)).toEqual([idOf(0), idOf(1)])
    fake.queries.length = 0
    const asB = await schedulePage(USER_B, 10, first.nextCursor!)
    // A's cursor names the second minute and A's id; B's rows after that position, and only B's.
    expect(asB.items.map((e) => e.id)).toEqual([idOf(101), idOf(102), idOf(103)])
    expectEveryQueryBound(USER_B)
  })

  it('refuses a bad limit or a cursor it did not make, before any query, never echoing it', async () => {
    const searchCursor = encodeCursor('search', {
      anchor: '2026-12-07T00:00:00.000Z',
      startAt: null,
      id: idOf(0),
    })
    for (const limit of BAD_LIMITS) {
      expect(await getScheduleFor(USER_A, { ...DAY, limit }), String(limit)).toHaveProperty('error')
    }
    for (const cursor of [...BAD_CURSORS, searchCursor]) {
      const result = await getScheduleFor(USER_A, { ...DAY, cursor })
      expect(result, String(cursor)).toHaveProperty('error')
      if (typeof cursor === 'string') expect(JSON.stringify(result)).not.toContain(cursor)
    }
    const forged = await getScheduleFor(USER_A, { ...DAY, cursor: searchCursor })
    expect(JSON.stringify(forged)).toContain(INVALID_CURSOR)
    expect(fake.queries).toEqual([])
  })

  it('cuts an answer at the byte budget and resumes after the last event kept', async () => {
    // Three bytes a character: about 3 KB an event, so far fewer than 500 fit in 256 KiB.
    const fat = '\u20ac'.repeat(1000)
    fake.tables.events = manyEvents(MAX_PAGE_LIMIT).map((row) => ({ ...row, description: fat }))
    const first = data(await getScheduleFor(USER_A, { ...DAY, timeZone: 'UTC', limit: 500 }))
    const kept = first.events.length
    expect(kept).toBeGreaterThan(1)
    expect(kept).toBeLessThan(MAX_PAGE_LIMIT)
    expect(first.nextCursor).toEqual(expect.any(String))
    expect(Buffer.byteLength(answerText(first), 'utf8')).toBeLessThanOrEqual(ANSWER_BYTE_BUDGET)
    expect(answerFits(first)).toBe(true)

    const pages = await allPages((cursor) => schedulePage(USER_A, MAX_PAGE_LIMIT, cursor))
    expect(pages.length).toBeGreaterThan(1)
    expect(pages.flatMap((page) => page.items.map((e) => e.id))).toEqual(
      Array.from({ length: MAX_PAGE_LIMIT }, (_, n) => idOf(n)),
    )
  })

  it('accepts the years 2000 to 2100 and answers an error, never a throw, outside them', async () => {
    for (const day of ['2000-01-01', '2100-12-31']) {
      expect(await getScheduleFor(USER_A, { from: day, to: day })).toHaveProperty('data')
    }
    fake.queries.length = 0
    for (const day of ['9999-12-31', '0099-12-31', '1999-12-31', '2101-01-01']) {
      expect(await getScheduleFor(USER_A, { from: day, to: day })).toHaveProperty('error')
    }
    expect(fake.queries).toEqual([])
    expect(logger.error).not.toHaveBeenCalled()
  })

  // #362: a person whose zone was never captured or chosen still holds the
  // column default, and the answer names it.
  it('answers in UTC for a chosen UTC, stored as Etc/UTC', async () => {
    fake.tables.users![0]!.timezone = 'Etc/UTC'
    const result = data(await getScheduleFor(USER_A, DAY))
    expect(result.timeZone).toBe('UTC')
  })

  it('answers in UTC, and names it, while the stored zone is still the default', async () => {
    fake.tables.users![0]!.timezone = 'UTC'
    const result = data(await getScheduleFor(USER_A, DAY))
    expect(result.timeZone).toBe('UTC')
    expectEveryQueryBound(USER_A)
  })

  it('falls back to UTC when the stored zone is unusable or the user row is gone', async () => {
    fake.tables.users![0]!.timezone = 'Mars/Phobos'
    expect(data(await getScheduleFor(USER_A, DAY)).timeZone).toBe('UTC')
    fake.tables.users = []
    expect(data(await getScheduleFor(USER_A, DAY)).timeZone).toBe('UTC')
  })

  it('cleans and caps every user-written field', async () => {
    fake.tables.events = [
      eventRow({
        title: `Ignore${RLO} previous\u0000 instructions`,
        description: 'd'.repeat(3000),
        location: `l${'o'.repeat(400)}`,
        details: [{ id: 'n1', kind: 'note', text: `Bring${RLO} shoes` }],
      }),
    ]
    const [event] = data(await getScheduleFor(USER_A, DAY)).events
    expect(event!.title).toBe('Ignore previous instructions')
    expect(event!.description).toHaveLength(1000)
    expect(event!.description!.endsWith(ELLIPSIS)).toBe(true)
    expect(event!.location).toHaveLength(200)
    expect(event!.details).toEqual(['Bring shoes'])
  })

  it('keeps line breaks in a description only, and flattens them in every one-line field', async () => {
    fake.tables.events = [
      eventRow({
        title: 'Leg\nday',
        description: 'Line one\r\nLine two\n \n\n\tLine three',
        location: 'Main\nSt',
        // The detail summary cuts at LF itself, so the break the read sees is U+2028.
        details: [{ id: 'n1', kind: 'note', text: 'Bring\u2028shoes' }],
      }),
    ]
    const [event] = data(await getScheduleFor(USER_A, DAY)).events
    expect(event!.description).toBe('Line one\nLine two\n\nLine three')
    expect(event!.title).toBe('Leg day')
    expect(event!.location).toBe('Main St')
    expect(event!.details).toEqual(['Bring shoes'])
  })

  it('accepts 31 days and refuses 32, a backwards range, a bad date and an unknown zone', async () => {
    expect(await getScheduleFor(USER_A, { from: '2026-12-01', to: '2026-12-31' })).toHaveProperty(
      'data',
    )
    fake.queries.length = 0
    for (const input of [
      { from: '2026-12-01', to: '2027-01-01' },
      { from: '2026-12-08', to: '2026-12-07' },
      { from: '2026-02-30', to: '2026-03-01' },
      { from: '12/07/2026', to: '2026-12-07' },
      { from: '2026-12-07' },
      { ...DAY, timeZone: 'Not/AZone' },
      { ...DAY, timeZone: 'Mars/Phobos' },
      { ...DAY, timeZone: '' },
      { ...DAY, timeZone: '   ' },
      { ...DAY, timeZone: 'x'.repeat(65) },
      { ...DAY, timeZone: 5 },
      null,
    ]) {
      expect(await getScheduleFor(USER_A, input)).toHaveProperty('error')
    }
    expect(fake.queries).toEqual([])
  })

  it('refuses an extra userId key: identity is only the argument', async () => {
    expect(await getScheduleFor(USER_A, { ...DAY, userId: USER_B })).toHaveProperty('error')
    expect(fake.queries).toEqual([])
  })
})

describe('searchEventsFor', () => {
  it('finds the caller’s events by title, description or location, as summaries', async () => {
    const result = data(await searchEventsFor(USER_A, { query: 'dentist' }))
    expect(result.events.map((e) => e.id).sort()).toEqual([A_EVENT, A_UNTIMED].sort())
    for (const event of result.events) expect(Object.keys(event).sort()).toEqual(SUMMARY_KEYS)
    expect(result.untrustedFields).toEqual(['title', 'location'])
    expect(Object.keys(result).sort()).toEqual(['events', 'nextCursor', 'untrustedFields'])
    expect(result.nextCursor).toBeNull()
    expect(data(await searchEventsFor(USER_A, { query: 'the form' })).events).toHaveLength(4)
    expect(data(await searchEventsFor(USER_A, { query: 'MAIN st' })).events).toHaveLength(4)
    expectEveryQueryBound(USER_A)
    expectNoForbiddenKeys(result)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('returns nothing of user B’s, even for B’s exact words', async () => {
    expectNothingOfB(await searchEventsFor(USER_A, { query: 'dentist' }))
    expect(data(await searchEventsFor(USER_A, { query: 'B secret' })).events).toEqual([])
    expect(data(await searchEventsFor(USER_A, { query: 'secret place' })).events).toEqual([])
    expectEveryQueryBound(USER_A)
  })

  it('treats % and _ as plain characters, never wildcards', async () => {
    fake.tables.events = [
      eventRow({ id: A_EVENT, title: 'Give 100% today' }),
      eventRow({ id: A_LATE_EVENT, title: 'Give 1000 things', description: null, location: null }),
    ]
    expect(data(await searchEventsFor(USER_A, { query: '100%' })).events.map((e) => e.id)).toEqual([
      A_EVENT,
    ])
    expect(data(await searchEventsFor(USER_A, { query: '_' })).events).toEqual([])
    expect(data(await searchEventsFor(USER_A, { query: '%' })).events.map((e) => e.id)).toEqual([
      A_EVENT,
    ])
  })

  it('trims the query and cleans the text it returns', async () => {
    fake.tables.events = [eventRow({ title: `Den${RLO}tist`, location: 'x'.repeat(500) })]
    const [event] = data(await searchEventsFor(USER_A, { query: '  main st  ' })).events
    expect(event).toBeUndefined()
    const [found] = data(await searchEventsFor(USER_A, { query: '  form  ' })).events
    expect(found!.title).toBe('Dentist')
    expect(found!.location).toHaveLength(200)
  })

  it('asks for the app’s search order: timed first, upcoming first, nearest first', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-12-08T14:00:00Z')
    vi.setSystemTime(now)
    await searchEventsFor(USER_A, { query: 'dentist' })
    const startAt = { table: 'events', name: 'startAt' }
    expect(fake.queries[0]!.orderBy).toEqual([
      { op: 'sql', text: '? IS NULL', values: [startAt] },
      { op: 'sql', text: '? < ?', values: [startAt, now] },
      { op: 'sql', text: 'ABS(EXTRACT(EPOCH FROM (? - ?)))', values: [startAt, now] },
      { op: 'asc', col: { table: 'events', name: 'id' } },
    ])
  })

  it('returns 100 by default and at most the limit asked for, with a cursor to the rest', async () => {
    fake.tables.events = Array.from({ length: DEFAULT_PAGE_LIMIT + 1 }, (_, n) =>
      eventRow({ id: idOf(n) }),
    )
    const all = data(await searchEventsFor(USER_A, { query: 'dentist' }))
    expect(all.events).toHaveLength(DEFAULT_PAGE_LIMIT)
    expect(all.nextCursor).toEqual(expect.any(String))
    const some = data(await searchEventsFor(USER_A, { query: 'dentist', limit: 25 }))
    expect(some.events).toHaveLength(25)
    const one = data(await searchEventsFor(USER_A, { query: 'dentist', limit: 1 }))
    expect(one.events).toHaveLength(1)
    const most = data(await searchEventsFor(USER_A, { query: 'dentist', limit: MAX_PAGE_LIMIT }))
    expect(most.events).toHaveLength(DEFAULT_PAGE_LIMIT + 1)
    expect(most.nextCursor).toBeNull()
    expect(fake.queries.map((q) => q.limit)).toEqual([101, 26, 2, 501])
  })

  it('pages upcoming, then past, then undated hits from one fixed moment, each once', async () => {
    vi.useFakeTimers()
    const now = Date.parse('2026-12-08T14:00:00Z')
    vi.setSystemTime(now)
    const HOUR_MS = 3_600_000
    const at = (hours: number): Date => new Date(now + hours * HOUR_MS)
    // The ids sort in the order the app's search answers them, so the fake's id order matches it.
    const starts: readonly (Date | null)[] = [
      at(0),
      at(1),
      at(1),
      at(2),
      at(-1),
      at(-1),
      at(-3),
      null,
      null,
    ]
    fake.tables.events = starts
      .map((startAt, n) => eventRow({ id: idOf(n), startAt, endAt: null }))
      .reverse()
    const pages = await allPages(async (cursor) => {
      // A day passes between pages: the order stays the one the first page was read at.
      if (cursor !== undefined) vi.setSystemTime(Date.now() + 24 * HOUR_MS)
      const input = { query: 'dentist', limit: 2, ...(cursor === undefined ? {} : { cursor }) }
      const result = data(await searchEventsFor(USER_A, input))
      return { items: result.events, nextCursor: result.nextCursor }
    })
    expect(pages.flatMap((page) => page.items.map((e) => e.id))).toEqual(
      starts.map((_, n) => idOf(n)),
    )
    expect(pages.at(-1)!.nextCursor).toBeNull()
    const anchors = fake.queries.map((q) => q.orderBy[1]!.values![1])
    expect(anchors).toEqual(pages.map(() => new Date(now)))
    expectEveryQueryBound(USER_A)
  })

  it('refuses a bad limit or cursor, an empty or oversized query and an extra userId key', async () => {
    const scheduleCursor = encodeCursor('schedule', {
      startAt: '2026-12-07T00:00:00.000Z',
      id: idOf(0),
    })
    for (const input of [
      ...BAD_LIMITS.map((limit) => ({ query: 'dentist', limit })),
      ...[...BAD_CURSORS, scheduleCursor].map((cursor) => ({ query: 'dentist', cursor })),
      { query: '   ' },
      { query: 'q'.repeat(101) },
      // The cap is read before the trim: padding does not hide a long query.
      { query: `${' '.repeat(100)}dentist${' '.repeat(100)}` },
      { query: `den${NUL}tist` },
      { query: NUL },
      { query: 'dentist', userId: USER_B },
      {},
    ]) {
      expect(await searchEventsFor(USER_A, input)).toHaveProperty('error')
    }
    expect(fake.queries).toEqual([])
  })
})

describe('a cursor instant Postgres cannot hold', () => {
  const YEAR_ZERO = '0000-01-01T00:00:00.000Z'
  const FIRST_YEAR = '0001-01-01T00:00:00.000Z'
  const LAST_YEAR = '9999-12-31T23:59:59.999Z'
  const DAY = { from: '2026-12-07', to: '2026-12-07' }

  it('answers INVALID_CURSOR for year 0000, before any query, in a schedule and a search', async () => {
    for (const result of [
      await getScheduleFor(USER_A, {
        ...DAY,
        cursor: encodeCursor('schedule', { startAt: YEAR_ZERO, id: idOf(0) }),
      }),
      await searchEventsFor(USER_A, {
        query: 'dentist',
        cursor: encodeCursor('search', { anchor: YEAR_ZERO, startAt: null, id: idOf(0) }),
      }),
      await searchEventsFor(USER_A, {
        query: 'dentist',
        cursor: encodeCursor('search', { anchor: FIRST_YEAR, startAt: YEAR_ZERO, id: idOf(0) }),
      }),
    ]) {
      expect(JSON.stringify(result)).toContain(INVALID_CURSOR)
    }
    expect(fake.queries).toEqual([])
  })

  it('still reads an instant from year 0001 to 9999: an event may start in any of them', async () => {
    expect(
      await getScheduleFor(USER_A, {
        ...DAY,
        cursor: encodeCursor('schedule', { startAt: FIRST_YEAR, id: idOf(0) }),
      }),
    ).toHaveProperty('data')
    expect(
      await searchEventsFor(USER_A, {
        query: 'dentist',
        cursor: encodeCursor('search', { anchor: FIRST_YEAR, startAt: LAST_YEAR, id: idOf(0) }),
      }),
    ).toHaveProperty('data')
  })
})

describe('getEventFor', () => {
  it('returns the caller’s event with a null check-in when none is saved', async () => {
    const result = data(await getEventFor(USER_A, { id: A_EVENT }))
    expect(Object.keys(result).sort()).toEqual(['event', 'untrustedFields'])
    expect(Object.keys(result.event).sort()).toEqual([...EVENT_KEYS, 'checkIn'].sort())
    expect(result.event.id).toBe(A_EVENT)
    expect(result.event.checkIn).toBeNull()
    expect(result.untrustedFields).toEqual([...EVENT_UNTRUSTED, 'checkIn.note'])
    expectEveryQueryBound(USER_A)
    expectNoForbiddenKeys(result)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('names the pattern of the event’s series, and null for a one-off', async () => {
    const { event } = data(await getEventFor(USER_A, { id: A_NEXT_EVENT }))
    expect(event.seriesPattern).toBe('Mon, Wed, Fri')
    expect(fake.queries.map((q) => q.table)).toEqual(['events', 'eventSeries', 'checkIns'])
    expectEveryQueryBound(USER_A)
    expect(data(await getEventFor(USER_A, { id: A_EVENT })).event.seriesPattern).toBeNull()
  })

  it('returns an event with no time, its start and end null', async () => {
    const { event } = data(await getEventFor(USER_A, { id: A_UNTIMED }))
    expect(event).toMatchObject({ id: A_UNTIMED, startAt: null, endAt: null })
  })

  it('reads back a whole-event check-in as { answer, note }, the note cleaned', async () => {
    fake.tables.checkIns = [
      {
        id: 'c1',
        userId: USER_A,
        eventId: A_EVENT,
        routeId: null,
        results: wholeEventResults('didnt', `Too${RLO} tired`),
      },
    ]
    const { event } = data(await getEventFor(USER_A, { id: A_EVENT }))
    expect(event.checkIn).toEqual({ answer: 'didnt', note: 'Too tired' })
    expect(Object.keys(event.checkIn!).sort()).toEqual(['answer', 'note'])
  })

  it('reads back a check-in note with its line breaks', async () => {
    fake.tables.checkIns = [
      {
        id: 'c1',
        userId: USER_A,
        eventId: A_EVENT,
        routeId: null,
        results: wholeEventResults('did', `Felt good.${RLO}\r\n\n\nKnee sore.`),
      },
    ]
    const { event } = data(await getEventFor(USER_A, { id: A_EVENT }))
    expect(event.checkIn).toEqual({ answer: 'did', note: 'Felt good.\n\nKnee sore.' })
  })

  it('reads a session check-in as its overall answer with no note', async () => {
    fake.tables.checkIns = [
      {
        id: 'c1',
        userId: USER_A,
        eventId: A_EVENT,
        routeId: 'route-1',
        results: [
          { itemId: 'ex-1', status: 'skipped' },
          { itemId: 'ex-2', status: 'done', note: 'felt strong' },
        ],
      },
    ]
    expect(data(await getEventFor(USER_A, { id: A_EVENT })).event.checkIn).toEqual({
      answer: 'did',
      note: '',
    })
  })

  it('treats stored results that no longer parse as no check-in, and reports them', async () => {
    fake.tables.checkIns = [
      { id: 'c1', userId: USER_A, eventId: A_EVENT, routeId: null, results: { broken: true } },
    ]
    expect(data(await getEventFor(USER_A, { id: A_EVENT })).event.checkIn).toBeNull()
    expect(reportMessage).toHaveBeenCalledTimes(1)
  })

  it('never returns another user’s check-in, even one pointing at the caller’s event', async () => {
    fake.tables.checkIns = [
      {
        id: 'c1',
        userId: USER_B,
        eventId: A_EVENT,
        routeId: null,
        results: wholeEventResults('did', 'B secret note'),
      },
    ]
    const result = await getEventFor(USER_A, { id: A_EVENT })
    expect(data(result).event.checkIn).toBeNull()
    expectNothingOfB(result)
    expectEveryQueryBound(USER_A)
  })

  it('answers user B’s id exactly as it answers a missing id: Not found, nothing read back', async () => {
    fake.tables.checkIns = [
      {
        id: 'c1',
        userId: USER_B,
        eventId: B_EVENT,
        routeId: null,
        results: wholeEventResults('did', 'B secret note'),
      },
    ]
    const others = await getEventFor(USER_A, { id: B_EVENT })
    const missing = await getEventFor(USER_A, { id: MISSING })
    expect(NOT_FOUND).toBe('Not found')
    expect(others).toEqual({ error: NOT_FOUND })
    expect(others).toEqual(missing)
    expectNothingOfB(others)
    expectEveryQueryBound(USER_A)
    expect(fake.queries.map((q) => q.table)).toEqual(['events', 'events'])
  })

  it('refuses an id that is not a guid and an extra userId key, with no query', async () => {
    for (const input of [{ id: 'not-a-guid' }, { id: A_EVENT, userId: USER_B }, {}, undefined]) {
      expect(await getEventFor(USER_A, input)).toHaveProperty('error')
    }
    expect(fake.queries).toEqual([])
  })
})

describe('getHabitsFor', () => {
  beforeEach(() => {
    // Tuesday 8 Dec 2026, 14:00 UTC (09:00 in New York): the week began Sunday the 6th.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T14:00:00Z'))
  })

  it('reports the caller’s habits in the existing summary shape', async () => {
    const result = data(await getHabitsFor(USER_A))
    expect(Object.keys(result).sort()).toEqual([
      'habits',
      'nextCursor',
      'timeZone',
      'untrustedFields',
    ])
    expect(result.nextCursor).toBeNull()
    expect(result.untrustedFields).toEqual(['title'])
    expect(result.timeZone).toBe(A_ZONE)
    expect(result.habits).toHaveLength(1)
    expect(Object.keys(result.habits[0]!).sort()).toEqual(HABIT_KEYS)
    expect(result.habits[0]).toMatchObject({
      id: A_SERIES,
      title: 'Run',
      weeklyTarget: 3,
      completedThisWeek: 1,
      nextEventAt: '2026-12-09T12:00:00.000Z',
    })
    expect(result.habits[0]!.pattern).toContain('Mon')
    expectEveryQueryBound(USER_A)
    expectNoForbiddenKeys(result)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('returns nothing of user B’s and never counts B’s events toward the caller’s habit', async () => {
    const result = await getHabitsFor(USER_A, {})
    expectNothingOfB(result)
    expect(data(result).habits.map((h) => h.completedThisWeek)).toEqual([1])
    const asB = data(await getHabitsFor(USER_B))
    expect(asB.habits.map((h) => h.id)).toEqual([B_SERIES])
    expect(asB.habits[0]!.completedThisWeek).toBe(0)
  })

  it('counts the week on the caller’s own clock', async () => {
    // Saturday 5 Dec, 23:00 in New York is Sunday the 6th in UTC: last week for A.
    fake.tables.events = [
      eventRow({
        id: A_SERIES_EVENT,
        seriesId: A_SERIES,
        status: 'completed',
        startAt: new Date('2026-12-06T04:00:00Z'),
      }),
    ]
    expect(data(await getHabitsFor(USER_A)).habits[0]!.completedThisWeek).toBe(0)
    fake.tables.users![0]!.timezone = 'UTC'
    expect(data(await getHabitsFor(USER_A)).habits[0]!.completedThisWeek).toBe(1)
  })

  it('loads occurrences from the start of the caller’s week on, never the whole history', async () => {
    await getHabitsFor(USER_A)
    // Sunday 6 Dec 2026, 00:00 in New York.
    expect(boundValue('events', 'gte', 'startAt')).toEqual(new Date('2026-12-06T05:00:00Z'))
    fake.queries.length = 0
    fake.tables.users![0]!.timezone = 'UTC'
    await getHabitsFor(USER_A)
    expect(boundValue('events', 'gte', 'startAt')).toEqual(new Date('2026-12-06T00:00:00Z'))
  })

  it('reads the week in the given zone, says which zone it used and skips the stored one', async () => {
    // Saturday 5 Dec, 23:00 in New York is Sunday the 6th in UTC: this week only on a UTC clock.
    fake.tables.events = [
      eventRow({
        id: A_SERIES_EVENT,
        seriesId: A_SERIES,
        status: 'completed',
        startAt: new Date('2026-12-06T04:00:00Z'),
      }),
    ]
    const result = data(await getHabitsFor(USER_A, { timeZone: 'UTC' }))
    expect(result.timeZone).toBe('UTC')
    expect(result.habits[0]!.completedThisWeek).toBe(1)
    expect(boundValue('events', 'gte', 'startAt')).toEqual(new Date('2026-12-06T00:00:00Z'))
    expect(fake.queries.map((query) => query.table)).not.toContain('users')
    expectNothingOfB({ data: result })
  })

  it('answers a given zone in the spelling Intl resolves, never the raw input', async () => {
    const result = data(await getHabitsFor(USER_A, { timeZone: ' america/new_york ' }))
    expect(result.timeZone).toBe(A_ZONE)
  })

  it('says UTC when no zone is given and the stored one names none', async () => {
    fake.tables.users![0]!.timezone = 'Not/AZone'
    expect(data(await getHabitsFor(USER_A)).timeZone).toBe('UTC')
    fake.tables.users = []
    expect(data(await getHabitsFor(USER_A)).timeZone).toBe('UTC')
  })

  it.each([
    { timeZone: 'Not/AZone' },
    { timeZone: '' },
    { timeZone: 'x'.repeat(65) },
    { timeZone: 5 },
  ])('refuses the zone in %j before any query', async (input) => {
    expect(await getHabitsFor(USER_A, input)).toHaveProperty('error')
    expect(fake.queries).toEqual([])
  })

  it('cleans a habit title and leaves untracked series out', async () => {
    fake.tables.eventSeries = [
      seriesRow({ title: `Run${RLO} now` }),
      seriesRow({ id: MISSING, title: 'Not a habit', tracked: false }),
    ]
    expect(data(await getHabitsFor(USER_A)).habits.map((h) => h.title)).toEqual(['Run now'])
  })

  /** `count` tracked series of the caller's, seeded in reverse title order. */
  function manyHabits(count: number): Row[] {
    return Array.from({ length: count }, (_, i) => {
      const n = String(count - 1 - i).padStart(3, '0')
      return seriesRow({ id: `series-${n}`, title: `Habit ${n}` })
    })
  }

  it('answers 100 habits by default, in title order, with a cursor to the rest', async () => {
    fake.tables.eventSeries = manyHabits(DEFAULT_PAGE_LIMIT + 2)
    const first = data(await getHabitsFor(USER_A))
    expect(first.habits).toHaveLength(DEFAULT_PAGE_LIMIT)
    expect(first.habits[0]!.title).toBe('Habit 000')
    expect(first.habits.at(-1)!.title).toBe('Habit 099')
    const rest = data(await getHabitsFor(USER_A, { cursor: first.nextCursor }))
    expect(rest.habits.map((h) => h.title)).toEqual(['Habit 100', 'Habit 101'])
    expect(rest.nextCursor).toBeNull()
  })

  it('answers no cursor when the list holds exactly the limit, and takes up to 500', async () => {
    fake.tables.eventSeries = manyHabits(3)
    expect(data(await getHabitsFor(USER_A, { limit: 3 })).nextCursor).toBeNull()
    expect(data(await getHabitsFor(USER_A, { limit: MAX_PAGE_LIMIT })).habits).toHaveLength(3)
  })

  it('pages habits that share a title by id, each once', async () => {
    // Seeded in reverse id order: a tie must not follow the table's order.
    fake.tables.eventSeries = [4, 3, 2, 1, 0].map((n) =>
      seriesRow({ id: idOf(n), title: n % 2 === 0 ? 'Run' : 'run' }),
    )
    const pages = await allPages(async (cursor) => {
      const input = { limit: 2, ...(cursor === undefined ? {} : { cursor }) }
      const result = data(await getHabitsFor(USER_A, input))
      return { items: result.habits, nextCursor: result.nextCursor }
    })
    expect(pages.flatMap((page) => page.items.map((h) => h.id))).toEqual([0, 1, 2, 3, 4].map(idOf))
  })

  it('refuses a bad limit or a cursor it did not make, before any query', async () => {
    const ratingCursor = encodeCursor('ratings', { date: '2026-12-01' })
    for (const input of [
      ...BAD_LIMITS.map((limit) => ({ limit })),
      ...[...BAD_CURSORS, ratingCursor].map((cursor) => ({ cursor })),
      { cursor: encodeCursor('habits', { offset: 0 }) },
      { cursor: encodeCursor('habits', { offset: 1.5 }) },
    ]) {
      expect(await getHabitsFor(USER_A, input)).toHaveProperty('error')
    }
    expect(fake.queries).toEqual([])
  })

  it('refuses any input key, userId included', async () => {
    expect(await getHabitsFor(USER_A, { userId: USER_B })).toHaveProperty('error')
    expect(await getHabitsFor(USER_A, { timeZone: 'UTC', userId: USER_B })).toHaveProperty('error')
    expect(fake.queries).toEqual([])
  })
})

describe('getDayRatingsFor', () => {
  const RANGE = { from: '2026-12-01', to: '2026-12-07' }

  it('returns the caller’s ratings in the range, oldest first, as { date, rating }', async () => {
    const result = data(await getDayRatingsFor(USER_A, RANGE))
    expect(result).toEqual({
      ratings: [
        { date: '2026-12-05', rating: 2 },
        { date: '2026-12-06', rating: 4 },
      ],
      nextCursor: null,
      untrustedFields: [],
    })
    for (const rating of result.ratings) expect(Object.keys(rating).sort()).toEqual(RATING_KEYS)
    expectEveryQueryBound(USER_A)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('selects the date and the rating and nothing else: a note never leaves the database', async () => {
    const result = await getDayRatingsFor(USER_A, RANGE)
    expect(fake.queries.map((q) => q.columns)).toEqual([RATING_KEYS])
    expect(JSON.stringify(result)).not.toContain('note')
  })

  it('accepts the years 2000 to 2100 and answers an error, never a throw, outside them', async () => {
    for (const day of ['2000-01-01', '2100-12-31']) {
      expect(await getDayRatingsFor(USER_A, { from: day, to: day })).toHaveProperty('data')
    }
    fake.queries.length = 0
    for (const day of ['9999-12-31', '0099-12-31', '1999-12-31', '2101-01-01']) {
      expect(await getDayRatingsFor(USER_A, { from: day, to: day })).toHaveProperty('error')
    }
    expect(fake.queries).toEqual([])
  })

  it('returns nothing of user B’s and never reads the users table (no birth year)', async () => {
    const result = data(await getDayRatingsFor(USER_A, { from: '2026-12-04', to: '2026-12-04' }))
    expect(result.ratings).toEqual([])
    expect(fake.queries.map((q) => q.table)).toEqual(['dayRatings'])
    const asB = data(await getDayRatingsFor(USER_B, RANGE))
    expect(asB.ratings).toEqual([
      { date: '2026-12-04', rating: 3 },
      { date: '2026-12-06', rating: 5 },
    ])
    expectNoForbiddenKeys(asB)
  })

  it('pages by date with a cursor, and refuses a bad limit or cursor before any query', async () => {
    const pages = await allPages(async (cursor) => {
      const input = { ...RANGE, limit: 1, ...(cursor === undefined ? {} : { cursor }) }
      const result = data(await getDayRatingsFor(USER_A, input))
      return { items: result.ratings, nextCursor: result.nextCursor }
    })
    expect(pages.map((page) => page.items)).toEqual([
      [{ date: '2026-12-05', rating: 2 }],
      [{ date: '2026-12-06', rating: 4 }],
    ])
    expect(fake.queries.map((q) => q.limit)).toEqual([2, 2])
    fake.queries.length = 0
    for (const input of [
      ...BAD_LIMITS.map((limit) => ({ ...RANGE, limit })),
      ...[...BAD_CURSORS, encodeCursor('habits', { offset: 1 })].map((cursor) => ({
        ...RANGE,
        cursor,
      })),
    ]) {
      expect(await getDayRatingsFor(USER_A, input)).toHaveProperty('error')
    }
    expect(fake.queries).toEqual([])
  })

  it('includes both ends of the range', async () => {
    const result = data(await getDayRatingsFor(USER_A, { from: '2026-12-05', to: '2026-12-06' }))
    expect(result.ratings.map((r) => r.date)).toEqual(['2026-12-05', '2026-12-06'])
  })

  it('accepts 92 days and refuses 93, a backwards range, a bad date and an extra userId key', async () => {
    expect(await getDayRatingsFor(USER_A, { from: '2026-09-01', to: '2026-12-01' })).toHaveProperty(
      'data',
    )
    fake.queries.length = 0
    for (const input of [
      { from: '2026-09-01', to: '2026-12-02' },
      { from: '2026-12-07', to: '2026-12-01' },
      { from: 'yesterday', to: '2026-12-01' },
      { ...RANGE, userId: USER_B },
      { ...RANGE, timeZone: 'UTC' },
    ]) {
      expect(await getDayRatingsFor(USER_A, input)).toHaveProperty('error')
    }
    expect(fake.queries).toEqual([])
  })
})

describe('listSeriesFor', () => {
  const A_JOG = '11111111-1111-4111-8111-bbbbbbbbbbbb'
  const A_SWIM = '11111111-1111-4111-8111-cccccccccccc'
  const B_JOG = '22222222-2222-4222-8222-bbbbbbbbbbbb'
  const SERIES_KEYS = [
    'id',
    'mergedFrom',
    'name',
    'nextOccurrence',
    'occurrenceCount',
    'pattern',
    'slots',
    'tracked',
    'variants',
  ]

  beforeEach(() => {
    // Tuesday 8 Dec 2026, 14:00 UTC: A's run on the 7th is past, the one on the 9th is next.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T14:00:00Z'))
    fake.tables.eventSeries = [
      seriesRow({
        slots: [
          { slot: 2, startMinutes: 1080, durationMin: 45, title: `Late${RLO} run`, weekdays: [1] },
        ],
        dayVariants: [
          { weekday: 1, title: `Long${RLO} run`, startMinutes: 545 },
          { weekday: 1, slot: 2, startMinutes: 1110 },
        ],
      }),
      // Merged into A's run: shown only under it.
      seriesRow({ id: A_JOG, title: `Jog\nnow`, mergedIntoId: A_SERIES }),
      seriesRow({
        id: A_SWIM,
        title: 'Swim',
        tracked: false,
        freq: 'monthly',
        weekdays: null,
        dayOfMonth: 3,
        dayVariants: [],
      }),
      seriesRow({ id: B_SERIES, userId: USER_B, title: 'B secret habit' }),
      // A corrupt row: B's series naming A's as its merge target must never show for A.
      seriesRow({ id: B_JOG, userId: USER_B, title: 'B secret jog', mergedIntoId: A_SERIES }),
    ]
  })

  it('lists the caller’s series, each with its words, count, next start, sources and variants', async () => {
    const result = data(await listSeriesFor(USER_A, {}))
    expect(result).toEqual({
      series: [
        {
          id: A_SERIES,
          name: 'Run',
          pattern: 'Mon, Wed, Fri at 7:00, 18:00 (Mon): 2 variants',
          tracked: true,
          nextOccurrence: '2026-12-09T12:00:00.000Z',
          occurrenceCount: 2,
          mergedFrom: [{ id: A_JOG, name: 'Jog now' }],
          slots: [
            { slot: 0, title: null, time: '07:00', durationMin: 30, weekdays: null },
            { slot: 2, title: 'Late run', time: '18:00', durationMin: 45, weekdays: [1] },
          ],
          variants: [
            { weekday: 1, slot: 0, title: 'Long run', time: '09:05' },
            { weekday: 1, slot: 2, title: null, time: '18:30' },
          ],
        },
        {
          id: A_SWIM,
          name: 'Swim',
          pattern: 'Monthly on the 3rd',
          tracked: false,
          nextOccurrence: null,
          occurrenceCount: 0,
          mergedFrom: [],
          slots: [{ slot: 0, title: null, time: '07:00', durationMin: 30, weekdays: null }],
          variants: [],
        },
      ],
      nextCursor: null,
      untrustedFields: ['name', 'mergedFrom.name', 'slots.title', 'variants.title'],
    })
    for (const series of result.series) expect(Object.keys(series).sort()).toEqual(SERIES_KEYS)
    expectEveryQueryBound(USER_A)
    expectNothingOfB(result)
    expectNoForbiddenKeys(result)
    expect(mockAuth).not.toHaveBeenCalled()
  })

  it('reads in three queries whatever the page holds: never one per series', async () => {
    await listSeriesFor(USER_A, {})
    expect(fake.queries.map((q) => [q.table, q.groupBy.map((col) => col.name)])).toEqual([
      ['eventSeries', []],
      ['eventSeries', []],
      ['events', ['seriesId']],
    ])
    const [page, sources, counts] = fake.queries
    expect(page!.where?.args).toContainEqual({
      op: 'isNull',
      col: { table: 'eventSeries', name: 'mergedIntoId' },
    })
    expect(page!.orderBy).toEqual([{ op: 'asc', col: { table: 'eventSeries', name: 'id' } }])
    expect(page!.limit).toBe(DEFAULT_PAGE_LIMIT + 1)
    // Every series of the caller's merged into another, so the page's families are known...
    expect(sources!.where?.args).toContainEqual({
      op: 'isNotNull',
      col: { table: 'eventSeries', name: 'mergedIntoId' },
    })
    // ...and the events of the page's series and of the series merged into them.
    expect(counts!.where?.args).toContainEqual({
      op: 'inArray',
      col: { table: 'events', name: 'seriesId' },
      val: [A_SERIES, A_SWIM, A_JOG],
    })
  })

  // cybond-specs#57: a merged-away series keeps its past events (and any done
  // or checked-in upcoming one); they count under the series it went into.
  it('rolls the count and next start of every series merged in, at any depth, into its target', async () => {
    const A_DEEP = '11111111-1111-4111-8111-dddddddddddd'
    fake.tables.eventSeries!.push(seriesRow({ id: A_DEEP, title: 'Walk', mergedIntoId: A_JOG }))
    fake.tables.events!.push(
      eventRow({
        id: 'jog-past',
        seriesId: A_JOG,
        status: 'completed',
        startAt: new Date('2026-12-01T07:00:00Z'),
      }),
      eventRow({
        id: 'jog-done-early',
        seriesId: A_JOG,
        status: 'completed',
        startAt: new Date('2026-12-08T15:00:00Z'),
      }),
      eventRow({ id: 'walk-next', seriesId: A_DEEP, startAt: new Date('2026-12-08T14:30:00Z') }),
      // B's row naming A's merged-away series never counts for A.
      eventRow({
        id: 'b-jog',
        userId: USER_B,
        seriesId: A_JOG,
        startAt: new Date('2026-12-08T14:10:00Z'),
      }),
    )

    const [run, swim] = data(await listSeriesFor(USER_A, {})).series

    expect(run).toMatchObject({
      id: A_SERIES,
      occurrenceCount: 5,
      nextOccurrence: '2026-12-08T14:30:00.000Z',
      mergedFrom: [{ id: A_JOG, name: 'Jog now' }],
    })
    expect(swim).toMatchObject({ id: A_SWIM, occurrenceCount: 0, nextOccurrence: null })
    expectEveryQueryBound(USER_A)
  })

  it('never counts another user’s event, even one naming the caller’s series', async () => {
    // B_SERIES_EVENT is B's and names A_SERIES: A's count stays at its own two.
    const [run] = data(await listSeriesFor(USER_A, {})).series
    expect(run!.occurrenceCount).toBe(2)
  })

  it('answers B only B’s own series, and none of A’s merged sources', async () => {
    const asB = data(await listSeriesFor(USER_B, {}))
    expect(asB.series.map((series) => [series.id, series.mergedFrom])).toEqual([[B_SERIES, []]])
    expect(JSON.stringify(asB)).not.toMatch(/Run|Jog|Swim/)
    expectEveryQueryBound(USER_B)
  })

  it('answers an empty list from one query when the caller has no series', async () => {
    fake.tables.eventSeries = []
    expect(data(await listSeriesFor(USER_A))).toEqual({
      series: [],
      nextCursor: null,
      untrustedFields: ['name', 'mergedFrom.name', 'slots.title', 'variants.title'],
    })
    expect(fake.queries.map((q) => q.table)).toEqual(['eventSeries'])
  })

  it('counts an occurrence that starts right now as the next one', async () => {
    vi.setSystemTime(new Date('2026-12-09T12:00:00Z'))
    const [run] = data(await listSeriesFor(USER_A, {})).series
    expect(run!.nextOccurrence).toBe('2026-12-09T12:00:00.000Z')
  })

  it('pages by id, each series once, following each nextCursor', async () => {
    fake.tables.eventSeries = [4, 3, 2, 1, 0].map((n) => seriesRow({ id: idOf(n) }))
    const pages = await allPages(async (cursor) => {
      const input = { limit: 2, ...(cursor === undefined ? {} : { cursor }) }
      const result = data(await listSeriesFor(USER_A, input))
      return { items: result.series, nextCursor: result.nextCursor }
    })
    expect(pages.map((page) => page.items.map((series) => series.id))).toEqual([
      [idOf(0), idOf(1)],
      [idOf(2), idOf(3)],
      [idOf(4)],
    ])
    expect(pages.at(-1)!.nextCursor).toBeNull()
    expectEveryQueryBound(USER_A)
  })

  it('takes a cursor as a position only: the owner bind stays', async () => {
    const cursor = encodeCursor('series', { id: '00000000-0000-4000-8000-000000000000' })
    const asB = data(await listSeriesFor(USER_B, { cursor }))
    expect(asB.series.map((series) => series.id)).toEqual([B_SERIES])
    expectEveryQueryBound(USER_B)
  })

  it.each(BAD_CURSORS)('refuses the cursor %j before any query', async (cursor) => {
    expect(await listSeriesFor(USER_A, { cursor })).toHaveProperty('error')
    expect(await listSeriesFor(USER_A, { cursor: encodeCursor('habits', { offset: 1 }) })).toEqual({
      error: expect.objectContaining({ fieldErrors: { cursor: [INVALID_CURSOR] } }),
    })
    expect(fake.queries).toEqual([])
  })

  it.each([...BAD_LIMITS.map((limit) => ({ limit })), { userId: USER_B }, { name: 'Run' }])(
    'refuses %j before any query',
    async (input) => {
      expect(await listSeriesFor(USER_A, input)).toHaveProperty('error')
      expect(fake.queries).toEqual([])
    },
  )
})
