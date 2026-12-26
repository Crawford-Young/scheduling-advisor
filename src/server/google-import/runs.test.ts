// @vitest-environment node
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The rounds of calendar syncs (cybond-specs#44): one person's "Sync now", and
// the on-read sync that runs it when their newest sync is over an hour old,
// within a time hold. The reads go through a real drizzle query builder on
// the pg-proxy driver, as sync.test.ts does; the one-calendar engine is mocked.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  rows: [] as unknown[][],
  /** Answers for the next statements, in order, before `rows`. */
  queue: [] as unknown[][][],
  fail: null as Error | null,
}))
const engine = vi.hoisted(() => ({ syncGoogleCalendar: vi.fn(), calendarListOnce: vi.fn() }))
const logger = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn() }))
const redis = vi.hoisted(() => ({ noteReminderActivity: vi.fn() }))
const outlook = vi.hoisted(() => ({ credentials: vi.fn() }))
const collapse = vi.hoisted(() => ({ collapseDuplicates: vi.fn() }))

vi.mock('@/lib/logger', () => ({ logger }))
vi.mock('@/lib/redis', () => redis)
vi.mock('@/server/outlook/config', () => ({ outlookCredentials: outlook.credentials }))
vi.mock('@/server/google-import/sync', () => engine)
vi.mock('@/server/google-import/collapse', () => collapse)
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      proxy.calls.push({ sql, params })
      if (proxy.fail !== null) throw proxy.fail
      return { rows: proxy.queue.shift() ?? proxy.rows }
    }),
  }
})

import {
  SETTINGS_MAX_DURATION_S,
  SYNC_INTERVAL_MINUTES,
  type SyncLifetime,
} from '@/lib/google-import'
import {
  MAX_SYNC_NOW_CALENDARS,
  MIN_LEASE_SHARE,
  SYNC_DEADLINE_MARGIN_MS,
  syncIfStale,
  syncPickedCalendars,
  syncUserCalendars,
} from '@/server/google-import/runs'

const USER = 'user-a'
const CAL = 'person@example.com'
const WORK = 'work-calendar-id'

/** A Gaxios-shaped refusal whose message and URL name the calendar (#656). */
function googleRefusal(): Error {
  const url = `https://www.googleapis.com/calendar/v3/calendars/${CAL}/events?access_token=ya29.x`
  return Object.assign(new Error(`refused at ${url}`), {
    name: 'GaxiosError',
    config: { url },
    response: { status: 401, data: { error: { errors: [{ reason: 'authError' }] } } },
  })
}

/** A failed statement as drizzle throws it: the driver error wrapped in a DrizzleQueryError. */
function wrappedQueryError(): DrizzleQueryError {
  return new DrizzleQueryError('select 1 where x = $1', [CAL], new RangeError('driver failure'))
}

/** Nothing of the refusal's message, URL, calendar id or token reached a log. */
function expectNoRefusalText(): void {
  const logged = JSON.stringify(logger.error.mock.calls)
  for (const secret of [CAL, 'refused', 'googleapis', 'ya29']) expect(logged).not.toContain(secret)
}

const T1 = new Date('2027-01-05T12:00:00Z')
const T2 = new Date('2027-01-05T12:00:01Z')
const T3 = new Date('2027-01-05T12:00:02Z')
const T4 = new Date('2027-01-05T12:00:03Z')

const MS_PER_SECOND = 1_000
/** The MCP route's and Cy's chat route's `maxDuration`s, in seconds. */
const MCP_MAX_DURATION_S = 30
const CHAT_MAX_DURATION_S = 300

/** A reader's lifetime: its request started at `T1` unless told otherwise. */
function lifetime(maxDurationS: number, started: Date = T1): SyncLifetime {
  return { startedMs: started.getTime(), maxDurationS }
}
/** A Settings action (Sync now, a pick) whose request started at `T1`. */
const SETTINGS = lifetime(SETTINGS_MAX_DURATION_S)
/** An MCP schedule read whose request started at `T1`. */
const MCP = lifetime(MCP_MAX_DURATION_S)

/**
 * A round's nominal hold (#407 review): its reader's whole `maxDuration`, less
 * the safety margin, so every lease ends before the function can be killed.
 */
function holdOf({ maxDurationS }: SyncLifetime): number {
  return maxDurationS * MS_PER_SECOND - SYNC_DEADLINE_MARGIN_MS
}
/** The instant every lease of a reader's rounds ends by: its request start plus its hold. */
function deadlineOf(reader: SyncLifetime): number {
  return reader.startedMs + holdOf(reader)
}
/** The lease a Settings round gives a calendar it starts at `now`: the time left until its deadline. */
function leaseAt(now: Date): number {
  return deadlineOf(SETTINGS) - now.getTime()
}
/** The first instant that leaves a calendar under the minimum lease (half the hold). */
function tooLate(reader: SyncLifetime): Date {
  return new Date(deadlineOf(reader) - holdOf(reader) * MIN_LEASE_SHARE + 1)
}

/** A clock that reads one instant per call, so each calendar gets its own `now`. */
function clockOf(...instants: Date[]): () => Date {
  let next = 0
  return () => instants[next++]!
}

beforeEach(() => {
  vi.clearAllMocks()
  outlook.credentials.mockReturnValue({ clientId: 'client', clientSecret: 'secret' })
  engine.calendarListOnce.mockImplementation(() => vi.fn())
  proxy.calls.length = 0
  proxy.rows = []
  proxy.queue = []
  proxy.fail = null
})

describe('syncUserCalendars', () => {
  // #407 review: least recently attempted first (never attempted before all), the
  // primary as the tiebreak, so one slow calendar never starves the others. An
  // attempt is its newest sync, recorded failure, or lease (a killed run's stays).
  it("reads only the person's selected calendars, least recently attempted first, bounded", async () => {
    await syncUserCalendars(USER, SETTINGS, clockOf())
    const [read] = proxy.calls
    expect(read!.sql).toContain('from "google_import_calendars"')
    expect(read!.sql).toContain(
      'where ("google_import_calendars"."user_id" = $1 and "google_import_calendars"."selected" = $2)',
    )
    expect(read!.sql).toContain(
      'order by greatest("google_import_calendars"."last_synced_at", "google_import_calendars"."last_error_at", "google_import_calendars"."sync_locked_until") asc nulls first, "google_import_calendars"."is_primary" desc, "google_import_calendars"."calendar_id"',
    )
    expect(read!.params).toEqual([USER, true, MAX_SYNC_NOW_CALENDARS])
  })

  it("syncs each of the person's calendars and returns the tally", async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
    ]
    engine.syncGoogleCalendar
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
    const tally = await syncUserCalendars(USER, SETTINGS, clockOf(T1, T2))
    expect(engine.syncGoogleCalendar.mock.calls).toEqual([
      [USER, CAL, T1, expect.any(Function), leaseAt(T1)],
      [USER, WORK, T2, expect.any(Function), leaseAt(T2)],
    ])
    expect(tally).toEqual({ synced: 2, failed: 0, skipped: 0, lostLease: 0, deferred: 0 })
  })

  it("shares one calendarList reader across the round's calendars (#681 m2)", async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    await syncUserCalendars(USER, SETTINGS, clockOf(T1, T2))
    expect(engine.calendarListOnce.mock.calls).toEqual([[USER]])
    const [reader] = engine.calendarListOnce.mock.results.map((result) => result.value)
    expect(engine.syncGoogleCalendar.mock.calls.map((call) => call[3])).toEqual([reader, reader])
  })

  it('tallies every outcome, each calendar at its own now', async () => {
    const DEN = 'den-calendar-id'
    const GYM = 'gym-calendar-id'
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
      [USER, DEN],
      [USER, GYM],
    ]
    engine.syncGoogleCalendar
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
      .mockResolvedValueOnce({ kind: 'failed', error: 'list:Error' })
      .mockResolvedValueOnce({ kind: 'skipped' })
      .mockResolvedValueOnce({ kind: 'lost-lease' })
    const tally = await syncUserCalendars(USER, SETTINGS, clockOf(T1, T2, T3, T4))
    expect(engine.syncGoogleCalendar.mock.calls).toEqual([
      [USER, CAL, T1, expect.any(Function), leaseAt(T1)],
      [USER, WORK, T2, expect.any(Function), leaseAt(T2)],
      [USER, DEN, T3, expect.any(Function), leaseAt(T3)],
      [USER, GYM, T4, expect.any(Function), leaseAt(T4)],
    ])
    expect(tally).toEqual({ synced: 1, failed: 1, skipped: 1, lostLease: 1, deferred: 0 })
  })

  it('never starts a calendar before the previous one finished', async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
    ]
    let running = 0
    let most = 0
    engine.syncGoogleCalendar.mockImplementation(async () => {
      running += 1
      most = Math.max(most, running)
      await new Promise((resolve) => setTimeout(resolve, 1))
      running -= 1
      return { kind: 'synced', summary: {} }
    })
    await syncUserCalendars(USER, SETTINGS, clockOf(T1, T2))
    expect(most).toBe(1)
  })

  it('counts a run that threw as failed, logs no calendar id, and goes on', async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
    ]
    engine.syncGoogleCalendar
      .mockRejectedValueOnce(Object.assign(new Error(`claim failed for ${CAL}`), { name: 'X' }))
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
    const tally = await syncUserCalendars(USER, SETTINGS, clockOf(T1, T2))
    expect(tally).toEqual({ synced: 1, failed: 1, skipped: 0, lostLease: 0, deferred: 0 })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'X' },
      'Google calendar sync threw',
    )
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(CAL)
  })

  it("logs a thrown Google refusal's status and reason, never its message or URL (#656)", async () => {
    proxy.rows = [[USER, CAL]]
    engine.syncGoogleCalendar.mockRejectedValueOnce(googleRefusal())
    await syncUserCalendars(USER, SETTINGS, clockOf(T1))
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'GaxiosError', httpStatus: 401, googleReason: 'authError' },
      'Google calendar sync threw',
    )
    expectNoRefusalText()
  })

  it("logs the driver error's class when a calendar's run throws a wrapped statement error (#661)", async () => {
    proxy.rows = [[USER, CAL]]
    engine.syncGoogleCalendar.mockRejectedValueOnce(wrappedQueryError())
    await syncUserCalendars(USER, SETTINGS, clockOf(T1))
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'RangeError' },
      'Google calendar sync threw',
    )
  })

  it('defaults to the wall clock', async () => {
    proxy.rows = [[USER, CAL]]
    engine.syncGoogleCalendar.mockResolvedValueOnce({ kind: 'skipped' })
    const before = Date.now()
    await syncUserCalendars(USER, lifetime(SETTINGS_MAX_DURATION_S, new Date(before)))
    const now = engine.syncGoogleCalendar.mock.calls[0]![2] as Date
    expect(now.getTime()).toBeGreaterThanOrEqual(before)
    expect(now.getTime()).toBeLessThanOrEqual(Date.now())
  })

  it('returns an empty tally when nothing is selected', async () => {
    expect(await syncUserCalendars(USER, SETTINGS)).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      lostLease: 0,
      deferred: 0,
    })
  })

  // #407 review: a Settings action's function dies at its page's maxDuration,
  // counted from the request's start, so every lease ends at that deadline less
  // the margin: a run that outlives it records LeaseExpired before the kill.
  it("leases every calendar until its request's deadline, less the margin (#407, #411)", async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    const late = new Date(tooLate(SETTINGS).getTime() - 1)
    await syncUserCalendars(USER, SETTINGS, clockOf(T2, late))
    const calls = engine.syncGoogleCalendar.mock.calls
    const ends = calls.map(([, , now, , leaseMs]) => (now as Date).getTime() + (leaseMs as number))
    // 60 s less 5 s from the request's start, never from the round's.
    const DEADLINE = T1.getTime() + 55_000
    expect(ends).toEqual([DEADLINE, DEADLINE])
    // The last calendar a round starts still has the minimum lease: half the hold.
    expect(calls.map((call) => call[4])).toEqual([55_000 - 1_000, 27_500])
  })

  it('starts no calendar with under the minimum lease left, and counts the rest as deferred (#407)', async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
      [USER, 'third'],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    const tally = await syncUserCalendars(USER, SETTINGS, clockOf(T1, T2, tooLate(SETTINGS)))
    expect(tally).toEqual({ synced: 2, failed: 0, skipped: 0, lostLease: 0, deferred: 1 })
    expect(engine.syncGoogleCalendar.mock.calls.map((call) => call[1])).toEqual([CAL, WORK])
  })

  it('defers every calendar when its request started too long ago', async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
    ]
    const tally = await syncUserCalendars(USER, SETTINGS, clockOf(tooLate(SETTINGS)))
    expect(tally).toEqual({ synced: 0, failed: 0, skipped: 0, lostLease: 0, deferred: 2 })
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })

  // #407 review: a clock that steps back never stretches a lease past the hold.
  it('gives a calendar at most the whole hold when the clock reads before the request began', async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    const stepBack = new Date(T1.getTime() - 60_000)
    await syncUserCalendars(USER, SETTINGS, clockOf(T1, stepBack))
    expect(engine.syncGoogleCalendar.mock.calls.map((call) => call[4])).toEqual([
      holdOf(SETTINGS),
      holdOf(SETTINGS),
    ])
  })
})

// #407 review: a round's deadline is its reader's request start plus its
// route's maxDuration, less a margin the run needs to record a lost lease.
describe('the round deadlines', () => {
  const HALF = 0.5
  const FIVE_SECONDS_MS = 5_000

  it('end five seconds before the function can be killed, and start a calendar with half the hold', () => {
    expect(SYNC_DEADLINE_MARGIN_MS).toBe(FIVE_SECONDS_MS)
    expect(MIN_LEASE_SHARE).toBe(HALF)
  })
})

// #414 / #411: a pick's first sync is the same bounded round as Sync now.
describe('syncPickedCalendars', () => {
  it('syncs each picked calendar in turn, sharing one calendarList reader', async () => {
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    const tally = await syncPickedCalendars(USER, [CAL, WORK], SETTINGS, clockOf(T1, T2))
    expect(engine.calendarListOnce.mock.calls).toEqual([[USER]])
    const [reader] = engine.calendarListOnce.mock.results.map((result) => result.value)
    expect(engine.syncGoogleCalendar.mock.calls).toEqual([
      [USER, CAL, T1, reader, leaseAt(T1)],
      [USER, WORK, T2, reader, leaseAt(T2)],
    ])
    expect(tally).toEqual({ synced: 2, failed: 0, skipped: 0, lostLease: 0, deferred: 0 })
    expect(proxy.calls).toEqual([])
  })

  it('starts no pick with under the minimum lease left and logs counts only', async () => {
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'failed', error: 'list:Error' })
    const tally = await syncPickedCalendars(
      USER,
      [CAL, WORK],
      SETTINGS,
      clockOf(T1, tooLate(SETTINGS)),
    )
    expect(tally).toEqual({ synced: 0, failed: 1, skipped: 0, lostLease: 0, deferred: 1 })
    expect(logger.info).toHaveBeenCalledWith(
      { userId: USER, tally: { synced: 0, failed: 1, skipped: 0, lostLease: 0 }, deferred: 1 },
      'Synced picked Google calendars',
    )
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(CAL)
  })

  it('counts a pick whose run threw as failed and goes on', async () => {
    engine.syncGoogleCalendar
      .mockRejectedValueOnce(Object.assign(new Error(`claim failed for ${CAL}`), { name: 'X' }))
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
    const tally = await syncPickedCalendars(USER, [CAL, WORK], SETTINGS, clockOf(T1, T2))
    expect(tally).toMatchObject({ synced: 1, failed: 1 })
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(CAL)
  })

  it('does nothing for no picks', async () => {
    expect(await syncPickedCalendars(USER, [], SETTINGS)).toEqual({
      synced: 0,
      failed: 0,
      skipped: 0,
      lostLease: 0,
      deferred: 0,
    })
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })
})

// Outlook calendars picked while it was on stay picked while it is off, and
// would only fail (cybond-specs#62).
describe('while Outlook is off', () => {
  const GOOGLE_ONLY =
    'where ("google_import_calendars"."user_id" = $1 and "google_import_calendars"."selected" = $2 and "google_import_calendars"."calendar_id" not like $3)'

  beforeEach(() => outlook.credentials.mockReturnValue(null))

  it("a round reads none of the person's Outlook calendars", async () => {
    await syncUserCalendars(USER, SETTINGS, clockOf())
    expect(proxy.calls[0]!.sql).toContain(GOOGLE_ONLY)
    expect(proxy.calls[0]!.params).toEqual([USER, true, 'outlook:%', MAX_SYNC_NOW_CALENDARS])
  })

  it('and neither does the staleness read', async () => {
    await syncIfStale(USER, MCP, clockOf(T1))
    expect(proxy.calls[0]!.sql).toContain(GOOGLE_ONLY)
    expect(proxy.calls[0]!.params).toEqual([USER, true, 'outlook:%'])
  })
})

describe('syncIfStale', () => {
  const STALE_AFTER_MS = SYNC_INTERVAL_MINUTES * 60_000
  /** One answer of the staleness read: selected count, newest attempt, a live lease. */
  function state(selected: number, newest: Date | null, busy = false): unknown[][] {
    return [[selected, newest?.toISOString() ?? null, busy]]
  }
  const at = (ms: number): Date => new Date(T1.getTime() + ms)
  const ago = (ms: number): Date => new Date(T1.getTime() - ms)

  // #407 review: the newest attempt counts a lease a killed run left behind, so
  // a run cut off before it could record a failure still backs the next read off.
  it("reads the newest attempt (sync, failure or lease) and any live lease of the person's selected calendars", async () => {
    proxy.queue = [state(0, null)]
    await syncIfStale(USER, MCP, clockOf(T1))
    expect(proxy.calls).toHaveLength(1)
    const [read] = proxy.calls
    expect(read!.sql).toContain('count(*)')
    expect(read!.sql).toContain(
      'max(greatest("google_import_calendars"."last_synced_at", "google_import_calendars"."last_error_at", "google_import_calendars"."sync_locked_until"))',
    )
    expect(read!.sql).toContain('coalesce(bool_or("sync_locked_until" > now()), false)')
    expect(read!.sql).toContain(
      'where ("google_import_calendars"."user_id" = $1 and "google_import_calendars"."selected" = $2)',
    )
    expect(read!.params).toEqual([USER, true])
  })

  it('does nothing when no calendar is selected', async () => {
    proxy.queue = [state(0, null)]
    expect(await syncIfStale(USER, MCP, clockOf(T1))).toEqual({ kind: 'none-selected' })
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })

  it('does nothing when the read answers no row', async () => {
    expect(await syncIfStale(USER, MCP, clockOf(T1))).toEqual({ kind: 'none-selected' })
    expect(proxy.calls).toHaveLength(1)
  })

  it('does nothing while the newest sync is under an hour old', async () => {
    proxy.queue = [state(2, ago(STALE_AFTER_MS - 1))]
    expect(await syncIfStale(USER, MCP, clockOf(T1))).toEqual({ kind: 'fresh' })
    expect(proxy.calls).toHaveLength(1)
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })

  it('does nothing at exactly an hour: only more than an hour is stale', async () => {
    proxy.queue = [state(1, ago(STALE_AFTER_MS))]
    expect(await syncIfStale(USER, MCP, clockOf(T1))).toEqual({ kind: 'fresh' })
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })

  it('skips, cheaply, while another run holds a lease', async () => {
    proxy.queue = [state(1, ago(2 * STALE_AFTER_MS), true)]
    expect(await syncIfStale(USER, MCP, clockOf(T1))).toEqual({ kind: 'busy' })
    expect(proxy.calls).toHaveLength(1)
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })

  // The reminder sender's gate: no rate limiter stands before an on-read sync.
  it('notes activity once, before the first import, and only when it will sync', async () => {
    redis.noteReminderActivity.mockClear()
    for (const idle of [
      state(0, null),
      state(1, ago(STALE_AFTER_MS)),
      state(1, ago(2 * STALE_AFTER_MS), true),
    ]) {
      proxy.queue = [idle]
      await syncIfStale(USER, MCP, clockOf(T1))
    }
    expect(redis.noteReminderActivity).not.toHaveBeenCalled()

    proxy.queue = [
      state(2, null),
      [
        [USER, CAL],
        [USER, WORK],
      ],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    await syncIfStale(USER, MCP, clockOf(T1, at(1), at(2)))
    expect(engine.syncGoogleCalendar).toHaveBeenCalledTimes(2)
    expect(redis.noteReminderActivity).toHaveBeenCalledTimes(1)
    expect(redis.noteReminderActivity.mock.invocationCallOrder[0]).toBeLessThan(
      engine.syncGoogleCalendar.mock.invocationCallOrder[0]!,
    )
  })

  it("runs Sync now's round when the newest sync is over an hour old, and logs counts only", async () => {
    proxy.queue = [
      state(2, ago(STALE_AFTER_MS + 1)),
      [
        [USER, CAL],
        [USER, WORK],
      ],
    ]
    engine.syncGoogleCalendar
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
      .mockResolvedValueOnce({ kind: 'skipped' })
    const outcome = await syncIfStale(USER, MCP, clockOf(T1, at(1), at(2)))
    expect(outcome).toEqual({
      kind: 'ran',
      tally: { synced: 1, failed: 0, skipped: 1, lostLease: 0 },
      deferred: 0,
    })
    expect(proxy.calls[1]!.params).toEqual([USER, true, MAX_SYNC_NOW_CALENDARS])
    // Each lease ends at the MCP request's deadline: 30 s less 5 s from its start (#411).
    expect(engine.syncGoogleCalendar.mock.calls).toEqual([
      [USER, CAL, at(1), expect.any(Function), 25_000 - 1],
      [USER, WORK, at(2), expect.any(Function), 25_000 - 2],
    ])
    expect(logger.info).toHaveBeenCalledWith(
      { userId: USER, tally: outcome.kind === 'ran' ? outcome.tally : null, deferred: 0 },
      'Synced stale Google calendars',
    )
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(CAL)
  })

  it("shares one calendarList reader across the stale round's calendars (#681 m2)", async () => {
    proxy.queue = [
      state(2, null),
      [
        [USER, CAL],
        [USER, WORK],
      ],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    await syncIfStale(USER, MCP, clockOf(T1, at(1), at(2)))
    expect(engine.calendarListOnce.mock.calls).toEqual([[USER]])
    const [reader] = engine.calendarListOnce.mock.results.map((result) => result.value)
    expect(engine.syncGoogleCalendar.mock.calls.map((call) => call[3])).toEqual([reader, reader])
  })

  it('runs when no selected calendar has ever synced', async () => {
    proxy.queue = [state(1, null), [[USER, CAL]]]
    engine.syncGoogleCalendar.mockResolvedValueOnce({ kind: 'synced', summary: {} })
    expect(await syncIfStale(USER, MCP, clockOf(T1, at(1)))).toMatchObject({
      kind: 'ran',
      deferred: 0,
    })
    expect(engine.syncGoogleCalendar).toHaveBeenCalledTimes(1)
  })

  it('starts no calendar with under the minimum lease left and defers the rest to a later read', async () => {
    proxy.queue = [
      state(3, null),
      [
        [USER, CAL],
        [USER, WORK],
        [USER, 'third'],
      ],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    const last = new Date(tooLate(MCP).getTime() - 1)
    const clock = clockOf(T1, last, tooLate(MCP))
    expect(await syncIfStale(USER, MCP, clock)).toEqual({
      kind: 'ran',
      tally: { synced: 1, failed: 0, skipped: 0, lostLease: 0 },
      deferred: 2,
    })
    // The calendar started last still has the minimum lease: half of 25 s.
    expect(engine.syncGoogleCalendar.mock.calls).toEqual([
      [USER, CAL, last, expect.any(Function), 12_500],
    ])
  })

  // #407 review: each reader's rounds end at its own request's deadline, so a
  // long-lived reader (Cy's chat route, 300 s) gives a slow calendar the time.
  it("leases until the reader's own deadline when the read passes a longer lifetime", async () => {
    const CHAT = lifetime(CHAT_MAX_DURATION_S)
    proxy.queue = [
      state(3, null),
      [
        [USER, CAL],
        [USER, WORK],
        [USER, 'third'],
      ],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    const last = new Date(tooLate(CHAT).getTime() - 1)
    const clock = clockOf(T1, at(1), last, tooLate(CHAT))
    expect(await syncIfStale(USER, CHAT, clock)).toEqual({
      kind: 'ran',
      tally: { synced: 2, failed: 0, skipped: 0, lostLease: 0 },
      deferred: 1,
    })
    expect(engine.syncGoogleCalendar.mock.calls.map((call) => call[4])).toEqual([
      295_000 - 1,
      147_500,
    ])
  })

  // #407 review MAJOR 2: Cy's getWeekSchedule round runs in after(), once the
  // reply's stream ends, which may be minutes into the request. Its leases still
  // end at the chat request's deadline, never 300 s after the round's start.
  it("ends a late chat round's leases at the chat request's deadline", async () => {
    const CHAT = lifetime(CHAT_MAX_DURATION_S)
    const ROUND_START = at(100_000)
    proxy.queue = [state(1, null), [[USER, CAL]]]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    await syncIfStale(USER, CHAT, clockOf(ROUND_START, ROUND_START))
    const [[, , now, , leaseMs]] = engine.syncGoogleCalendar.mock.calls as [
      [string, string, Date, unknown, number],
    ]
    expect(now.getTime() + leaseMs).toBe(T1.getTime() + 295_000)
    expect(leaseMs).toBe(195_000)
  })

  it('defers a chat round that starts with under half its hold left before the deadline', async () => {
    const CHAT = lifetime(CHAT_MAX_DURATION_S)
    const ROUND_START = at(150_000)
    proxy.queue = [state(1, null), [[USER, CAL]]]
    expect(await syncIfStale(USER, CHAT, clockOf(ROUND_START, ROUND_START))).toEqual({
      kind: 'ran',
      tally: { synced: 0, failed: 0, skipped: 0, lostLease: 0 },
      deferred: 1,
    })
    expect(engine.syncGoogleCalendar).not.toHaveBeenCalled()
  })

  it("never gives a calendar more than the hold when the clock reads before the request's start", async () => {
    proxy.queue = [state(1, null), [[USER, CAL]]]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    await syncIfStale(USER, MCP, clockOf(T1, ago(30_000)))
    expect(engine.syncGoogleCalendar.mock.calls.map((call) => call[4])).toEqual([holdOf(MCP)])
  })

  it('swallows a failed read: logs a class name, never the message, and never throws', async () => {
    proxy.fail = new Error(`connection lost for ${CAL}`)
    expect(await syncIfStale(USER, MCP, clockOf(T1))).toEqual({ kind: 'error' })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: expect.any(String) },
      'Stale Google sync failed',
    )
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('connection lost')
  })

  it("logs a Google refusal's status and reason, unwrapped from drizzle's error (#656)", async () => {
    proxy.fail = googleRefusal()
    expect(await syncIfStale(USER, MCP, clockOf(T1))).toEqual({ kind: 'error' })
    expect(logger.error).toHaveBeenCalledWith(
      {
        userId: USER,
        errorName: expect.any(String),
        httpStatus: 401,
        googleReason: 'authError',
      },
      'Stale Google sync failed',
    )
    expectNoRefusalText()
  })

  it("logs the driver error's class when the read fails inside drizzle's wrapper (#661)", async () => {
    proxy.fail = new RangeError(`connection lost for ${CAL}`)
    expect(await syncIfStale(USER, MCP, clockOf(T1))).toEqual({ kind: 'error' })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'RangeError' },
      'Stale Google sync failed',
    )
  })

  it('defaults to the wall clock', async () => {
    proxy.queue = [state(1, new Date())]
    expect(await syncIfStale(USER, lifetime(MCP_MAX_DURATION_S, new Date()))).toEqual({
      kind: 'fresh',
    })
  })
})

describe('the duplicate collapse after a round (#377)', () => {
  const ago = (ms: number): Date => new Date(T1.getTime() - ms)

  it("plans the person's collapse once, after every calendar of a round that synced one", async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
    ]
    engine.syncGoogleCalendar
      .mockResolvedValueOnce({ kind: 'synced', summary: {} })
      .mockResolvedValueOnce({ kind: 'failed', error: 'list:Error' })
    await syncUserCalendars(USER, SETTINGS, clockOf(T1, T2))
    expect(collapse.collapseDuplicates.mock.calls).toEqual([[USER]])
    const [collapsed] = collapse.collapseDuplicates.mock.invocationCallOrder
    for (const order of engine.syncGoogleCalendar.mock.invocationCallOrder) {
      expect(order).toBeLessThan(collapsed!)
    }
  })

  // Review M17: the plan names calendar ids and iCalUIDs; the round drops it
  // whole, so no log line and no result of either round carries any of it.
  it('logs and returns nothing of the plan', async () => {
    const secrets = ['plan-calendar-sentinel', 'plan-uid-sentinel', 'plan-link-sentinel']
    const [calendarId, icalUid, id] = secrets
    const link = { id, calendarId, icalUid, kind: 'event', state: 'active', edited: true }
    collapse.collapseDuplicates.mockResolvedValue({
      groups: [{ keep: [link], losers: [{ link, action: 'detach' }] }],
      held: 0,
      truncated: false,
    })
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    proxy.rows = [[USER, CAL]]
    const now = await syncUserCalendars(USER, SETTINGS, clockOf(T1))
    proxy.queue = [[[1, null, false]]]
    const stale = await syncIfStale(USER, MCP, clockOf(T1, T1))
    expect(collapse.collapseDuplicates).toHaveBeenCalledTimes(2)
    const seen = JSON.stringify([now, stale, logger.info.mock.calls, logger.error.mock.calls])
    for (const secret of secrets) expect(seen).not.toContain(secret)
  })

  it('plans nothing when no calendar of the round synced', async () => {
    proxy.rows = [
      [USER, CAL],
      [USER, WORK],
      [USER, 'third'],
    ]
    engine.syncGoogleCalendar
      .mockResolvedValueOnce({ kind: 'failed', error: 'list:Error' })
      .mockResolvedValueOnce({ kind: 'skipped' })
      .mockResolvedValueOnce({ kind: 'lost-lease' })
    await syncUserCalendars(USER, SETTINGS, clockOf(T1, T2, T3))
    expect(collapse.collapseDuplicates).not.toHaveBeenCalled()
  })

  it('plans nothing for an empty round', async () => {
    await syncUserCalendars(USER, SETTINGS, clockOf())
    expect(collapse.collapseDuplicates).not.toHaveBeenCalled()
  })

  it('plans the collapse after a stale round, within its hold', async () => {
    proxy.queue = [
      [[1, ago(SYNC_INTERVAL_MINUTES * 60_000 + 1).toISOString(), false]],
      [[USER, CAL]],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    await syncIfStale(USER, MCP, clockOf(T1, T1))
    expect(collapse.collapseDuplicates.mock.calls).toEqual([[USER]])
  })

  it('leaves the collapse to a later read when the hold cut the round', async () => {
    proxy.queue = [
      [[2, null, false]],
      [
        [USER, CAL],
        [USER, WORK],
      ],
    ]
    engine.syncGoogleCalendar.mockResolvedValue({ kind: 'synced', summary: {} })
    await syncIfStale(USER, MCP, clockOf(T1, T1, tooLate(MCP)))
    expect(engine.syncGoogleCalendar).toHaveBeenCalledTimes(1)
    expect(collapse.collapseDuplicates).not.toHaveBeenCalled()
  })
})
