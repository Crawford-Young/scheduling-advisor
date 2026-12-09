// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The fixed rule against a check-in (cybond-specs#37). `log_check_in` may set
// a fixed upcoming occurrence to `completed`. If the rule counted only
// upcoming pending occurrences, that one call would switch it off, and a
// series delete or edit would then go through. The tools run here over a real
// drizzle query builder on the pg-proxy driver, so each case reads the SQL
// that would reach Postgres; `respond` plays the database.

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
vi.mock('@/server/generation', () => ({ generateEventsForSeries: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({ resolveSharingFor: vi.fn() }))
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

import { SERIES_UPDATE_ERROR } from '@/lib/schemas/event-bulk'
import type { McpActor } from '@/server/mcp/actor'
import type { McpTool } from '@/server/mcp/tool'
import { FIXED_EVENT_MESSAGE, WRITE_TOOLS } from '@/server/mcp/write-tools'

const USER = 'user-a'
/** The event the agent names: an occurrence of the series that is not fixed. */
const NAMED = '11111111-1111-4111-8111-111111111111'
/** Another occurrence of the same series: fixed, upcoming, and then checked in. */
const FIXED_OCCURRENCE = '22222222-2222-4222-8222-222222222222'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const ACTOR: McpActor = {
  userId: USER,
  grantId: 'grant-1',
  clientName: 'client',
  scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
  timeZone: 'UTC',
  planActive: true,
}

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
  if (sql.startsWith('select "fixed" from "event_series"')) return [[false]]
  if (sql.startsWith('select "series_id", "start_at"')) {
    return [[SERIES, '2027-01-05 10:00:00+00', '2027-01-05 11:00:00+00', false, false]]
  }
  if (sql.startsWith('select "freq"')) {
    return [['weekly', [2], null, null, null, null, 600, 60, 'UTC', null]]
  }
  return undefined
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls.length = 0
  proxy.respond = () => []
})

describe('a check-in on a fixed upcoming occurrence does not switch the fixed rule off', () => {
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
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('select "id", "series_id", "start_at"')) {
        return [[FIXED_OCCURRENCE, SERIES, '2099-01-05 10:00:00+00']]
      }
      return sql.startsWith('insert into "check_ins"') ? [['check-in-1']] : []
    }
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
  /** Nothing was fixed when the tool looked, and every write statement then touches no row. */
  function fixedAfterTheRead(call: Call): unknown[][] {
    const read = readsOfAFreeSeries(call)
    if (read !== undefined) return read
    // The series row is still there, so a delete that removed nothing was refused.
    return call.sql.startsWith('select "id" from "event_series"') ? [[SERIES]] : []
  }

  it('delete: both DELETEs refuse when any occurrence or the series row is fixed', async () => {
    proxy.respond = fixedAfterTheRead

    const answer = await tool('delete_event').run(ACTOR, { id: NAMED, scope: 'series' })

    expect(answer).toEqual({ outcome: 'refused', message: FIXED_EVENT_MESSAGE })
    expect(statements('delete')).toEqual([
      `delete from "events" where (${UPCOMING_PENDING} and "events"."fixed" = ? and ${NO_FIXED_SERIES_ROW} and ${NO_FIXED_OCCURRENCE})`,
      `delete from "event_series" where (("event_series"."id" = ? and "event_series"."user_id" = ?) and "event_series"."fixed" = ? and ${NO_FIXED_OCCURRENCE}) returning "id"`,
    ])
  })

  it('edit: the occurrences’ UPDATE refuses, and the series row is not written', async () => {
    proxy.respond = fixedAfterTheRead

    const answer = await tool('update_event').run(ACTOR, {
      id: NAMED,
      scope: 'series',
      title: 'Renamed',
    })

    expect(answer).toEqual({ outcome: 'refused', message: FIXED_EVENT_MESSAGE })
    expect(statements('update')).toEqual([
      `update "events" set "title" = ?, "updated_at" = ? where (${EDIT_TARGETS} and "events"."fixed" = ? and ${NO_FIXED_SERIES_ROW} and ${NO_FIXED_OCCURRENCE_IN_EDIT}) returning "id"`,
    ])
  })

  it('edit: the series row’s UPDATE carries the rule, and a refusal there is said', async () => {
    proxy.respond = (call) => {
      const read = readsOfAFreeSeries(call)
      if (read !== undefined) return read
      // The occurrences changed; the series row was fixed before its own write ran.
      return call.sql.startsWith('update "events"') ? [[NAMED]] : []
    }

    const answer = await tool('update_event').run(ACTOR, {
      id: NAMED,
      scope: 'series',
      title: 'Renamed',
    })

    expect(answer).toEqual({ outcome: 'error', message: SERIES_UPDATE_ERROR })
    expect(statements('update "event_series"')).toEqual([
      `update "event_series" set "title" = ?, "updated_at" = ? where (("event_series"."id" = ? and "event_series"."user_id" = ?) and "event_series"."fixed" = ? and ${NO_FIXED_OCCURRENCE_IN_EDIT}) returning "id"`,
    ])
  })
})
