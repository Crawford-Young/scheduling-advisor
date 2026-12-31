// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The fixed rule against a check-in (cybond-specs#37). `log_check_in` may set
// a fixed occurrence that has started to `completed`. If the rule counted only
// upcoming pending occurrences, a completed one would not count, and a series
// delete or edit would then go through. And a `didnt` sets an event back to
// `pending`, which is what the app's TTL sweep deletes once it is old enough:
// the check-in window keeps an agent from doing that to an old event. The
// tools run here over a real drizzle query builder on the pg-proxy driver, so
// each case reads the SQL that would reach Postgres; `respond` plays the
// database.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({ resolveSharingFor: vi.fn() }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql, params }
    proxy.calls.push(call)
    return { rows: proxy.respond(call) }
  })
  // pg-proxy has no batch: this one sends its statements in order, as
  // neon-http's one transaction request does (the series move, #446, and the
  // series delete, #447).
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import { SERIES_PARTLY_DELETED } from '@/lib/schemas/event-bulk'
import { CHECK_IN_WINDOW_ERROR, FIXED_DIDNT_ERROR } from '@/server/core/check-ins'
import { deleteEventFor } from '@/server/core/events'
import { checkedActor, type McpActor } from '@/server/mcp/actor'
import type { McpTool } from '@/server/mcp/tool'
import {
  FIXED_EVENT_MESSAGE,
  GOAL_CHECK_IN_SCOPE_MESSAGE,
  GOAL_DONE_EVENT_MESSAGE,
  REOPEN_SCOPE_MESSAGE,
  WRITE_FAILED,
  WRITE_TOOLS,
} from '@/server/mcp/write-tools'

/** The monotonic series stamp every series write stores (#473). */
const SERIES_STAMP_SQL =
  'greatest(now() at time zone \'utc\', "event_series"."updated_at" + interval \'1 millisecond\')'

const USER = '0a000000-0000-4000-8000-00000000000a'
/** The event the agent names: an occurrence of the series that is not fixed. */
const NAMED = '11111111-1111-4111-8111-111111111111'
/** Another occurrence of the same series: fixed, and then checked in. */
const FIXED_OCCURRENCE = '22222222-2222-4222-8222-222222222222'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const ACTOR: McpActor = checkedActor({
  userId: USER,
  grantId: 'grant-1',
  clientName: 'client',
  scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
  timeZone: 'UTC',
  planActive: true,
})

/** "No fixed occurrence of this series", as it must read inside a write: no status, no time. */
const NO_FIXED_OCCURRENCE = [
  'not exists (select "id" from "events" where (',
  '"events"."series_id" = ? and "events"."user_id" = ? and "events"."fixed" = ?))',
].join('')
const NO_FIXED_OCCURRENCE_IN_EDIT = [
  'not exists (select "id" from "events" where (',
  '"events"."user_id" = ? and "events"."series_id" = ? and "events"."fixed" = ?))',
].join('')
const NO_FIXED_SERIES_ROW = [
  'not exists (select "id" from "event_series" where ((',
  '"event_series"."id" = ? and "event_series"."user_id" = ?) and "event_series"."fixed" = ?))',
].join('')
/** "No check-in names this row" (#795): a checked-in upcoming row stays a one-off. */
const NO_CHECK_IN =
  'not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")'
const UPCOMING_PENDING = [
  '("events"."series_id" = ? and "events"."user_id" = ?',
  ' and "events"."status" = ? and "events"."start_at" > ?)',
].join('')
const EDIT_TARGETS = [
  '("events"."user_id" = ? and "events"."series_id" = ?',
  ' and ("events"."id" = ? or ("events"."status" = ? and "events"."start_at" > ?)))',
].join('')

function tool(name: string): McpTool {
  const found = WRITE_TOOLS.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`no tool ${name}`)
  return found
}

/** A statement with its numbered placeholders made one mark, so a case can read its shape. */
function shape(sql: string): string {
  return sql.replaceAll(/\$\d+/g, '?')
}

function statements(start: string): string[] {
  return proxy.calls.filter((call) => call.sql.startsWith(start)).map((call) => shape(call.sql))
}

/** The reads every series write makes first, answered for a series with no fixed row in sight. */
function readsOfAFreeSeries({ sql }: Call): unknown[][] | undefined {
  if (sql.startsWith('select "series_id", "fixed" from "events"')) return [[SERIES, false]]
  // The guard's read of the series row: its fixed flag, then the rule its words come from.
  if (sql.startsWith('select "fixed", "freq"')) {
    return [[false, 'weekly', [2], null, null, null, null, []]]
  }
  if (sql.startsWith('select "series_id", "start_at"')) {
    return [[SERIES, '2027-01-05 10:00:00+00', '2027-01-05 11:00:00+00', false, false, 0]]
  }
  if (sql.startsWith('select "freq"')) {
    return [['weekly', [2], null, null, null, null, 600, 60, 'UTC', null, [], []]]
  }
  return undefined
}

const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR
/** An instant as Postgres would answer it, `ms` from now. */
function fromNow(ms: number): string {
  return new Date(Date.now() + ms).toISOString()
}

interface Flags {
  readonly fixed: boolean
  readonly tracked: boolean
}
/** A fixed event of the kind the TTL sweep acts on once pending and old (`tracked = false`); the sweep itself skips it. */
const FIXED_UNTRACKED: Flags = { fixed: true, tracked: false }
/** An event the person can reopen in the app too; their own TTL then cleans it up. */
const NOT_FIXED: Flags = { fixed: false, tracked: false }

/** The check-in core's read of the event, answered with the given times and flags. */
function checkInReads(
  startAt: string,
  endAt: string | null,
  ttlDays: number | null = null,
  { fixed, tracked }: Flags = FIXED_UNTRACKED,
) {
  return ({ sql }: Call): unknown[][] => {
    if (
      sql.startsWith(
        'select "id", "start_at", "end_at", "fixed", "tracked", "status" from "events"',
      )
    ) {
      return [[FIXED_OCCURRENCE, startAt, endAt, fixed, tracked, 'completed']]
    }
    if (sql.startsWith('select "ttl_days" from "calendar_prefs"')) return [[ttlDays]]
    if (sql.startsWith('insert into "check_ins"')) return [['check-in-1']]
    return sql.startsWith('update "events"') ? [[FIXED_OCCURRENCE]] : []
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls.length = 0
  proxy.respond = () => []
})

describe('a check-in on a fixed occurrence does not switch the fixed rule off', () => {
  /**
   * The database after the check-in: the series' one fixed occurrence is now
   * `completed`. A statement that looks only at upcoming pending rows does
   * not see it; one that looks at every occurrence does.
   */
  function afterTheCheckIn(call: Call): unknown[][] {
    const read = readsOfAFreeSeries(call)
    if (read !== undefined) return read
    const seesCompletedRows = !call.sql.includes('"status" =')
    if (call.sql.startsWith('select "id" from "events"')) {
      return seesCompletedRows ? [[FIXED_OCCURRENCE]] : []
    }
    return []
  }

  it('log did, then a series delete and a series edit: both refused, nothing written', async () => {
    // It started an hour ago: inside the check-in window, where the status write is allowed.
    proxy.respond = checkInReads(fromNow(-MS_PER_HOUR), fromNow(MS_PER_HOUR))
    const logged = await tool('log_check_in').run(ACTOR, {
      eventId: FIXED_OCCURRENCE,
      answer: 'did',
    })
    expect(logged.outcome).toBe('ok')
    const statusWrite = proxy.calls.find((call) => call.sql.startsWith('update "events"'))
    expect(statusWrite?.params).toEqual(expect.arrayContaining(['completed', FIXED_OCCURRENCE]))

    proxy.calls.length = 0
    proxy.respond = afterTheCheckIn
    const deleted = await tool('delete_event').run(ACTOR, { id: NAMED, scope: 'series' })
    expect(deleted).toEqual({ outcome: 'refused', message: FIXED_EVENT_MESSAGE })

    const edited = await tool('update_event').run(ACTOR, {
      id: NAMED,
      scope: 'series',
      title: 'Renamed',
    })
    expect(edited).toEqual({ outcome: 'refused', message: FIXED_EVENT_MESSAGE })

    expect(statements('delete')).toEqual([])
    expect(statements('update')).toEqual([])
    // The read that found it asks for any fixed occurrence, by owner and series alone.
    expect(statements('select "id" from "events"')).toEqual([
      'select "id" from "events" where ("events"."user_id" = ? and "events"."series_id" = ? and "events"."fixed" = ?) limit ?',
      'select "id" from "events" where ("events"."user_id" = ? and "events"."series_id" = ? and "events"."fixed" = ?) limit ?',
    ])
  })
})

describe('each series write carries the rule itself (a row fixed after the read)', () => {
  /** An edit's commit point answers a row: the series still stands, as read. */
  const COMMIT_POINT = 'select 1 / ('
  const STANDS = [[1]]

  /** Nothing was fixed when the tool looked, and every write statement then touches no row. */
  function fixedAfterTheRead(call: Call): unknown[][] {
    const read = readsOfAFreeSeries(call)
    if (read !== undefined) return read
    // The series row is still there (its lock takes it) and was not merged
    // away, so a delete that removed nothing was refused.
    if (call.sql.startsWith('select "merged_into_id" from "event_series"')) return [[null]]
    if (call.sql.startsWith(COMMIT_POINT)) return STANDS
    return call.sql.startsWith('select "id" from "event_series"') ? [[SERIES]] : []
  }

  it('delete: both DELETEs refuse when any occurrence or the series row is fixed', async () => {
    proxy.respond = fixedAfterTheRead

    const answer = await tool('delete_event').run(ACTOR, { id: NAMED, scope: 'series' })

    expect(answer).toEqual({ outcome: 'refused', message: FIXED_EVENT_MESSAGE })
    expect(statements('delete')).toEqual([
      `delete from "events" where (${UPCOMING_PENDING} and "events"."fixed" = ? and ${NO_CHECK_IN} and ${NO_FIXED_SERIES_ROW} and ${NO_FIXED_OCCURRENCE}) returning "id"`,
      `delete from "event_series" where ((("event_series"."id" = ? and "event_series"."user_id" = ?) and "event_series"."merged_into_id" is null) and "event_series"."fixed" = ? and ${NO_FIXED_OCCURRENCE}) returning "id"`,
    ])
  })

  // #281: an occurrence fixed after the occurrences' DELETE ran and before the
  // series row's. The upcoming rows are gone, so the answer must say so.
  it('delete: when only the series row’s DELETE refuses, the answer says the upcoming events went', async () => {
    proxy.respond = (call) => {
      if (call.sql.startsWith('delete from "events"')) return [[NAMED]]
      return fixedAfterTheRead(call)
    }

    const answer = await tool('delete_event').run(ACTOR, { id: NAMED, scope: 'series' })

    expect(answer).toEqual({ outcome: 'error', message: SERIES_PARTLY_DELETED })
    expect(statements('delete from "event_series"')).toHaveLength(1)
  })

  /** The series row still holds the rule `readsOfAFreeSeries` answered (#851). */
  const RULE_AS_READ = [
    '("event_series"."freq" = ? and "event_series"."weekdays" = ?',
    ' and "event_series"."day_of_month" is null and "event_series"."nth_ordinal" is null',
    ' and "event_series"."nth_weekday" is null and "event_series"."month" is null',
    ' and "event_series"."start_minutes" = ? and "event_series"."duration_min" = ?',
    ' and "event_series"."time_zone" = ? and "event_series"."until" is null',
    ' and "event_series"."day_variants" = ? and "event_series"."slots" = ?)',
  ].join('')
  /** The series write as MCP sends it: unfixed, no fixed occurrence, the rule as read. */
  const GUARDED_SERIES_WRITE = `update "event_series" set "title" = ?, "updated_at" = ${SERIES_STAMP_SQL} where ((("event_series"."id" = ? and "event_series"."user_id" = ?) and "event_series"."fixed" = ? and ${NO_FIXED_OCCURRENCE_IN_EDIT}) and ${RULE_AS_READ}) returning "id"`
  /**
   * The batch's commit point (#851): a row this transaction did not write
   * passes only while it holds the rule as read, as one the fixed condition
   * refused does, so the fixed refusals stand. A rule column cleared since
   * the read makes that comparison unknown, which counts as changed (#921).
   */
  const GUARDED_COMMIT_POINT = `select 1 / (coalesce("event_series".xmin = pg_current_xact_id()::xid or ${RULE_AS_READ}, false))::int from "event_series" where ("event_series"."id" = ? and "event_series"."user_id" = ?)`

  /** The sharing of a session that took a new title (docs/agents/series-and-habits.md), and the time of the write. */
  const TITLES_TIGHTENED =
    /^update "events" set "visibility" = (?:(?!"(?:title|start_at|end_at|fixed|status)" = ).)*, "updated_at" = \? from \(select /

  it('edit: both UPDATEs refuse when any occurrence or the series row is fixed', async () => {
    proxy.respond = fixedAfterTheRead

    const answer = await tool('update_event').run(ACTOR, {
      id: NAMED,
      scope: 'series',
      title: 'Renamed',
    })

    // One batch, the series row's first (#446); each carries the condition.
    expect(answer).toEqual({ outcome: 'refused', message: FIXED_EVENT_MESSAGE })
    expect(statements('update')).toEqual([
      GUARDED_SERIES_WRITE,
      `update "events" set "title" = ?, "updated_at" = ? where (${EDIT_TARGETS} and "events"."fixed" = ? and ${NO_FIXED_SERIES_ROW} and ${NO_FIXED_OCCURRENCE_IN_EDIT}) returning "id"`,
      // Only makes a session stricter whose title or day this batch changed: with
      // both refused, none. It writes no title and no time.
      expect.stringMatching(TITLES_TIGHTENED),
    ])
  })

  /** One of `rows` written by this transaction. */
  const written = (rows: string): string =>
    `exists (select "id" from "events" where (${rows} and "events".xmin = pg_current_xact_id()::xid))`
  /** The series row and a target written with no row fixed, or no row at all: else 1 / 0. */
  const ANSWERED_ALIKE = `select 1 / (case when "event_series".xmin = pg_current_xact_id()::xid then ${written(EDIT_TARGETS)} and ${NO_FIXED_OCCURRENCE_IN_EDIT} else not ${written('"events"."user_id" = ?')} end)::int from "event_series" where ("event_series"."id" = ? and "event_series"."user_id" = ?)`

  it('edit: a row unfixed between the two UPDATEs fails the batch, and nothing is written', async () => {
    proxy.respond = (call) => {
      const read = readsOfAFreeSeries(call)
      if (read !== undefined) return read
      // The series row's condition refused; a statement later the occurrences' wrote.
      if (call.sql.startsWith('select 1 / (case when')) {
        throw Object.assign(new Error('division by zero'), { code: '22012' })
      }
      if (call.sql.startsWith(COMMIT_POINT)) return STANDS
      return call.sql.startsWith('update "events"') ? [[NAMED]] : []
    }

    const answer = await tool('update_event').run(ACTOR, {
      id: NAMED,
      scope: 'series',
      title: 'Renamed',
    })

    expect(answer).toEqual({ outcome: 'error', message: WRITE_FAILED })
    expect(statements('update "event_series"')).toEqual([GUARDED_SERIES_WRITE])
    expect(statements('select 1')).toEqual([GUARDED_COMMIT_POINT, ANSWERED_ALIKE])
  })
})

// A milestone goal's done event (`goals.done_event_id`). Deleting it would
// empty that column (ON DELETE SET NULL) with nobody looking at the goal, so
// `delete_event` leaves it while the goal is active, as the TTL sweep does. An
// archived goal's done event is deleted like any other (#279). A done event is a one-off:
// `setGoalDoneEvent` refuses an event that has a series, and nothing gives an
// existing event one, so scope `series` deletes none and only scope `this` is
// played here.
describe('delete_event does not delete a goal’s done event', () => {
  const TOOL_READ = 'select "series_id", "fixed" from "events"'
  const READ_AFTER_A_REFUSAL =
    'select "fixed" from "events" where ("events"."id" = ? and "events"."user_id" = ?) limit ?'
  /** The one DELETE: the actor's row, not fixed, and no active goal of the actor's naming it. */
  const DELETE_UNLESS_FIXED_OR_A_DONE_EVENT = [
    'delete from "events" where ((("events"."id" = ? and "events"."user_id" = ?)',
    ' and "events"."fixed" = ?)',
    ' and NOT EXISTS (SELECT 1 FROM "goals" WHERE "goals"."done_event_id" = "events"."id"',
    ' AND "goals"."user_id" = ? AND "goals"."archived_at" IS NULL)) returning "id", "import_keys", "import_day"',
  ].join('')

  /** The row the DELETE answers: the person's own, so no day is noted. */
  const DELETED = [NAMED, null, null]

  /** What the tool reads first: a one-off of the actor's that is not fixed. It reads no goal. */
  function toolRead({ sql }: Call): unknown[][] | undefined {
    return sql.startsWith(TOOL_READ) ? [[null, false]] : undefined
  }
  /** The row as the core finds it after a DELETE that removed nothing. */
  function keptRow(fixed: boolean) {
    return (call: Call): unknown[][] =>
      toolRead(call) ?? (call.sql.startsWith('select "fixed" from "events"') ? [[fixed]] : [])
  }
  function deletes(): Call[] {
    return proxy.calls.filter((call) => call.sql.startsWith('delete'))
  }

  it('the DELETE carries the rule itself, bound to the actor, and no goal is read', async () => {
    proxy.respond = (call) => toolRead(call) ?? (call.sql.startsWith('delete') ? [DELETED] : [])

    const answer = await tool('delete_event').run(ACTOR, { id: NAMED, scope: 'this' })

    expect(answer).toEqual({ outcome: 'ok', data: { success: true, untrustedFields: [] } })
    expect(statements('delete')).toEqual([DELETE_UNLESS_FIXED_OR_A_DONE_EVENT])
    // The event, its owner, not fixed, then the goal's owner: the actor both times.
    expect(deletes()[0]?.params).toEqual([NAMED, USER, false, USER])
    expect(statements('select')).toEqual([expect.stringContaining(TOOL_READ)])
  })

  it('a goal names the event: nothing is deleted and the answer names no goal', async () => {
    proxy.respond = keptRow(false)

    const answer = await tool('delete_event').run(ACTOR, { id: NAMED, scope: 'this' })

    expect(answer).toEqual({ outcome: 'refused', message: GOAL_DONE_EVENT_MESSAGE })
    expect(answer).toEqual({
      outcome: 'refused',
      message: 'That event marks a goal as done. Delete it in Cybond yourself.',
    })
    expect(statements('delete')).toEqual([DELETE_UNLESS_FIXED_OR_A_DONE_EVENT])
    expect(statements('update')).toEqual([])
    // The read that names the reason asks for the row's own flag, and no goal.
    expect(statements('select "fixed"')).toEqual([READ_AFTER_A_REFUSAL])
  })

  it('a goal linked after the tool’s read: the DELETE alone refuses it', async () => {
    // The person picks the event as a goal's done event right after the tool looked.
    let linked = false
    proxy.respond = (call) => {
      const read = toolRead(call)
      if (read !== undefined) {
        linked = true
        return read
      }
      if (call.sql.startsWith('delete')) return linked ? [] : [DELETED]
      return call.sql.startsWith('select "fixed" from "events"') ? [[false]] : []
    }

    const answer = await tool('delete_event').run(ACTOR, { id: NAMED, scope: 'this' })

    expect(answer).toEqual({ outcome: 'refused', message: GOAL_DONE_EVENT_MESSAGE })
    expect(proxy.calls.map((call) => shape(call.sql))).toEqual([
      expect.stringContaining(TOOL_READ),
      DELETE_UNLESS_FIXED_OR_A_DONE_EVENT,
      READ_AFTER_A_REFUSAL,
    ])
  })

  it('an event fixed after the tool’s read answers the fixed text, goal or no goal', async () => {
    proxy.respond = keptRow(true)

    const answer = await tool('delete_event').run(ACTOR, { id: NAMED, scope: 'this' })

    expect(answer).toEqual({ outcome: 'refused', message: FIXED_EVENT_MESSAGE })
    expect(statements('delete')).toEqual([DELETE_UNLESS_FIXED_OR_A_DONE_EVENT])
  })

  it('the app’s own delete is what it was: the owner and the id, and no goal condition', async () => {
    proxy.respond = (call) => (call.sql.startsWith('delete') ? [DELETED] : [])

    const result = await deleteEventFor(USER, { id: NAMED })

    expect(result).toEqual({ data: { success: true } })
    expect(proxy.calls.map((call) => shape(call.sql))).toEqual([
      'delete from "events" where ("events"."id" = ? and "events"."user_id" = ?) returning "id", "import_keys", "import_day"',
    ])
  })
})

describe('a didnt on an old event does not hand it to the TTL sweep', () => {
  const WINDOW = [
    '("events"."start_at" <= ? and ("events"."end_at" >= ?',
    ' or ("events"."end_at" is null and "events"."start_at" >= ?)))',
  ].join('')

  /** What every status UPDATE here carries: never an event that holds a session check-in. */
  const NO_SESSION_CHECK_IN = [
    'not exists (select "id" from "check_ins" where ("check_ins"."event_id" = "events"."id"',
    ' and "check_ins"."user_id" = ? and "check_ins"."route_id" is not null))',
  ].join('')

  /** What a `didnt` adds to its UPDATE: never a fixed event that is not tracked. */
  const NOT_FIXED_UNTRACKED = '("events"."fixed" = ? or "events"."tracked" = ?)'

  async function logDidnt(): Promise<unknown> {
    return tool('log_check_in').run(ACTOR, { eventId: FIXED_OCCURRENCE, answer: 'didnt' })
  }

  function expectNothingWritten(): void {
    expect(statements('insert')).toEqual([])
    expect(statements('update')).toEqual([])
    expect(statements('delete')).toEqual([])
  }

  it('an old completed fixed event, past the person’s TTL: refused, nothing written', async () => {
    const TTL_DAYS = 7
    proxy.respond = checkInReads(fromNow(-8 * MS_PER_DAY), fromNow(-8 * MS_PER_DAY), TTL_DAYS)

    expect(await logDidnt()).toEqual({ outcome: 'refused', message: CHECK_IN_WINDOW_ERROR })
    expectNothingWritten()
    // The TTL was read for the actor, and for no one else.
    const prefs = proxy.calls.find((call) => call.sql.startsWith('select "ttl_days"'))
    expect(prefs?.params).toEqual([USER])
  })

  it('an event that ended more than 30 days ago, with TTL off: refused, nothing written', async () => {
    proxy.respond = checkInReads(fromNow(-31 * MS_PER_DAY), fromNow(-31 * MS_PER_DAY))

    expect(await logDidnt()).toEqual({ outcome: 'refused', message: CHECK_IN_WINDOW_ERROR })
    expectNothingWritten()
  })

  it('an event that has not started: refused, nothing written', async () => {
    proxy.respond = checkInReads(fromNow(MS_PER_DAY), null)

    expect(await logDidnt()).toEqual({ outcome: 'refused', message: CHECK_IN_WINDOW_ERROR })
    expectNothingWritten()
  })

  it('inside the window a didnt’s UPDATE carries the window and the fixed rule itself', async () => {
    proxy.respond = checkInReads(
      fromNow(-MS_PER_DAY),
      fromNow(-MS_PER_DAY + MS_PER_HOUR),
      null,
      NOT_FIXED,
    )

    expect(await logDidnt()).toMatchObject({ outcome: 'ok' })
    expect(statements('update')).toEqual([
      `update "events" set "status" = ?, "updated_at" = ? where ("events"."user_id" = ? and "events"."id" in (?) and ${WINDOW} and ${NO_SESSION_CHECK_IN} and ${NOT_FIXED_UNTRACKED}) returning "id"`,
    ])
  })

  it('a completed fixed untracked event inside the window: refused, nothing written', async () => {
    proxy.respond = checkInReads(fromNow(-MS_PER_DAY), fromNow(-MS_PER_DAY + MS_PER_HOUR))

    expect(await logDidnt()).toEqual({ outcome: 'refused', message: FIXED_DIDNT_ERROR })
    expectNothingWritten()
  })

  it('a did on that same event is saved, and its UPDATE carries the window alone', async () => {
    proxy.respond = checkInReads(fromNow(-MS_PER_DAY), fromNow(-MS_PER_DAY + MS_PER_HOUR))

    const answer = await tool('log_check_in').run(ACTOR, {
      eventId: FIXED_OCCURRENCE,
      answer: 'did',
    })

    expect(answer).toMatchObject({ outcome: 'ok' })
    expect(statements('update')).toEqual([
      `update "events" set "status" = ?, "updated_at" = ? where ("events"."user_id" = ? and "events"."id" in (?) and ${WINDOW} and ${NO_SESSION_CHECK_IN}) returning "id"`,
    ])
  })

  it('an event that left the window after the read: its UPDATE writes no row, and no answer is saved', async () => {
    const reads = checkInReads(
      fromNow(-MS_PER_DAY),
      fromNow(-MS_PER_DAY + MS_PER_HOUR),
      null,
      NOT_FIXED,
    )
    proxy.respond = (call) => (call.sql.startsWith('update "events"') ? [] : reads(call))

    expect(await logDidnt()).toEqual({ outcome: 'refused', message: CHECK_IN_WINDOW_ERROR })
    // The UPDATE ran first and matched no row, so the answer was never saved.
    expect(statements('insert')).toEqual([])
    expect(statements('update')).toHaveLength(1)
  })

  it('a session check-in saved after the read: the UPDATE looks for it itself, for the actor', async () => {
    // The guard's read finds no session check-in. The session page's save then
    // lands, answer and status, and the UPDATE here must not write over it.
    const reads = checkInReads(fromNow(-MS_PER_HOUR), null, null, NOT_FIXED)
    proxy.respond = (call) => (call.sql.startsWith('update "events"') ? [] : reads(call))

    const answer = await tool('log_check_in').run(ACTOR, {
      eventId: FIXED_OCCURRENCE,
      answer: 'did',
    })

    expect(answer).toEqual({ outcome: 'refused', message: CHECK_IN_WINDOW_ERROR })
    expect(statements('insert')).toEqual([])
    const update = proxy.calls.find((call) => call.sql.startsWith('update "events"'))
    expect(shape(update!.sql)).toContain(` and ${NO_SESSION_CHECK_IN}) returning "id"`)
    // status, updated_at, the owner, the id, three window bounds, then the subquery's owner.
    expect(update!.params).toHaveLength(8)
    expect(update!.params[2]).toBe(USER)
    expect(update!.params[3]).toBe(FIXED_OCCURRENCE)
    expect(update!.params.at(-1)).toBe(USER)
  })
})

// The app's save writes the answer, then the status, with no transaction, so a
// saved `did` can sit under a status that is still `pending`. A grant that may
// not change events must not use that moment to take the `did` down.
describe('a didnt from a grant without cybond.write does not replace a saved did', () => {
  const CHECKINS_ONLY: McpActor = checkedActor({ ...ACTOR, scopes: ['cybond.checkins'] })
  const PENDING_EVENT = '33333333-3333-4333-8333-333333333333'
  const SAVED_DID = [{ itemId: '__event__', status: 'done' }]
  const SAVED_ANSWERS = [
    'select "results" from "check_ins" where ("check_ins"."user_id" = ?',
    ' and "check_ins"."event_id" in (?) and "check_ins"."route_id" is null)',
  ].join('')
  const OWN_DAY_ROW = '"check_ins"."user_id" = ? and "check_ins"."route_id" is null'
  /** What that grant's upsert carries: a `didnt` never replaces a saved `did`. */
  const KEEPS_SAVED_DID = [
    `("check_ins"."results" -> 0 ->> 'status' = 'skipped'`,
    ` or excluded.results -> 0 ->> 'status' <> 'skipped')`,
  ].join('')

  /** A pending event that ended yesterday, with the saved whole-event answer the read finds. */
  function pendingEvent(saved: unknown[] | null) {
    return ({ sql }: Call): unknown[][] => {
      if (sql.startsWith('select "id", "start_at", "end_at", "fixed", "tracked"')) {
        const start = fromNow(-MS_PER_DAY)
        const end = fromNow(-MS_PER_DAY + MS_PER_HOUR)
        return [[PENDING_EVENT, start, end, false, false, 'pending']]
      }
      if (sql.startsWith('select "ttl_days" from "calendar_prefs"')) return [[null]]
      if (sql.startsWith('select "results" from "check_ins"'))
        return saved === null ? [] : [[saved]]
      if (sql.startsWith('insert into "check_ins"')) return [['check-in-1']]
      return sql.startsWith('update "events"') ? [[PENDING_EVENT]] : []
    }
  }

  async function logDidnt(actor: McpActor): Promise<unknown> {
    return tool('log_check_in').run(actor, { eventId: PENDING_EVENT, answer: 'didnt' })
  }

  it('the did is saved and the status is not yet: refused by scope, nothing written', async () => {
    proxy.respond = pendingEvent(SAVED_DID)

    expect(await logDidnt(CHECKINS_ONLY)).toEqual({
      outcome: 'refused',
      message: REOPEN_SCOPE_MESSAGE,
    })
    expect(statements('insert')).toEqual([])
    expect(statements('update')).toEqual([])
    expect(statements('delete')).toEqual([])
    // The saved answer was read for the actor's own event, and for no one else's.
    const read = proxy.calls.find((call) => call.sql.startsWith('select "results"'))
    expect(shape(read!.sql)).toBe(SAVED_ANSWERS)
    expect(read!.params).toEqual([USER, PENDING_EVENT])
  })

  it('with no did saved the didnt goes through, and its upsert carries the rule itself', async () => {
    proxy.respond = pendingEvent(null)

    expect(await logDidnt(CHECKINS_ONLY)).toMatchObject({ outcome: 'ok' })
    const [upsert] = statements('insert')
    expect(upsert).toContain(
      ` on conflict ("event_id") do update set "series_id" = excluded.series_id, "occurred_at" = excluded.occurred_at, "results" = excluded.results, "updated_at" = ? where (${OWN_DAY_ROW} and ${KEEPS_SAVED_DID}) returning "id"`,
    )
  })

  it('a did the app saved after the read is not replaced: the upsert writes no row', async () => {
    const reads = pendingEvent(null)
    proxy.respond = (call) => (call.sql.startsWith('insert into "check_ins"') ? [] : reads(call))

    expect(await logDidnt(CHECKINS_ONLY)).toEqual({ outcome: 'error', message: WRITE_FAILED })
  })

  it('a grant with cybond.write may: no read of the answer, no rule in its upsert', async () => {
    proxy.respond = pendingEvent(SAVED_DID)

    expect(await logDidnt(ACTOR)).toMatchObject({ outcome: 'ok' })
    expect(statements('select "results"')).toEqual([])
    const [upsert] = statements('insert')
    expect(upsert).toContain(` where (${OWN_DAY_ROW}) returning "id"`)
  })
})

describe('a check-in from a grant without cybond.write does not change a goal’s done event', () => {
  const CHECKINS_ONLY: McpActor = checkedActor({ ...ACTOR, scopes: ['cybond.checkins'] })
  const DONE_EVENT = '44444444-4444-4444-8444-444444444444'
  /** What that grant's status UPDATE carries: never an event a goal of the actor's names. */
  const NOT_GOAL_DONE_EVENT = [
    'not exists (select "id" from "goals" where ("goals"."done_event_id" = "events"."id"',
    ' and "goals"."user_id" = ?))',
  ].join('')
  const GOALS_NAMING =
    'select "done_event_id" from "goals" where ("goals"."user_id" = ? and "goals"."done_event_id" in (?))'

  /** A pending event that ended yesterday; `written` is what the status UPDATE answers. */
  function doneEvent(written: boolean, named: boolean) {
    return ({ sql }: Call): unknown[][] => {
      if (sql.startsWith('select "id", "start_at", "end_at", "fixed", "tracked"')) {
        const start = fromNow(-MS_PER_DAY)
        const end = fromNow(-MS_PER_DAY + MS_PER_HOUR)
        return [[DONE_EVENT, start, end, false, false, 'pending']]
      }
      if (sql.startsWith('select "ttl_days" from "calendar_prefs"')) return [[null]]
      if (sql.startsWith('select "done_event_id" from "goals"')) return named ? [[DONE_EVENT]] : []
      if (sql.startsWith('insert into "check_ins"')) return [['check-in-1']]
      return sql.startsWith('update "events"') && written ? [[DONE_EVENT]] : []
    }
  }

  async function log(actor: McpActor, answer: 'did' | 'didnt'): Promise<unknown> {
    return tool('log_check_in').run(actor, { eventId: DONE_EVENT, answer })
  }

  it.each(['did', 'didnt'] as const)(
    'a %s: the UPDATE carries the rule itself, bound to the actor, and no goal is read first',
    async (answer) => {
      proxy.respond = doneEvent(true, false)

      expect(await log(CHECKINS_ONLY, answer)).toMatchObject({ outcome: 'ok' })

      const [update] = proxy.calls.filter((call) => call.sql.startsWith('update "events"'))
      expect(shape(update!.sql)).toContain(` and ${NOT_GOAL_DONE_EVENT}) returning "id"`)
      // The subquery's user is the actor: the last value the statement binds.
      expect(update!.params.at(-1)).toBe(USER)
      expect(
        proxy.calls.some((call) => call.sql.includes('from "goals" where ("goals"."user_id"')),
      ).toBe(false)
    },
  )

  it.each(['did', 'didnt'] as const)(
    'a goal names the event: a %s writes no row, no answer is saved, and the refusal names the scope',
    async (answer) => {
      proxy.respond = doneEvent(false, true)

      expect(await log(CHECKINS_ONLY, answer)).toEqual({
        outcome: 'refused',
        message: GOAL_CHECK_IN_SCOPE_MESSAGE,
      })

      expect(statements('insert')).toEqual([])
      expect(statements('delete')).toEqual([])
      expect(statements('update')).toHaveLength(1)
      // The read that names the reason comes after the UPDATE, for the actor's own goals.
      const read = proxy.calls.findIndex((call) => call.sql.startsWith('select "done_event_id"'))
      const update = proxy.calls.findIndex((call) => call.sql.startsWith('update "events"'))
      expect(read).toBeGreaterThan(update)
      expect(shape(proxy.calls[read]!.sql)).toBe(GOALS_NAMING)
      expect(proxy.calls[read]!.params).toEqual([USER, DONE_EVENT])
      expect(GOAL_CHECK_IN_SCOPE_MESSAGE).toContain('cybond.write')
    },
  )

  it('a refused UPDATE on an event no goal names answers the window, as before', async () => {
    proxy.respond = doneEvent(false, false)

    expect(await log(CHECKINS_ONLY, 'did')).toEqual({
      outcome: 'refused',
      message: CHECK_IN_WINDOW_ERROR,
    })
    expect(statements('insert')).toEqual([])
  })

  it.each(['did', 'didnt'] as const)(
    'a grant with cybond.write may: its %s carries no goal condition and reads no goal',
    async (answer) => {
      proxy.respond = doneEvent(true, true)

      expect(await log(ACTOR, answer)).toMatchObject({ outcome: 'ok' })

      expect(proxy.calls.some((call) => call.sql.includes('"goals"'))).toBe(false)
      expect(statements('insert')).toHaveLength(1)
    },
  )
})
