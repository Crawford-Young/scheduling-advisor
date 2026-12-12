// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// #377 PR 2b: the collapse of duplicate imports already stored, in LOG mode.
// The read goes through a real drizzle query builder on the pg-proxy driver, as
// links.test.ts does, so these tests hold the SQL as sent: one person's links,
// owner-bound joins, one bounded statement, no write, and a log of counts and
// row ids only (never a calendar id, an iCalUID or a title).

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  rows: [] as unknown[][],
  fail: null as Error | null,
}))
const logger = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn() }))

vi.mock('@/lib/logger', () => ({ logger }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      proxy.calls.push({ sql, params })
      if (proxy.fail !== null) throw proxy.fail
      return { rows: proxy.rows }
    }),
  }
})

import {
  COLLAPSE_MODE,
  MAX_COLLAPSE_LINKS,
  MAX_LOGGED_IDS,
  collapseDuplicates,
} from '@/server/google-import/collapse'

const USER = 'user-a'
const CAL_A = 'person@example.test'
const CAL_B = 'team@example.test'
const CAL_C = 'other-team@example.test'
const UID = 'standup-uid@google.com'
const T1 = '2027-01-01T09:00:00.000Z'
const T2 = '2027-01-02T09:00:00.000Z'

/** A row as the read returns it, in its select order. */
function row(
  id: string,
  calendarId: string,
  createdAt: string,
  data: { checkIns?: number; edited?: boolean; fixed?: boolean; icalUid?: string } = {},
): unknown[] {
  return [
    id,
    calendarId,
    'event',
    'active',
    `event-${id}`,
    null,
    data.icalUid ?? UID,
    null,
    null,
    null,
    createdAt,
    String(data.checkIns ?? 0),
    data.edited ?? false,
    data.fixed ?? false,
  ]
}

/** Where `edited` sits, in `row` and in the statement's select list. */
const EDITED_COLUMN = 12

/** How a fallback master's scoring finds its instance links: a filter, not a returned column. */
const MASTER_MATCH = '"child_links"."recurring_event_id" = "google_event_links"."google_event_id"'

/** The text between `select` and the outer `from`: every column the statement returns. */
function selected(sql: string): string {
  return sql.slice(0, sql.indexOf(' from "google_event_links" left join'))
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls.length = 0
  proxy.rows = []
  proxy.fail = null
})

describe('collapseDuplicates: the read', () => {
  it("reads one person's links in one bounded select, and writes nothing", async () => {
    await collapseDuplicates(USER)
    expect(proxy.calls).toHaveLength(1)
    const [read] = proxy.calls
    expect(read!.sql.startsWith('select ')).toBe(true)
    expect(read!.sql).not.toMatch(/\b(insert|update|delete)\b/i)
    expect(read!.sql).toContain('from "google_event_links"')
    expect(read!.sql).toContain('"google_event_links"."user_id" = $')
    expect(read!.params).toContain(USER)
    expect(read!.params.at(-1)).toBe(MAX_COLLAPSE_LINKS + 1)
  })

  it('reads only links that hold a row, are not released and carry an iCalUID', async () => {
    await collapseDuplicates(USER)
    const { sql, params } = proxy.calls[0]!
    expect(sql).toContain('"google_event_links"."state" in ($')
    expect(params).toEqual(expect.arrayContaining(['active', 'detached', 'cancelled']))
    expect(params).not.toContain('suppressed')
    expect(sql).toContain('"google_event_links"."released_at" is null')
    expect(sql).toContain('"google_event_links"."ical_uid" is not null')
    expect(sql).toContain('"google_event_links"."kind" <> $')
  })

  it('reads only a link whose uid key another of the person’s calendars holds', async () => {
    await collapseDuplicates(USER)
    const { sql } = proxy.calls[0]!
    expect(sql).toContain('exists (select')
    expect(sql).toContain('"other_links"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain('"other_links"."ical_uid" = "google_event_links"."ical_uid"')
    expect(sql).toContain(
      '"other_links"."original_start_at" is not distinct from "google_event_links"."original_start_at"',
    )
    expect(sql).toContain('"other_links"."calendar_id" <> "google_event_links"."calendar_id"')
    expect(sql).toContain('"other_links"."released_at" is null')
  })

  it('joins each target and counts check-ins on the owner too', async () => {
    await collapseDuplicates(USER)
    const { sql } = proxy.calls[0]!
    expect(sql).toContain('"events"."id" = "google_event_links"."event_id"')
    expect(sql).toContain('"events"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain('"event_series"."id" = "google_event_links"."series_id"')
    expect(sql).toContain('"event_series"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain('"check_ins"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain(
      'from "events" "occurrences" where "occurrences"."user_id" = "google_event_links"."user_id"',
    )
  })

  it('returns ids, never a title, a description or a location', async () => {
    await collapseDuplicates(USER)
    const columns = selected(proxy.calls[0]!.sql).replaceAll(MASTER_MATCH, '')
    expect(columns).toContain('"google_event_links"."created_at"')
    expect(columns).not.toMatch(/"title"|"description"|"location"|"etag"|"google_event_id"/)
  })

  it('orders by uid key, so the limit can cut only the last meeting', async () => {
    await collapseDuplicates(USER)
    expect(proxy.calls[0]!.sql).toContain(
      'order by "google_event_links"."ical_uid", "google_event_links"."original_start_at" nulls first, "google_event_links"."id"',
    )
  })
})

describe('collapseDuplicates: log mode', () => {
  it('runs in log mode', () => {
    expect(COLLAPSE_MODE).toBe('log')
  })

  it('logs counts and row ids only, and returns the plan', async () => {
    proxy.rows = [row('b', CAL_B, T2), row('a', CAL_A, T1, { checkIns: 0, edited: true })]
    const plan = await collapseDuplicates(USER)
    expect(plan?.groups).toHaveLength(1)
    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(logger.info.mock.calls[0]![0]).toEqual({
      userId: USER,
      mode: 'log',
      links: 2,
      groups: 1,
      held: 0,
      truncated: false,
      keep: 1,
      retire: 1,
      detach: 0,
      alreadyDetached: 0,
      keptBothDetachedData: 0,
      retireIds: [{ linkId: 'b', eventId: 'event-b', seriesId: null }],
      detachIds: [],
    })
    const logged = JSON.stringify(logger.info.mock.calls)
    for (const secret of [CAL_A, CAL_B, UID]) expect(logged).not.toContain(secret)
  })

  it('logs a loser with data as detached', async () => {
    proxy.rows = [row('a', CAL_A, T1, { checkIns: 1 }), row('b', CAL_B, T2, { fixed: true })]
    await collapseDuplicates(USER)
    expect(logger.info.mock.calls[0]![0]).toMatchObject({
      keep: 1,
      retire: 0,
      detach: 1,
      detachIds: [{ linkId: 'b', eventId: 'event-b', seriesId: null }],
    })
  })

  it('logs a held group as kept whole', async () => {
    proxy.rows = [row('a', CAL_A, T1, { checkIns: 1 }), row('b', CAL_B, T2, { checkIns: 3 })]
    await collapseDuplicates(USER)
    expect(logger.info.mock.calls[0]![0]).toMatchObject({ groups: 1, held: 1, keep: 2, retire: 0 })
  })

  it('logs at most MAX_LOGGED_IDS ids of each action, and every count', async () => {
    const many = MAX_LOGGED_IDS + 1
    proxy.rows = Array.from({ length: many }, (_, i) => [
      row(`a${i}`, CAL_A, T1, { icalUid: `uid-${i}` }),
      row(`b${i}`, CAL_B, T2, { icalUid: `uid-${i}` }),
    ]).flat()
    await collapseDuplicates(USER)
    const payload = logger.info.mock.calls[0]![0]
    expect(payload).toMatchObject({ groups: many, retire: many })
    expect(payload.retireIds).toHaveLength(MAX_LOGGED_IDS)
  })

  it('logs nothing when no meeting is held twice', async () => {
    expect(await collapseDuplicates(USER)).toEqual({ groups: [], held: 0, truncated: false })
    expect(logger.info).not.toHaveBeenCalled()
  })

  it('logs a read that hit its limit, even with no whole group in it', async () => {
    proxy.rows = Array.from({ length: MAX_COLLAPSE_LINKS + 1 }, (_, i) =>
      row(`r${i}`, i % 2 === 0 ? CAL_A : CAL_B, T1),
    )
    await collapseDuplicates(USER)
    expect(logger.info.mock.calls[0]![0]).toMatchObject({
      links: MAX_COLLAPSE_LINKS,
      groups: 0,
      truncated: true,
    })
  })

  // drizzle wraps the driver's error in a DrizzleQueryError (class name `Error`):
  // the driver's own class is what reaches the log.
  it('never throws: a failed read logs the driver error class only and returns null', async () => {
    proxy.fail = new RangeError(`refused for ${CAL_A}`)
    expect(await collapseDuplicates(USER)).toBeNull()
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'RangeError' },
      'Google import duplicate collapse failed',
    )
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(CAL_A)
  })

  it('counts an already detached loser apart from a planned detach (a no-op)', async () => {
    const detached = row('b', CAL_B, T2)
    detached[3] = 'detached'
    proxy.rows = [row('a', CAL_A, T1, { checkIns: 1 }), detached]
    await collapseDuplicates(USER)
    expect(logger.info.mock.calls[0]![0]).toMatchObject({
      retire: 0,
      detach: 0,
      alreadyDetached: 1,
      detachIds: [],
    })
  })
})

describe('collapseDuplicates: edit evidence (#377 PR 2b review 2)', () => {
  // The sync (ending a series Google deleted) and the generation sweep stamp
  // a detached series' `updated_at` too, so no row or link stamp is evidence.
  it('never reads a row, series or link stamp as an edit', async () => {
    await collapseDuplicates(USER)
    expect(proxy.calls[0]!.sql).not.toContain('"updated_at"')
  })

  // Its `override` links too (review 3, FALLBACK-OVERRIDE): a series that became a
  // fallback keeps them active (plan.ts `retire`), and `applyDelete` retires them.
  it('scores a fallback master by its instance and override rows, joined on id and user_id', async () => {
    await collapseDuplicates(USER)
    const { sql } = proxy.calls[0]!
    const rows =
      'from "google_event_links" "child_links" join "events" "child_rows" on "child_rows"."id" = "child_links"."event_id" and "child_rows"."user_id" = "child_links"."user_id"'
    expect(sql).toContain(rows)
    expect(sql).toContain(`"google_event_links"."kind" = 'fallback'`)
    expect(sql).toContain('"child_links"."user_id" = "google_event_links"."user_id"')
    expect(sql).toContain('"child_links"."calendar_id" = "google_event_links"."calendar_id"')
    expect(sql).toContain(MASTER_MATCH)
    expect(sql).toContain(`"child_links"."kind" in ('instance', 'override')`)
  })

  it("counts the check-ins on a fallback master's instance and override rows", async () => {
    await collapseDuplicates(USER)
    expect(proxy.calls[0]!.sql).toContain('"check_ins"."event_id" in (select "child_rows"."id"')
  })

  it("counts an edit or a fixed flag on a fallback master's instance and override rows", async () => {
    await collapseDuplicates(USER)
    expect(proxy.calls[0]!.sql).toContain(
      `and ("child_rows"."status" = 'completed' or "child_rows"."fixed" or ("child_rows"."tracked"`,
    )
  })

  // A check-in on one of the series' rows may carry no series id (review 3,
  // SERIES-CHECKIN-NO-SERIESID): it counts by its event too.
  it("counts a check-in on one of a series' own rows, by its event id", async () => {
    await collapseDuplicates(USER)
    expect(proxy.calls[0]!.sql).toContain(
      '"check_ins"."event_id" in (select "occurrences"."id" from "events" "occurrences" where "occurrences"."user_id" = "google_event_links"."user_id" and "occurrences"."series_id" = "google_event_links"."series_id")',
    )
  })

  it('logs as kept only the links of a held group that hold a row', async () => {
    const gone = row('c', CAL_C, T2)
    gone[4] = null
    proxy.rows = [row('a', CAL_A, T1, { checkIns: 1 }), row('b', CAL_B, T2, { checkIns: 3 }), gone]
    await collapseDuplicates(USER)
    expect(logger.info.mock.calls[0]![0]).toMatchObject({ groups: 1, held: 1, keep: 2 })
  })
})

// Director ruling, 16:23Z (Q1): an active copy wins over a detached one with
// data, which is left as it is and counted apart, never naming the kind of data.
describe('collapseDuplicates: a detached copy with data (#377 ruling Q1)', () => {
  it.each([
    ['check-ins', { checkIns: 1 }],
    ['an edit or a goal tie', { edited: true }],
    ['a fixed flag', { fixed: true }],
  ] as const)('counts a detached loser with %s as kept both', async (_name, data) => {
    const detached = row('a', CAL_A, T1, data)
    detached[3] = 'detached'
    proxy.rows = [detached, row('b', CAL_B, T2)]
    const plan = await collapseDuplicates(USER)
    expect(plan!.groups[0]!.keep.map((l) => l.id)).toEqual(['b'])
    expect(logger.info.mock.calls[0]![0]).toMatchObject({
      keep: 1,
      retire: 0,
      detach: 0,
      alreadyDetached: 1,
      keptBothDetachedData: 1,
    })
  })

  it('does not count a detached loser with no data', async () => {
    const detached = row('a', CAL_A, T1)
    detached[3] = 'detached'
    proxy.rows = [detached, row('b', CAL_B, T2)]
    await collapseDuplicates(USER)
    expect(logger.info.mock.calls[0]![0]).toMatchObject({
      alreadyDetached: 1,
      keptBothDetachedData: 0,
    })
  })
})

// #377 goal ties, read under the director's ruling (#667's shape): a row that is
// a goal's done event, or a series linked to a goal, is data of the person. Each
// table is read in one owner-bound `exists`, folded into the `edited` bit.
describe('collapseDuplicates: goal ties (#377 ruling)', () => {
  /** The done tie, over the target row, a series' own rows or a fallback's child rows. */
  const DONE_TIE = (n: number) =>
    `exists (select 1 from "goals" where "goals"."done_event_id" = "events"."id" and "goals"."user_id" = $${n})`
  const SERIES_TIE = (n: number) =>
    `exists (select 1 from "goal_series_links" where "goal_series_links"."series_id" = "event_series"."id" and "goal_series_links"."user_id" = $${n})`

  /** The 1-based placeholders a statement binds to `value`. */
  function placeholdersOf(params: readonly unknown[], value: unknown): number[] {
    return params.flatMap((param, index) => (param === value ? [index + 1] : []))
  }

  it("reads each goal tie as one owner-bound exists, on the person's own id", async () => {
    await collapseDuplicates(USER)
    const { sql, params } = proxy.calls[0]!
    const owners = placeholdersOf(params, USER)
    expect(owners.some((n) => sql.includes(DONE_TIE(n)))).toBe(true)
    expect(owners.some((n) => sql.includes(SERIES_TIE(n)))).toBe(true)
  })

  it('checks the done tie on the target row, a series’ own rows and a fallback’s child rows', async () => {
    await collapseDuplicates(USER)
    const { sql } = proxy.calls[0]!
    expect(sql).toContain(
      'exists (select 1 from "events" where "events"."user_id" = "google_event_links"."user_id" and ("events"."id" = "google_event_links"."event_id" or "events"."id" in (select "occurrences"."id"',
    )
    expect(sql).toMatch(/or "events"\."id" in \(select "child_rows"\."id" from/)
  })

  it('names a goal table only inside the two ties, and returns no goal column', async () => {
    await collapseDuplicates(USER)
    const { sql, params } = proxy.calls[0]!
    let rest = sql
    for (const n of placeholdersOf(params, USER))
      rest = rest.replaceAll(DONE_TIE(n), '').replaceAll(SERIES_TIE(n), '')
    expect(rest).not.toMatch(/goal/i)
  })

  /** The top-level columns of a select list, split at the commas outside parentheses and quotes. */
  function columnsOf(list: string): string[] {
    const columns: string[] = []
    let depth = 0
    let quoted = false
    let start = 0
    for (const [index, char] of [...list].entries()) {
      if (char === "'") quoted = !quoted
      else if (quoted) continue
      else if (char === '(') depth += 1
      else if (char === ')') depth -= 1
      else if (char === ',' && depth === 0) {
        columns.push(list.slice(start, index).trim())
        start = index + 1
      }
    }
    return [...columns, list.slice(start).trim()]
  }

  /** How many times `part` appears in `text`. */
  function countOf(text: string, part: string): number {
    return text.split(part).length - 1
  }

  // Review M5: a tie hoisted into a local and also returned as a column of its
  // own, however neutrally named, would put the goal bit beside `edited`.
  it('reads each tie once, only inside the `edited` bit, never as a column of its own', async () => {
    await collapseDuplicates(USER)
    const { sql, params } = proxy.calls[0]!
    const owners = placeholdersOf(params, USER)
    for (const tie of [DONE_TIE, SERIES_TIE]) {
      expect(owners.reduce((sum, n) => sum + countOf(sql, tie(n)), 0)).toBe(1)
    }
    const columns = columnsOf(selected(sql).slice('select '.length))
    expect(columns).toHaveLength(row('a', CAL_A, T1).length)
    expect(columns[EDITED_COLUMN]).toContain(`"events"."status" = 'completed'`)
    expect(columns.filter((column) => /goal/i.test(column))).toEqual([columns[EDITED_COLUMN]])
  })

  it('keeps a goal-tied copy, and logs no goal field', async () => {
    proxy.rows = [row('a', CAL_A, T1), row('b', CAL_B, T2, { edited: true })]
    const plan = await collapseDuplicates(USER)
    expect(plan!.groups[0]!.keep.map((l) => l.id)).toEqual(['b'])
    expect(plan!.groups[0]!.losers.map((l) => [l.link.id, l.action])).toEqual([['a', 'retire']])
    expect(JSON.stringify(logger.info.mock.calls)).not.toMatch(/goal/i)
    expect(Object.keys(plan!.groups[0]!.keep[0]!).join()).not.toMatch(/goal/i)
  })
})
