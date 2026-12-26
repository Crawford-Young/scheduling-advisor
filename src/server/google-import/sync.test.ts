// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// One calendar's sync run (cybond-specs#44), as the SQL that would reach
// Postgres: the lease claim and release, the reads, and the run's one batch
// with its lease guard. The run goes through a real drizzle query builder on
// the pg-proxy driver, as src/server/core/series.sql.test.ts does; `respond`
// plays the database and the Google read client is mocked. The real Postgres
// run is tests/integration/google-import-sync.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

/** Where a batch begins in the recorded calls. */
const BATCH = vi.hoisted(() => '-- batch')
/** What every batch begins with. */
const PERSON_LOCK = 'select "id" from "users" where "users"."id" = $1 for no key update'

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
}))
const read = vi.hoisted(() => ({
  getGoogleEvent: vi.fn(),
  listGoogleCalendars: vi.fn(),
  listGoogleEvents: vi.fn(),
  listGoogleEventsByUid: vi.fn(),
  listGoogleInstances: vi.fn(),
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/server/generation', () => ({ occurrenceAt: vi.fn(), planSeriesGeneration: vi.fn() }))
vi.mock('@/server/google-import/reader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/google-import/reader')>()
  return { ...actual, readerFor: vi.fn(actual.readerFor) }
})
vi.mock('@/server/services/impl/google-calendar-read', () => read)
vi.mock('@/server/outlook/access', () => ({ outlookAccess: vi.fn() }))
vi.mock('@/server/outlook/reader', () => ({ outlookReader: vi.fn() }))
vi.mock('@/server/sharing-choice-rows', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/server/sharing-choice-rows')>()
  return {
    ...original,
    sharingChoicesOf: vi.fn(original.sharingChoicesOf),
    storedSessionsOf: vi.fn(original.storedSessionsOf),
  }
})
vi.mock('@/server/google-import/plan', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/google-import/plan')>()
  return { ...actual, planSync: vi.fn(actual.planSync) }
})
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql, params }
    proxy.calls.push(call)
    return { rows: proxy.respond(call) }
  })
  // pg-proxy has no batch: this one marks where it begins, then sends its
  // statements in order, as neon-http's one transaction request does.
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    proxy.calls.push({ sql: BATCH, params: [] })
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import { getTableColumns } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { eventSeries } from '@/db/schema'
import { storedCalendarId } from '@/lib/calendar-provider'
import {
  DESELECTED_ETAG,
  FIRST_SYNC_PAST_DAYS,
  SYNC_LEASE_EXPIRED_ERROR,
  type GoogleImportSummary,
} from '@/lib/google-import'
import { MAPPER_VERSION } from '@/lib/google-rrule'
import { logger } from '@/lib/logger'
import { occurrenceAt, planSeriesGeneration, type GenerationPlan } from '@/server/generation'
import { planSync, type SyncPlan } from '@/server/google-import/plan'
import { readerFor } from '@/server/google-import/reader'
import { outlookReader } from '@/server/outlook/reader'
import {
  sharingChoicesOf,
  storedSessionsOf,
  type ReadSharingChoice,
} from '@/server/sharing-choice-rows'
import {
  ADOPT_ROWS_PER_READ,
  ADOPT_SETTLE_MS,
  MAX_ADOPTIONS_PER_RUN,
  SYNC_LEASE_MS,
  calendarListOnce,
  syncGoogleCalendar,
} from '@/server/google-import/sync'
import type { GoogleEvent } from '@/server/services/impl/google-calendar-read'
import { GoogleTokenRefreshError } from '@/server/services/errors'

const USER = 'user-a'
const CAL = 'person@example.com'
const NOW = new Date('2026-01-05T09:30:00.000Z')
const LEASE = new Date(NOW.getTime() + SYNC_LEASE_MS)
/** The batch guard's answer once it matches no row: `select 1 / count(*)` divides by zero. */
const DIVISION_ERROR = Object.assign(new Error('division by zero'), {
  name: 'NeonDbError',
  code: '22012',
})
/**
 * A batch guard's "not yet started" test (#421): the run's `now` carried to the
 * batch's own instant by the time since the claim, on the database's clock.
 */
const NOT_STARTED = '"events"."start_at" > (?::timestamptz + (now() - ?::timestamptz))'
/** A link's row, still changeable at the batch's instant (#419): the update's own test. */
const CHANGEABLE_ROW =
  'select "id" from "events" where ("events"."id" = "google_event_links"."event_id"' +
  ` and "events"."user_id" = ? and "events"."fixed" = ? and "events"."status" = ? and ${NOT_STARTED})`
/** The detach of a rewritten row's link the update will refuse (#419), up to its event ids. */
const DETACH_REFUSED =
  'update "google_event_links" set "state" = ?, "updated_at" = ? where (("google_event_links"."user_id" = ?' +
  ' and "google_event_links"."calendar_id" = ?) and "google_event_links"."event_id" in '
/** How long before its claim a run's `now` was taken, in a case that sets them apart. */
const RUN_LEAD_MS = 60_000
const MS_PER_DAY = 86_400_000
const OLD_TOKEN = 'token-old'
const NEW_TOKEN = 'token-new'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const EVENT = '22222222-2222-4222-8222-bbbbbbbbbbbb'
/** A series the run ends (#771): its upcoming rows go, checked in or not. */
const ENDED_SERIES = '33333333-3333-4333-8333-cccccccccccc'
const MINE = '33333333-3333-4333-8333-cccccccccccc'
const STAMP = '2026-01-01 00:00:00+00'
const MARK = new Date('2026-03-02T00:00:00.000Z')
/** A target's two stamps, the row's and its link's, as the sync last wrote them (#733). */
const SYNCED = ['2026-01-01 00:00:00', '2026-01-01 00:00:00+00'] as const
/** More event rows than one multi-row INSERT carries (500), so they go as two. */
const MANY_EVENTS = 501
const EMPTY_SUMMARY: GoogleImportSummary = {
  created: 0,
  updated: 0,
  removed: 0,
  fallbackEvents: 0,
  fallbackMasters: 0,
}

/** A named error, as the stored `stage:errorName` reads it. */
function failure(name: string): Error {
  return Object.assign(new Error('boom: a value that must never be stored'), { name })
}

function listed(items: readonly GoogleEvent[], nextSyncToken = NEW_TOKEN) {
  return { kind: 'events', events: items, nextSyncToken } as const
}

/** A statement with its numbered placeholders made one mark, so a case can read its shape. */
function shape(sql: string): string {
  return sql.replaceAll(/\$\d+/g, '?')
}

function sent(): string[] {
  return proxy.calls.map((call) => shape(call.sql))
}

function callsMatching(pattern: RegExp): Call[] {
  return proxy.calls.filter((call) => pattern.test(call.sql))
}

/** The batch's calls after its first, the person's lock. */
function batchCalls(): Call[] {
  const start = proxy.calls.findIndex((call) => call.sql === BATCH)
  if (start === -1) return []
  const [lock, ...rest] = proxy.calls.slice(start + 1)
  expect(lock).toEqual({ sql: PERSON_LOCK, params: [USER] })
  return rest
}

/** The claimed row: token, first sync, zone, colour, last sync, in the claim's RETURNING order. */
interface Claimed {
  readonly syncToken: string | null
  readonly firstSyncedAt: string | null
  readonly timeZone: string | null
  /** The stored calendar colour (#674); null asks for the one-off calendarList backfill. */
  readonly backgroundColor: string | null
  /** The stored adoption cursor (#377): the last release it passed, or null for none yet. */
  readonly adoptCursorReleasedAt: string | null
  readonly adoptCursorLinkId: string | null
  /** The stored last summary, as the driver answers jsonb; its `mapperVersion` (#756). */
  readonly lastSummary: GoogleImportSummary | null
  /** What the run before failed with; null when it did not. */
  readonly lastError?: string | null
  /** When the calendar was added. */
  readonly createdAt?: string
}

/** A colour a refresh already stored: no run reads calendarList for it. */
const STORED_COLOR = '#4986e7'
/** When a scenario's calendar was added, unless it says otherwise. */
const ADDED_AT = '2026-01-01 00:00:00+00'
const FIRST_RUN: Claimed = {
  syncToken: null,
  firstSyncedAt: null,
  timeZone: 'America/New_York',
  backgroundColor: STORED_COLOR,
  adoptCursorReleasedAt: null,
  adoptCursorLinkId: null,
  lastSummary: null,
}
const LATER_RUN: Claimed = {
  syncToken: OLD_TOKEN,
  firstSyncedAt: STAMP,
  timeZone: 'America/New_York',
  backgroundColor: STORED_COLOR,
  adoptCursorReleasedAt: null,
  adoptCursorLinkId: null,
  lastSummary: { ...EMPTY_SUMMARY, mapperVersion: MAPPER_VERSION },
}

/** One `event_series` row as the driver answers it: a value per column, in column order. */
function seriesColumns(overrides: Record<string, unknown> = {}): unknown[] {
  const row: Record<string, unknown> = {
    id: SERIES,
    userId: USER,
    title: 'Gym',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    fixed: false,
    details: [],
    freq: 'daily',
    startMinutes: 540,
    durationMin: 30,
    slots: [],
    createdAt: STAMP,
    updatedAt: STAMP,
    ...overrides,
  }
  return Object.keys(getTableColumns(eventSeries)).map((column) => row[column] ?? null)
}

interface Scenario {
  readonly claimed?: Claimed | null
  readonly links?: unknown[][]
  readonly targets?: unknown[][]
  readonly series?: unknown[][]
  readonly occurrences?: unknown[][]
  /** The rows at a listed override's slot (#420). */
  readonly slotRows?: unknown[][]
  readonly matches?: unknown[][]
  /** The person's unlinked series at a listed master's first start (#415). */
  readonly seriesMatches?: unknown[][]
  /** Google ids another of the person's calendars links. */
  readonly copies?: unknown[][]
  /** iCalUIDs another of the person's calendars links: uid, master id, original start. */
  readonly owners?: unknown[][]
  /** Released links in the person's other calendars (#377 adoption): id, uid, release. */
  readonly adoptable?: unknown[][]
  /** Deselected calendars' released links (#377 move): id, calendar, created, then a link's columns. */
  readonly donors?: unknown[][]
  /** The donors' target rows: an event's columns, checked in, then its and its link's stamps. */
  readonly donorTargets?: unknown[][]
  /** The donors' series rows. */
  readonly donorSeries?: unknown[][]
  /** The donor calendars' zones (#751): calendar id, zone. */
  readonly donorZones?: unknown[][]
  /** Released series links of the listed masters' meetings (#735): calendar, id, series, uid. */
  readonly released?: unknown[][]
  /** Their kept upcoming rows: series, check-in's series, start. */
  readonly keptRows?: unknown[][]
  /** Their masters' kept override links: uid, calendar, master id, original start. */
  readonly keptOverrides?: unknown[][]
  /** Throws for the first statement that matches. */
  readonly fail?: { readonly on: RegExp; readonly error: Error }
  /** The run's own lease ran out: the lease-expired write matches its row (#407). */
  readonly leaseExpired?: boolean
}

const CLAIM =
  /^update "google_import_calendars" set "sync_locked_until" = date_trunc\('milliseconds', now\(\) .* returning /
const LINK_READ = /^select "google_event_id", .* from "google_event_links" where /
const TARGET_READ = /^select .* from "google_event_links" inner join "events" /
const SERIES_READ = /^select .* from "google_event_links" inner join "event_series" /
const OCCURRENCE_READ = /^select .* from "events" where .*"events"\."series_id" in /
const SLOT_READ = /^select .* from "events" where .*"events"\."series_id" = /
const MATCH_READ = /^select "id", "title", "start_at" from "events" where /
const SERIES_MATCH_READ =
  /^select "id", "title", "starts_at", "freq", .* from "event_series" where /
const COPY_READ = /^select "google_event_id" from "google_event_links" where /
const UID_READ =
  /^select "ical_uid", "recurring_event_id", "original_start_at" from "google_event_links" where /
const UID_FILL = /^update "google_event_links" set "ical_uid" = case /
const ADOPT_READ =
  /^select "id", "ical_uid", "released_at", "google_event_id" from "google_event_links" /
const GUARD = /^with "guard" as \(update "google_import_calendars" /
const DONOR_READ =
  /^select "id", "calendar_id", "created_at", "google_event_id", .* from "google_event_links" where /
const DONOR_TARGET_READ =
  /^select .* from "google_event_links" inner join "events" .*"google_event_links"\."id" in /
// Never the batch's series commit point, which selects no column (#401 m5).
const DONOR_SERIES_READ = /^select "id", .* from "event_series" where /
const DONOR_ZONE_READ = /^select "calendar_id", "time_zone" from "google_import_calendars" where /
const MOVE = /^with "moved" as \(update "google_event_links" /
/** The lease-expired write: `last_error` set only while this run's own lease has run out (#407). */
const EXPIRED_WRITE =
  /^update "google_import_calendars" set "last_error" = .* <= now\(\)\) returning /
const RELEASED_READ =
  /^select "calendar_id", "google_event_id", "series_id", "ical_uid" from "google_event_links" /
const KEPT_ROW_READ = /^select .* from "events" left join "check_ins" /
const KEPT_OVERRIDE_READ =
  /^select "ical_uid", "calendar_id", "recurring_event_id", "original_start_at" from /

function play(scenario: Scenario): void {
  const claimed = scenario.claimed === undefined ? LATER_RUN : scenario.claimed
  proxy.respond = (call) => {
    if (scenario.fail?.on.test(call.sql)) throw scenario.fail.error
    if (CLAIM.test(call.sql)) {
      // The database computes the lease: it answers the value it stored.
      return claimed
        ? [
            [
              LEASE.toISOString(),
              claimed.syncToken,
              claimed.firstSyncedAt,
              claimed.timeZone,
              claimed.backgroundColor,
              claimed.adoptCursorReleasedAt,
              claimed.adoptCursorLinkId,
              claimed.lastSummary,
              claimed.lastError ?? null,
              claimed.createdAt ?? ADDED_AT,
            ],
          ]
        : []
    }
    if (RELEASED_READ.test(call.sql)) return scenario.released ?? []
    if (KEPT_ROW_READ.test(call.sql)) return scenario.keptRows ?? []
    if (KEPT_OVERRIDE_READ.test(call.sql)) return scenario.keptOverrides ?? []
    if (LINK_READ.test(call.sql)) return scenario.links ?? []
    if (DONOR_TARGET_READ.test(call.sql)) return scenario.donorTargets ?? []
    if (TARGET_READ.test(call.sql)) return scenario.targets ?? []
    if (SERIES_READ.test(call.sql)) return scenario.series ?? []
    if (OCCURRENCE_READ.test(call.sql)) return scenario.occurrences ?? []
    if (SLOT_READ.test(call.sql)) return scenario.slotRows ?? []
    if (MATCH_READ.test(call.sql)) return scenario.matches ?? []
    if (SERIES_MATCH_READ.test(call.sql)) return scenario.seriesMatches ?? []
    if (COPY_READ.test(call.sql)) return scenario.copies ?? []
    if (UID_READ.test(call.sql)) return scenario.owners ?? []
    if (ADOPT_READ.test(call.sql)) return scenario.adoptable ?? []
    if (DONOR_READ.test(call.sql)) return scenario.donors ?? []
    if (DONOR_SERIES_READ.test(call.sql)) return scenario.donorSeries ?? []
    if (DONOR_ZONE_READ.test(call.sql)) return scenario.donorZones ?? []
    if (MOVE.test(call.sql)) return [[1]]
    if (GUARD.test(call.sql)) return [[1]]
    if (EXPIRED_WRITE.test(call.sql)) return scenario.leaseExpired === true ? [[USER]] : []
    return []
  }
}

/** A one-off event at `start` (a dateTime, or an all-day date). */
function oneOff(id: string, start: GoogleEvent['start'], end: GoogleEvent['end']): GoogleEvent {
  return { id, etag: `"${id}"`, status: 'confirmed', summary: 'Dentist', start, end }
}

const DENTIST = oneOff(
  'dentist',
  { dateTime: '2026-01-07T20:30:00Z' },
  { dateTime: '2026-01-07T21:00:00Z' },
)
/** A master Cybond can repeat: daily, from a timed start. */
const DAILY_MASTER: GoogleEvent = {
  id: 'gym',
  etag: '"gym"',
  status: 'confirmed',
  summary: 'Gym',
  start: { dateTime: '2026-01-06T09:00:00-05:00', timeZone: 'America/New_York' },
  end: { dateTime: '2026-01-06T09:30:00-05:00', timeZone: 'America/New_York' },
  recurrence: ['RRULE:FREQ=DAILY'],
}
/** A master Cybond cannot repeat yet (INTERVAL > 1): its instances are fetched. */
const FALLBACK_MASTER: GoogleEvent = {
  ...DAILY_MASTER,
  id: 'team',
  etag: '"team"',
  summary: 'Team sync',
  recurrence: ['RRULE:FREQ=DAILY;INTERVAL=2'],
}
const FALLBACK_INSTANCE: GoogleEvent = {
  id: 'team_20260106T140000Z',
  etag: '"i1"',
  status: 'confirmed',
  summary: 'Team sync',
  recurringEventId: 'team',
  originalStartTime: { dateTime: '2026-01-06T09:00:00-05:00' },
  start: { dateTime: '2026-01-06T09:00:00-05:00' },
  end: { dateTime: '2026-01-06T09:30:00-05:00' },
}

/** Every logger call's arguments as one string, to search for what must never be logged. */
function logged(): string {
  return JSON.stringify([
    ...vi.mocked(logger.info).mock.calls,
    ...vi.mocked(logger.warn).mock.calls,
    ...vi.mocked(logger.error).mock.calls,
  ])
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls.length = 0
  play({})
  read.listGoogleEvents.mockResolvedValue(listed([]))
  read.listGoogleEventsByUid.mockResolvedValue([])
  read.getGoogleEvent.mockResolvedValue(null)
  read.listGoogleInstances.mockResolvedValue([])
  vi.mocked(planSeriesGeneration).mockResolvedValue({ rows: [], generatedThrough: MARK })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the lease', () => {
  it('skips the run when the calendar is unselected or leased, and touches nothing else', async () => {
    play({ claimed: null })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({ kind: 'skipped' })

    // The lease is set and judged by the database's clock, not the caller's `now` (review m4).
    expect(sent()).toEqual([
      'update "google_import_calendars" set "sync_locked_until" = ' +
        `date_trunc('milliseconds', now() + interval '${SYNC_LEASE_MS} milliseconds') where ` +
        '(("google_import_calendars"."user_id" = ? and "google_import_calendars"."calendar_id" = ?)' +
        ' and "google_import_calendars"."selected" = ?' +
        ' and ("google_import_calendars"."sync_locked_until" is null' +
        ' or "google_import_calendars"."sync_locked_until" < now()))' +
        ' returning "sync_locked_until", "sync_token", "first_synced_at", "time_zone",' +
        ' "background_color", "adopt_cursor_released_at", "adopt_cursor_link_id",' +
        ' "last_summary", "last_error", "created_at"',
    ])
    expect(proxy.calls[0]!.params).toEqual([USER, CAL, true])
    expect(read.listGoogleEvents).not.toHaveBeenCalled()
    expect(read.listGoogleCalendars).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      { userId: USER },
      'Google calendar sync skipped: not selected or leased',
    )
  })

  // #407 / #411: a round bounds each calendar's lease to the time it has left,
  // so a run its function outlives (or a killed function) frees the calendar soon.
  it('claims for the lease length the round passes, never past SYNC_LEASE_MS', async () => {
    play({ claimed: null })
    const ROUND_LEASE_MS = 30_000

    await syncGoogleCalendar(USER, CAL, NOW, undefined, ROUND_LEASE_MS)
    await syncGoogleCalendar(USER, CAL, NOW, undefined, 2 * SYNC_LEASE_MS)
    await syncGoogleCalendar(USER, CAL, NOW, undefined, 0.5)

    const intervals = sent().map((statement) => /interval '(\d+) milliseconds'/.exec(statement)![1])
    expect(intervals).toEqual([String(ROUND_LEASE_MS), String(SYNC_LEASE_MS), '1'])
  })

  it('releases only the lease it claimed, after a successful run', async () => {
    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(outcome).toEqual({ kind: 'synced', summary: EMPTY_SUMMARY })
    const last = proxy.calls.at(-1)!
    expect(shape(last.sql)).toBe(
      'update "google_import_calendars" set "sync_locked_until" = ? where ' +
        '(("google_import_calendars"."user_id" = ? and "google_import_calendars"."calendar_id" = ?)' +
        ' and "google_import_calendars"."sync_locked_until" = ?)',
    )
    expect(last.params).toEqual([null, USER, CAL, LEASE.toISOString()])
    expect(read.listGoogleEvents).toHaveBeenCalledWith(USER, {
      calendarId: CAL,
      syncToken: OLD_TOKEN,
      now: NOW,
    })
  })

  /** The release in the run's `finally`: it clears the lease this run holds. */
  const RELEASE = /^update "google_import_calendars" set "sync_locked_until" = \$1 where /

  it('keeps a synced outcome when the release fails, and logs only the class name (#401 m9)', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST]))
    play({ fail: { on: RELEASE, error: failure('NeonDbError') } })

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    // The batch committed: the run's outcome stands, and the lease lapses on its own.
    expect(outcome).toEqual({ kind: 'synced', summary: { ...EMPTY_SUMMARY, created: 1 } })
    expect(callsMatching(RELEASE)).toHaveLength(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'NeonDbError' },
      'Google calendar sync lease release failed',
    )
    expect(logged()).not.toContain(CAL)
    expect(logged()).not.toContain('must never be stored')
  })

  it('keeps a failed outcome when the release fails too', async () => {
    read.listGoogleEvents.mockRejectedValueOnce(failure('GaxiosError'))
    play({ fail: { on: RELEASE, error: failure('NeonDbError') } })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'list:GaxiosError',
    })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'NeonDbError' },
      'Google calendar sync lease release failed',
    )
  })

  it('keeps a failed outcome when its last_error cannot be stored, and still releases', async () => {
    read.listGoogleEvents.mockRejectedValueOnce(failure('GaxiosError'))
    play({
      fail: {
        on: /^update "google_import_calendars" set "last_error"/,
        error: failure('NeonDbError'),
      },
    })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'list:GaxiosError',
    })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'NeonDbError' },
      'Google calendar sync could not store its failure',
    )
    expect(proxy.calls.at(-1)!.sql).toMatch(RELEASE)
    expect(logged()).not.toContain(CAL)
  })

  it('guards every write of the batch with the lease: a lost lease divides by zero and nothing applies', async () => {
    play({
      fail: {
        on: GUARD,
        error: Object.assign(new Error('division by zero'), {
          name: 'NeonDbError',
          code: '22012',
        }),
      },
    })

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    // drizzle wraps a failed statement in DrizzleQueryError: the code is its cause's.
    // A lost lease is told apart from a failure. Its last_error is written only
    // while the lease is still this run's and has run out (#407): here no row
    // matches (the calendar is a newer run's, or was deselected), so none is.
    expect(outcome).toEqual({ kind: 'lost-lease' })
    expect(callsMatching(/^update "google_import_calendars" set "last_error"/)).toEqual([
      expect.objectContaining({ sql: expect.stringMatching(EXPIRED_WRITE) }),
    ])
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      { userId: USER },
      'Google calendar sync lost its lease',
    )
    // The release is still sent, under the lease this run claimed.
    expect(proxy.calls.at(-1)!.sql).toMatch(
      /^update "google_import_calendars" set "sync_locked_until"/,
    )
    const [guard] = batchCalls()
    expect(shape(guard!.sql)).toMatch(
      new RegExp(
        [
          '^with "guard" as \\(update "google_import_calendars" set .* where ',
          '\\(\\("google_import_calendars"\\."user_id" = \\? and "google_import_calendars"\\."calendar_id" = \\?\\)',
          ' and "google_import_calendars"\\."sync_locked_until" = \\?',
          // A run that outlived its lease commits nothing (the adoption margin relies on it).
          ' and "google_import_calendars"\\."sync_locked_until" > now\\(\\)',
          // A deselect or disconnect mid-run rolls the batch back too (review M2).
          ' and "google_import_calendars"\\."selected" = \\?\\) returning "user_id"\\)',
          ' select 1 / count\\(\\*\\) from "guard"$',
        ].join(''),
      ),
    )
    expect(guard!.params).toEqual(
      expect.arrayContaining([NEW_TOKEN, USER, CAL, LEASE.toISOString(), true]),
    )
    // The guard's error stopped the batch: nothing after it was sent.
    expect(
      batchCalls().filter((call) => !/^update "google_import_calendars"/.test(call.sql)),
    ).toEqual([guard])
  })

  // #407 review: a run that outlives its own lease is a failure the person can
  // see, recorded only while the lease is still this run's and has run out, so
  // staleness backs the next on-read round off instead of repeating it at once.
  it('records write:LeaseExpired when its own lease ran out before the batch', async () => {
    play({ fail: { on: GUARD, error: DIVISION_ERROR }, leaseExpired: true })

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(outcome).toEqual({ kind: 'failed', error: SYNC_LEASE_EXPIRED_ERROR })
    const writes = callsMatching(/^update "google_import_calendars" set "last_error"/)
    expect(writes).toHaveLength(1)
    expect(shape(writes[0]!.sql)).toBe(
      'update "google_import_calendars" set "last_error" = ?, "last_error_at" = ?, "updated_at" = ? where ' +
        '((("google_import_calendars"."user_id" = ? and "google_import_calendars"."calendar_id" = ?)' +
        ' and "google_import_calendars"."sync_locked_until" = ?) and "google_import_calendars"."selected" = ?' +
        ' and "google_import_calendars"."sync_locked_until" <= now()) returning "user_id"',
    )
    expect(writes[0]!.params).toEqual([
      SYNC_LEASE_EXPIRED_ERROR,
      NOW.toISOString(),
      NOW.toISOString(),
      USER,
      CAL,
      LEASE.toISOString(),
      true,
    ])
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, stage: 'write', errorName: 'LeaseExpired' },
      'Google calendar sync failed',
    )
    expect(logger.info).not.toHaveBeenCalledWith(
      { userId: USER },
      'Google calendar sync lost its lease',
    )
    // The release still follows, under the lease this run claimed.
    expect(proxy.calls.at(-1)!.sql).toMatch(
      /^update "google_import_calendars" set "sync_locked_until"/,
    )
  })

  // #966's best-effort rule (#401 m9) holds for the LeaseExpired record too: its
  // write failing is logged, the run ends as a lost lease and the release follows.
  it('ends as a lost lease when its LeaseExpired record cannot be stored', async () => {
    play({ fail: { on: GUARD, error: DIVISION_ERROR }, leaseExpired: true })
    const respond = proxy.respond
    proxy.respond = (call) => {
      if (EXPIRED_WRITE.test(call.sql)) throw failure('NeonDbError')
      return respond(call)
    }

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({ kind: 'lost-lease' })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'NeonDbError' },
      'Google calendar sync could not store its failure',
    )
    expect(logger.error).not.toHaveBeenCalledWith(
      expect.objectContaining({ errorName: 'LeaseExpired' }),
      'Google calendar sync failed',
    )
    expect(logger.info).toHaveBeenCalledWith(
      { userId: USER },
      'Google calendar sync lost its lease',
    )
    expect(proxy.calls.at(-1)!.sql).toMatch(
      /^update "google_import_calendars" set "sync_locked_until"/,
    )
  })
})

describe('the calendar colour backfill (#674)', () => {
  const UNCOLOURED: Claimed = { ...LATER_RUN, backgroundColor: null }

  /** The guard's SET clause, its placeholders made one mark. */
  function guardSet(): string {
    const [guard] = batchCalls()
    return shape(guard!.sql).split(' where ')[0]!
  }

  it('reads calendarList for no calendar that already has a colour', async () => {
    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'synced',
      summary: EMPTY_SUMMARY,
    })
    expect(read.listGoogleCalendars).not.toHaveBeenCalled()
    expect(guardSet()).not.toContain('background_color')
  })

  it("fills a null colour once from calendarList, in the run's lease-guarded batch", async () => {
    play({ claimed: UNCOLOURED })
    read.listGoogleCalendars.mockResolvedValueOnce([
      { id: 'team@example.com', accessRole: 'writer', backgroundColor: '#16a765' },
      { id: CAL, accessRole: 'owner', backgroundColor: '#D50000' },
    ])

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'synced',
      summary: EMPTY_SUMMARY,
    })

    expect(read.listGoogleCalendars).toHaveBeenCalledTimes(1)
    expect(read.listGoogleCalendars).toHaveBeenCalledWith(USER)
    // This calendar's colour only, lower-cased, and only if the guard still holds the lease.
    // coalesce: a refresh that stored a newer colour after the claim keeps it (#681 m1).
    expect(guardSet()).toContain(
      '"background_color" = coalesce("google_import_calendars"."background_color", ?)',
    )
    const [guard] = batchCalls()
    expect(guard!.params).toContain('#d50000')
    expect(guard!.params).not.toContain('#16a765')
    // Nothing but the run's own statements: the colour rides in the guard.
    expect(callsMatching(/"background_color" = /)).toEqual([guard])
    expect(logged()).not.toContain(CAL)
    expect(logged()).not.toContain('#d50000')
  })

  it.each([
    ['an invalid colour', [{ id: CAL, accessRole: 'owner', backgroundColor: 'red' }]],
    ['no colour', [{ id: CAL, accessRole: 'owner' }]],
    ['no entry for the calendar', [{ id: 'team@example.com', backgroundColor: '#16a765' }]],
    ['an empty list', []],
  ])('stores nothing for %s and syncs as before', async (_case, entries) => {
    play({ claimed: UNCOLOURED })
    read.listGoogleCalendars.mockResolvedValueOnce(entries)

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'synced',
      summary: EMPTY_SUMMARY,
    })
    expect(guardSet()).not.toContain('background_color')
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it("reads calendarList through the round's reader when one is passed (#681 m2)", async () => {
    play({ claimed: UNCOLOURED })
    const reader = vi.fn(async () => [{ id: CAL, accessRole: 'owner', backgroundColor: '#D50000' }])

    expect(await syncGoogleCalendar(USER, CAL, NOW, reader)).toEqual({
      kind: 'synced',
      summary: EMPTY_SUMMARY,
    })

    expect(reader).toHaveBeenCalledTimes(1)
    expect(read.listGoogleCalendars).not.toHaveBeenCalled()
    const [guard] = batchCalls()
    expect(guard!.params).toContain('#d50000')
  })

  it("never calls the round's reader for a calendar that has its colour", async () => {
    const reader = vi.fn(async () => [])

    await syncGoogleCalendar(USER, CAL, NOW, reader)

    expect(reader).not.toHaveBeenCalled()
    expect(read.listGoogleCalendars).not.toHaveBeenCalled()
  })

  it('never fails the run when calendarList fails: it logs the class name and syncs', async () => {
    play({ claimed: UNCOLOURED })
    read.listGoogleCalendars.mockRejectedValueOnce(
      Object.assign(failure('GaxiosError'), {
        response: {
          status: 403,
          data: { error: { errors: [{ reason: 'insufficientPermissions' }] } },
        },
      }),
    )

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'synced',
      summary: EMPTY_SUMMARY,
    })
    expect(guardSet()).not.toContain('background_color')
    expect(callsMatching(/^update "google_import_calendars" set "last_error"/)).toEqual([])
    expect(logger.warn).toHaveBeenCalledWith(
      {
        userId: USER,
        errorName: 'GaxiosError',
        httpStatus: 403,
        googleReason: 'insufficientPermissions',
      },
      'Google calendar colour backfill failed',
    )
    expect(logged()).not.toContain(CAL)
    expect(logged()).not.toContain('must never be stored')
  })
})

describe('a failed run', () => {
  /** The `last_error` UPDATE, guarded by the lease, and its stored values. */
  function errorWrite(): Call {
    const [write] = callsMatching(/^update "google_import_calendars" set "last_error" = /)
    expect(shape(write!.sql)).toBe(
      'update "google_import_calendars" set "last_error" = ?, "last_error_at" = ?, "updated_at" = ? where ' +
        '((("google_import_calendars"."user_id" = ? and "google_import_calendars"."calendar_id" = ?)' +
        ' and "google_import_calendars"."sync_locked_until" = ?) and "google_import_calendars"."selected" = ?)',
    )
    return write!
  }

  it.each([
    ['list', () => read.listGoogleEvents.mockRejectedValueOnce(failure('GaxiosError'))],
    [
      'resync',
      () =>
        read.listGoogleEvents
          .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
          .mockRejectedValueOnce(failure('GaxiosError')),
    ],
  ])('stores %s:errorName, keeps the old token, and releases the lease', async (stage, arrange) => {
    arrange()

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(outcome).toEqual({ kind: 'failed', error: `${stage}:GaxiosError` })
    expect(errorWrite().params).toEqual([
      `${stage}:GaxiosError`,
      NOW.toISOString(),
      NOW.toISOString(),
      USER,
      CAL,
      LEASE.toISOString(),
      true,
    ])
    expect(batchCalls()).toEqual([])
    expect(proxy.calls.at(-1)!.sql).toMatch(
      /^update "google_import_calendars" set "sync_locked_until"/,
    )
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, stage, errorName: 'GaxiosError' },
      'Google calendar sync failed',
    )
    // Neither the calendar id (for the primary calendar, the address) nor the
    // error's own text is ever logged or stored.
    expect(logged()).not.toContain(CAL)
    expect(JSON.stringify(proxy.calls)).not.toContain('must never be stored')
  })

  it("logs Google's status and reason beside the class name, storing only stage:errorName (#656)", async () => {
    const url = `https://www.googleapis.com/calendar/v3/calendars/${CAL}/events?syncToken=${OLD_TOKEN}`
    read.listGoogleEvents.mockRejectedValueOnce(
      Object.assign(failure('GaxiosError'), {
        config: { url, headers: { Authorization: 'Bearer ya29.secret' } },
        response: {
          status: 403,
          data: { error: { message: url, errors: [{ reason: 'accessNotConfigured' }] } },
        },
      }),
    )

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'list:GaxiosError',
    })
    expect(errorWrite().params[0]).toBe('list:GaxiosError')
    expect(logger.error).toHaveBeenCalledWith(
      {
        userId: USER,
        stage: 'list',
        errorName: 'GaxiosError',
        httpStatus: 403,
        googleReason: 'accessNotConfigured',
      },
      'Google calendar sync failed',
    )
    for (const secret of [CAL, OLD_TOKEN, 'googleapis', 'ya29', 'must never be stored']) {
      expect(logged()).not.toContain(secret)
    }
    for (const secret of ['googleapis', 'ya29', 'must never be stored']) {
      expect(JSON.stringify(proxy.calls)).not.toContain(secret)
    }
  })

  it('stores read:errorName when the state read fails', async () => {
    play({ fail: { on: LINK_READ, error: failure('NeonDbError') } })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'read:NeonDbError',
    })
    expect(errorWrite().params[0]).toBe('read:NeonDbError')
  })

  it('stores expand:errorName when a fallback master’s instances cannot be fetched', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([FALLBACK_MASTER]))
    read.listGoogleInstances.mockRejectedValueOnce(failure('GaxiosError'))

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'expand:GaxiosError',
    })
    expect(errorWrite().params[0]).toBe('expand:GaxiosError')
  })

  it('stores generate:errorName when a series’ occurrences cannot be planned', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DAILY_MASTER]))
    vi.mocked(planSeriesGeneration).mockRejectedValueOnce(failure('RangeError'))

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'generate:RangeError',
    })
    expect(errorWrite().params[0]).toBe('generate:RangeError')
    expect(batchCalls()).toEqual([])
  })

  it('stores write:errorName when a write in the batch fails', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST]))
    play({ fail: { on: /^insert into "events"/, error: failure('NeonDbError') } })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'write:NeonDbError',
    })
    expect(errorWrite().params[0]).toBe('write:NeonDbError')
  })

  it('is a failure, not a lost lease, when a division by zero comes before the write', async () => {
    const zero = Object.assign(failure('NeonDbError'), { code: '22012' })
    play({ fail: { on: LINK_READ, error: zero } })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'read:NeonDbError',
    })
    expect(errorWrite().params[0]).toBe('read:NeonDbError')
  })

  it('stores plan:errorName when the plan itself throws', async () => {
    vi.mocked(planSync).mockImplementationOnce(() => {
      throw failure('TypeError')
    })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'plan:TypeError',
    })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, stage: 'plan', errorName: 'TypeError' },
      'Google calendar sync failed',
    )
    expect(batchCalls()).toEqual([])
  })

  it('stores plan:errorName when appending the generated rows throws', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DAILY_MASTER]))
    vi.mocked(planSeriesGeneration).mockResolvedValueOnce(null as unknown as GenerationPlan)

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'plan:TypeError',
    })
    expect(batchCalls()).toEqual([])
  })

  it('stores a query error with no cause by its own class name', async () => {
    vi.mocked(planSync).mockImplementationOnce(() => {
      throw new DrizzleQueryError('select 1', [])
    })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'plan:Error',
    })
  })

  it('counts a failure after the batch (the success log) as the write stage', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST]))
    vi.mocked(logger.info).mockImplementationOnce(() => {
      throw failure('TypeError')
    })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'write:TypeError',
    })
    expect(errorWrite().params[0]).toBe('write:TypeError')
  })
})

describe('the 410 resync', () => {
  it('runs exactly one full list and stores its token', async () => {
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed([DENTIST]))

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(outcome).toMatchObject({ kind: 'synced', summary: { created: 1 } })
    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: OLD_TOKEN, now: NOW }],
      [USER, { calendarId: CAL, syncToken: null, now: NOW }],
    ])
    expect(batchCalls()[0]!.params).toContain(NEW_TOKEN)
  })

  it('plans the full list as one: what Google no longer holds is retired (review M3)', async () => {
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed([]))
    play({
      links: [['teamsync0001', 'fallback', 'active', null, null, null, null, '"t"', [], null]],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ fullList: true })
    // A fallback master missing from a full list is gone: its instances are never fetched.
    expect(read.listGoogleInstances).not.toHaveBeenCalled()
  })

  it('plans a first full list as one, and an incremental list as a list of changes', async () => {
    play({ claimed: FIRST_RUN })
    await syncGoogleCalendar(USER, CAL, NOW)
    play({})
    await syncGoogleCalendar(USER, CAL, NOW)

    expect(vi.mocked(planSync).mock.calls.map(([state]) => state.fullList)).toEqual([true, false])
  })
})

describe('an empty full list from Outlook (cybond-specs#62)', () => {
  const EMPTY = 'list:EmptyList'
  const OUTLOOK_CAL = storedCalendarId('outlook', 'work')
  const FULL: Claimed = { ...LATER_RUN, syncToken: null }
  /** A linked one-off starting at `start`, as the link read and the target read answer it. */
  const standing = (start: string): Pick<Scenario, 'links' | 'targets'> => ({
    links: [
      [
        'dentist',
        'event',
        'active',
        EVENT,
        null,
        null,
        null,
        '"d"',
        [],
        null,
        'dentist@google.com',
      ],
    ],
    targets: [[EVENT, null, start, start, false, 'pending', false, false, ...SYNCED]],
  })
  const UPCOMING = standing('2026-01-07 20:30:00+00')

  beforeEach(() => {
    vi.mocked(outlookReader).mockReturnValue({
      listCalendars: async () => [],
      listEvents: async () => ({ kind: 'events', events: [], nextSyncToken: null }),
      listEventsByUid: async () => [],
      getEvent: async () => null,
      listInstances: async () => [],
      confirmAbsent: async ({ held }) => held.map(({ id }) => ({ id, status: 'cancelled' })),
    })
  })
  // clearAllMocks keeps an answer, so this one would reach the tests below.
  afterEach(() => {
    vi.mocked(outlookReader).mockReset()
  })

  it('is an error the first time while imported events stand, and writes nothing', async () => {
    play({ claimed: FULL, ...UPCOMING })

    expect(await syncGoogleCalendar(USER, OUTLOOK_CAL, NOW)).toEqual({
      kind: 'failed',
      error: EMPTY,
    })
    const [write] = callsMatching(/^update "google_import_calendars" set "last_error" = /)
    expect(write!.params[0]).toBe(EMPTY)
    expect(batchCalls()).toEqual([])
  })

  it('is believed when the run right after it finds the same', async () => {
    play({ claimed: { ...FULL, lastError: EMPTY }, ...UPCOMING })

    expect(await syncGoogleCalendar(USER, OUTLOOK_CAL, NOW)).toMatchObject({
      kind: 'synced',
      summary: { removed: 1 },
    })
  })

  it('starts over after another failure in between', async () => {
    play({ claimed: { ...FULL, lastError: 'list:GaxiosError' }, ...UPCOMING })

    expect(await syncGoogleCalendar(USER, OUTLOOK_CAL, NOW)).toEqual({
      kind: 'failed',
      error: EMPTY,
    })
  })

  it('is believed at once when no standing event would have been listed', async () => {
    play({ claimed: FULL, ...standing('2025-11-01 20:30:00+00') })
    expect(await syncGoogleCalendar(USER, OUTLOOK_CAL, NOW)).toMatchObject({ kind: 'synced' })

    play({ claimed: FULL })
    expect(await syncGoogleCalendar(USER, OUTLOOK_CAL, NOW)).toMatchObject({ kind: 'synced' })
  })

  it('is believed at once from Google, as a full list or as one of changes', async () => {
    play({ claimed: FULL, ...UPCOMING })
    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({
      kind: 'synced',
      summary: { removed: 1 },
    })

    play(UPCOMING)
    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })
  })
})

describe('the first sync’s title-and-start match', () => {
  it('reads candidates only at the listed one-offs’ starts, and suppresses a match', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([
        DENTIST,
        // Not candidates: a master, an instance of one, and an item with no readable start.
        DAILY_MASTER,
        { ...FALLBACK_INSTANCE, recurringEventId: 'elsewhere' },
        { id: 'no-start', etag: '"x"', status: 'confirmed', summary: 'Nothing', start: {} },
      ]),
    )
    play({ claimed: FIRST_RUN, matches: [[MINE, 'Dentist', '2026-01-07 20:30:00+00']] })

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(outcome).toMatchObject({ kind: 'synced' })
    const [match] = callsMatching(MATCH_READ)
    expect(shape(match!.sql)).toBe(
      'select "id", "title", "start_at" from "events" where ("events"."user_id" = ?' +
        ' and "events"."start_at" in (?)' +
        ' and not exists (select "id" from "google_event_links" where ("google_event_links"."user_id" = "events"."user_id" and "google_event_links"."event_id" = "events"."id")))',
    )
    expect(match!.params).toEqual([USER, '2026-01-07T20:30:00.000Z'])
    // The match is suppressed with no target: the person's own row is never written.
    const linkInsert = batchCalls().find((call) =>
      call.sql.startsWith('insert into "google_event_links"'),
    )
    expect(linkInsert!.params).toEqual(expect.arrayContaining(['dentist', 'suppressed']))
    expect(JSON.stringify(proxy.calls)).not.toContain(MINE)
  })

  it('reads all-day dates in UTC when the calendar has no zone of its own', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([oneOff('trip', { date: '2026-01-10' }, { date: '2026-01-11' })]),
    )
    play({ claimed: { ...FIRST_RUN, timeZone: null } })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(MATCH_READ)[0]!.params).toEqual([USER, '2026-01-10T00:00:00.000Z'])
    const [insert] = callsMatching(/^insert into "events"/)
    expect(insert!.params).toEqual(
      expect.arrayContaining(['2026-01-10T00:00:00.000Z', '2026-01-10T23:59:00.000Z']),
    )
  })

  it('sends no match read when no listed item is a one-off with a start', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([]))
    play({ claimed: FIRST_RUN })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(MATCH_READ)).toEqual([])
    // The first sync stamps first_synced_at once: coalesce keeps an earlier one.
    expect(shape(batchCalls()[0]!.sql)).toContain(
      '"first_synced_at" = coalesce("google_import_calendars"."first_synced_at", ?)',
    )
  })

  it('never matches after the first sync', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST]))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(MATCH_READ)).toEqual([])
    expect(callsMatching(/^insert into "events"/)).toHaveLength(1)
  })

  // #415: a series the person keeps in Cybond, and a fallback master's instance.
  it('reads series candidates only at the listed masters’ first starts, and suppresses a match', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DAILY_MASTER, FALLBACK_MASTER, DENTIST]))
    play({
      claimed: FIRST_RUN,
      // The person's series: the master's rule, start and title, in another case.
      seriesMatches: [
        [
          MINE,
          ' gym ',
          '2026-01-06 14:00:00+00',
          'daily',
          null,
          null,
          null,
          null,
          null,
          'America/New_York',
          null,
          '[]',
        ],
      ],
    })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    const [match] = callsMatching(SERIES_MATCH_READ)
    expect(shape(match!.sql)).toBe(
      'select "id", "title", "starts_at", "freq", "weekdays", "day_of_month", "nth_ordinal",' +
        ' "nth_weekday", "month", "time_zone", "until", "slots" from "event_series" where ("event_series"."user_id" = ?' +
        ' and ("event_series"."starts_at" in (?) or ("event_series"."slots" <> ?' +
        ' and "event_series"."starts_at" between ? and ?))' +
        ' and not exists (select "id" from "google_event_links" where ("google_event_links"."user_id" = "event_series"."user_id" and "google_event_links"."series_id" = "event_series"."id")))',
    )
    // Only the master the mapper repeats is a candidate, not the fallback one.
    // A series with extra times may have started up to a week before one of them.
    expect(match!.params).toEqual([
      USER,
      '2026-01-06T14:00:00.000Z',
      '[]',
      '2025-12-29T14:00:00.000Z',
      '2026-01-07T14:00:00.000Z',
    ])
    // No second series and nothing generated: the link is suppressed with no target.
    expect(callsMatching(/^insert into "event_series"/)).toEqual([])
    expect(planSeriesGeneration).not.toHaveBeenCalled()
    const linkInsert = batchCalls().find((call) =>
      call.sql.startsWith('insert into "google_event_links"'),
    )
    expect(linkInsert!.params).toEqual(expect.arrayContaining(['gym', 'suppressed', 'match']))
    expect(JSON.stringify(proxy.calls)).not.toContain(MINE)
  })

  // cybond-specs#58: the master repeats one of the person's series' extra times.
  it('suppresses a master that is an extra time of the person’s series', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DAILY_MASTER]))
    play({
      claimed: FIRST_RUN,
      seriesMatches: [
        [
          MINE,
          'Training',
          '2026-01-06 12:00:00+00',
          'daily',
          null,
          null,
          null,
          null,
          null,
          'America/New_York',
          null,
          '[{"slot":1,"startMinutes":540,"durationMin":30,"title":"Gym"}]',
        ],
      ],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(/^insert into "event_series"/)).toEqual([])
    const linkInsert = batchCalls().find((call) =>
      call.sql.startsWith('insert into "google_event_links"'),
    )
    expect(linkInsert!.params).toEqual(expect.arrayContaining(['gym', 'suppressed', 'match']))
  })

  it('imports the series when the person’s series has another rule', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DAILY_MASTER]))
    play({
      claimed: FIRST_RUN,
      seriesMatches: [
        [
          MINE,
          'Gym',
          '2026-01-06 14:00:00+00',
          'weekly',
          '[2]',
          null,
          null,
          null,
          null,
          'America/New_York',
          null,
          '[]',
        ],
      ],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(/^insert into "event_series"/)).toHaveLength(1)
  })

  it('sends no series read when no listed master maps, nor after the first sync', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([FALLBACK_MASTER, DENTIST]))
    play({ claimed: FIRST_RUN })
    await syncGoogleCalendar(USER, CAL, NOW)
    read.listGoogleEvents.mockResolvedValueOnce(listed([DAILY_MASTER]))
    play({})
    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(SERIES_MATCH_READ)).toEqual([])
  })

  it('reads candidates at an expanded fallback master’s instances, and suppresses a match', async () => {
    const exception: GoogleEvent = {
      ...FALLBACK_INSTANCE,
      id: 'team_20260108T140000Z',
      originalStartTime: { dateTime: '2026-01-08T09:00:00-05:00' },
      start: { dateTime: '2026-01-08T11:00:00-05:00' },
      end: { dateTime: '2026-01-08T11:30:00-05:00' },
    }
    read.listGoogleEvents.mockResolvedValueOnce(listed([FALLBACK_MASTER, exception]))
    read.listGoogleInstances.mockResolvedValueOnce([FALLBACK_INSTANCE, exception])
    play({ claimed: FIRST_RUN, matches: [[MINE, 'Team sync', '2026-01-06 14:00:00+00']] })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    const [match] = callsMatching(MATCH_READ)
    expect(match!.params).toEqual([USER, '2026-01-08T16:00:00.000Z', '2026-01-06T14:00:00.000Z'])
    // The matched instance is suppressed; the unmatched exception is imported.
    const linkInsert = batchCalls().find((call) =>
      call.sql.startsWith('insert into "google_event_links"'),
    )
    expect(linkInsert!.params).toEqual(
      expect.arrayContaining([FALLBACK_INSTANCE.id, 'suppressed', 'match']),
    )
    const [insert] = callsMatching(/^insert into "events"/)
    expect(insert!.params).toEqual(expect.arrayContaining(['2026-01-08T16:00:00.000Z']))
    expect(insert!.params).not.toEqual(expect.arrayContaining(['2026-01-06T14:00:00.000Z']))
  })
})

describe('the state read', () => {
  it('scopes every read by the owner and joins each target on id AND user_id', async () => {
    play({ series: [seriesColumns()] })

    await syncGoogleCalendar(USER, CAL, NOW)

    const own = '("google_event_links"."user_id" = ? and "google_event_links"."calendar_id" = ?)'
    expect(shape(callsMatching(LINK_READ)[0]!.sql)).toMatch(new RegExp(`where ${escape(own)}$`))
    expect(shape(callsMatching(TARGET_READ)[0]!.sql)).toContain(
      'inner join "events" on ("events"."id" = "google_event_links"."event_id"' +
        ' and "events"."user_id" = "google_event_links"."user_id")',
    )
    expect(shape(callsMatching(SERIES_READ)[0]!.sql)).toContain(
      'inner join "event_series" on ("event_series"."id" = "google_event_links"."series_id"' +
        ' and "event_series"."user_id" = "google_event_links"."user_id")',
    )
  })

  it('reads a linked series’ occurrences of any status back to FIRST_SYNC_PAST_DAYS (#880)', async () => {
    play({ series: [seriesColumns()] })

    await syncGoogleCalendar(USER, CAL, NOW)

    const [occurrences] = callsMatching(OCCURRENCE_READ)
    // The plan's `checkedIn`: the rows a rebuild's series clear keeps (#771); and each
    // row's own sharing, the floor of the row a rebuild writes on its day.
    expect(shape(occurrences!.sql)).toMatch(
      /^select "id", "series_id", "start_at", "end_at", "all_day", "status", "fixed", exists \(select "id" from "check_ins" where "check_ins"\."event_id" = "events"\."id"\), "series_slot", "visibility", "location_visible", "description_visible", "details" from "events" /,
    )
    expect(shape(occurrences!.sql)).toMatch(
      /where \("events"\."user_id" = \? and "events"\."series_id" in \(\?\) and "events"\."start_at" >= \?\)$/,
    )
    // A completed one too: a rebuild's clear keeps it, so no RDATE may land beside it.
    expect(occurrences!.params).toEqual([
      USER,
      SERIES,
      new Date(NOW.getTime() - FIRST_SYNC_PAST_DAYS * MS_PER_DAY).toISOString(),
    ])
  })

  describe('the rows at a listed override’s slot (#420)', () => {
    const GYM_LINK = ['gym', 'series', 'active', null, SERIES, null, null, '"gym"', '[]', null]
    const UTC_SERIES = seriesColumns({ timeZone: 'UTC', importOffsetMin: 0 })
    /** Google's override of the 14:00 UTC slot, moved an hour later. */
    const override = (id: string, slot: string): GoogleEvent => ({
      id,
      etag: `"${id}"`,
      status: 'confirmed',
      summary: 'Gym',
      recurringEventId: 'gym',
      originalStartTime: { dateTime: slot },
      start: { dateTime: '2026-01-06T15:00:00Z' },
      end: { dateTime: '2026-01-06T15:30:00Z' },
    })

    it('reads the series’ rows at each candidate start, any status and age, for the plan', async () => {
      read.listGoogleEvents.mockResolvedValueOnce(
        listed([
          override('gym_a', '2026-01-06T14:00:00Z'),
          override('gym_b', '2026-01-07T14:00:00Z'),
          // An item with no original start has no slot to read at.
          { id: 'gym_c', etag: '"c"', status: 'cancelled', recurringEventId: 'gym' },
          // A master this calendar does not link as a series has no rows to read.
          { ...override('team_a', '2026-01-06T14:00:00Z'), recurringEventId: 'team' },
        ]),
      )
      const completed = [
        EVENT,
        SERIES,
        '2026-01-06 14:00:00+00',
        '2026-01-06 14:30:00+00',
        false,
        'completed',
        false,
      ]
      play({ links: [GYM_LINK], series: [UTC_SERIES], slotRows: [completed] })

      await syncGoogleCalendar(USER, CAL, NOW)

      const [slots, ...more] = callsMatching(SLOT_READ)
      expect(more).toEqual([])
      expect(shape(slots!.sql)).toMatch(
        /where \("events"\."user_id" = \? and "events"\."series_id" = \? and "events"\."start_at" in \(\?, \?, \?, \?\)\)$/,
      )
      // Each slot as it stands (Google's own instant, the series having no
      // offset) and where the rule now generates on that day (09:00 UTC).
      expect(slots!.params).toEqual([
        USER,
        SERIES,
        '2026-01-06T14:00:00.000Z',
        '2026-01-06T09:00:00.000Z',
        '2026-01-07T14:00:00.000Z',
        '2026-01-07T09:00:00.000Z',
      ])
      const state = vi.mocked(planSync).mock.calls[0]![0]
      expect(state.events.get(EVENT)).toMatchObject({ status: 'completed', seriesId: SERIES })
      // The completed row holds its slot: no override event is created beside
      // it. The other slot holds no row, so its override is imported.
      const plan = vi.mocked(planSync).mock.results[0]!.value as SyncPlan
      expect(plan.links.find((link) => link.googleEventId === 'gym_a')).toMatchObject({
        kind: 'override',
        state: 'suppressed',
        eventId: null,
      })
      expect(plan.eventInserts).toHaveLength(1)
    })

    it('reads a series’ starts in chunks of 500', async () => {
      const days = Array.from({ length: 251 }, (_, i) =>
        new Date(Date.UTC(2026, 0, 6 + i, 14)).toISOString(),
      )
      read.listGoogleEvents.mockResolvedValueOnce(
        listed(days.map((slot, i) => override(`gym_${i}`, slot))),
      )
      play({ links: [GYM_LINK], series: [UTC_SERIES] })

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(callsMatching(SLOT_READ).map((call) => call.params.length - 2)).toEqual([500, 2])
    })

    it('sends no slot read for a child the plan never looks up a slot for', async () => {
      const child = (id: string, kind: string, state: string, etag = '"old"'): unknown[] => [
        id,
        kind,
        state,
        null,
        SERIES,
        'gym',
        '2026-01-06T14:00:00.000Z',
        etag,
        '[]',
        null,
      ]
      read.listGoogleEvents.mockResolvedValueOnce(
        listed([
          // No slot to read at, and no id (the plan never sees it).
          { ...override('gym_a', '2026-01-06T14:00:00Z'), originalStartTime: undefined },
          { ...override('gym_x', '2026-01-10T14:00:00Z'), id: undefined },
          // A linked override is rewritten where it stands; a link the sync no
          // longer writes, or one whose etag is unchanged, is left alone.
          override('gym_ov', '2026-01-07T14:00:00Z'),
          override('gym_detached', '2026-01-08T14:00:00Z'),
          override('gym_same', '2026-01-09T14:00:00Z'),
          // A master link the sync no longer writes takes no child.
          { ...override('held_a', '2026-01-06T14:00:00Z'), recurringEventId: 'held' },
        ]),
      )
      play({
        links: [
          GYM_LINK,
          ['held', 'series', 'detached', null, SERIES, null, null, '"held"', '[]', null],
          child('gym_ov', 'override', 'active'),
          child('gym_detached', 'cancelled', 'detached'),
          child('gym_same', 'cancelled', 'active', '"gym_same"'),
        ],
        series: [UTC_SERIES],
      })

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(callsMatching(SLOT_READ)).toEqual([])
    })

    it('reads the slot of a cancelled instance Google restores', async () => {
      read.listGoogleEvents.mockResolvedValueOnce(
        listed([override('gym_back', '2026-01-06T14:00:00Z')]),
      )
      play({
        links: [
          GYM_LINK,
          [
            'gym_back',
            'cancelled',
            'active',
            null,
            SERIES,
            'gym',
            '2026-01-06T14:00:00.000Z',
            '"old"',
            '[]',
            null,
          ],
        ],
        series: [UTC_SERIES],
      })

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(callsMatching(SLOT_READ)).toHaveLength(1)
    })

    it('reads a cancellation’s slot too, so its plan never turns on the other children listed (#587)', async () => {
      // Google cancels the 14:00 slot. A rule edit in Cybond moved the series to
      // 09:00, so the occurrence may stand at either: the row at 14:00 is
      // completed, and a pending row stands at 09:00 the same day.
      const cancelled: GoogleEvent = {
        id: 'gym_c',
        etag: '"c"',
        status: 'cancelled',
        recurringEventId: 'gym',
        originalStartTime: { dateTime: '2026-01-06T14:00:00Z' },
      }
      const completed = [
        EVENT,
        SERIES,
        '2026-01-06 14:00:00+00',
        '2026-01-06 14:30:00+00',
        false,
        'completed',
        false,
      ]
      const ruleRow = [
        MINE,
        SERIES,
        '2026-01-06 09:00:00+00',
        '2026-01-06 09:30:00+00',
        false,
        'pending',
        false,
      ]
      const runs = [[cancelled], [cancelled, override('gym_b', '2026-01-07T14:00:00Z')]]
      for (const items of runs) {
        proxy.calls.length = 0
        read.listGoogleEvents.mockResolvedValueOnce(listed(items))
        play({ links: [GYM_LINK], series: [UTC_SERIES], occurrences: [ruleRow] })
        // The slot read answers the completed row only when it asks for 14:00.
        const respond = proxy.respond
        proxy.respond = (call) =>
          SLOT_READ.test(call.sql)
            ? call.params.includes('2026-01-06T14:00:00.000Z')
              ? [completed]
              : []
            : respond(call)

        await syncGoogleCalendar(USER, CAL, NOW)

        const [slots] = callsMatching(SLOT_READ)
        expect(slots!.params.slice(2, 4)).toEqual([
          '2026-01-06T14:00:00.000Z',
          '2026-01-06T09:00:00.000Z',
        ])
        // The completed row is the occurrence: the pending one beside it stays,
        // whether or not the run lists another child.
        const plan = vi.mocked(planSync).mock.results.at(-1)!.value as SyncPlan
        expect(plan.eventDeletes, `${items.length} listed`).toEqual([])
        expect(plan.links.find((link) => link.googleEventId === 'gym_c')).toMatchObject({
          kind: 'cancelled',
          state: 'active',
        })
      }
    })
  })

  it('sends no occurrence read when the calendar links no series', async () => {
    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(OCCURRENCE_READ)).toEqual([])
  })

  it('hands the plan the links, targets and occurrences it read', async () => {
    play({
      links: [['dentist', 'event', 'active', EVENT, null, null, null, '"old"', '[]', null]],
      targets: [
        [
          EVENT,
          null,
          '2026-01-07 20:30:00+00',
          '2026-01-07 21:00:00+00',
          false,
          'pending',
          false,
          false,
          ...SYNCED,
        ],
      ],
    })
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST]))

    await syncGoogleCalendar(USER, CAL, NOW)

    const state = vi.mocked(planSync).mock.calls[0]![0]
    expect(state.links.get('dentist')).toMatchObject({
      kind: 'event',
      eventId: EVENT,
      etag: '"old"',
    })
    expect(state.events.get(EVENT)).toMatchObject({ id: EVENT, status: 'pending', fixed: false })
    expect(callsMatching(/^update "events"/)).toHaveLength(1)
  })

  it('marks a target the person changed after the sync last wrote its link (#733)', async () => {
    const MOVED = '44444444-4444-4444-8444-dddddddddddd'
    const written = '2026-01-04 09:00:00'
    const RELEASED = '55555555-5555-4555-8555-dddddddddddd'
    const target = (id: string, eventUpdatedAt: string, releasedAt: string | null = null) => [
      id,
      null,
      '2026-01-07 20:30:00+00',
      '2026-01-07 21:00:00+00',
      false,
      'pending',
      false,
      false,
      eventUpdatedAt,
      `${written}+00`,
      releasedAt,
    ]
    play({
      targets: [
        target(EVENT, written),
        target(MOVED, '2026-01-04 10:00:00'),
        // A link the sync detached and released in the write that stamped it:
        // a release stamp says nothing about this calendar's own rows (#901).
        target(RELEASED, written, `${written}+00`),
      ],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(shape(callsMatching(TARGET_READ)[0]!.sql)).toMatch(
      /^select "events"\."id", .*"events"\."fixed", exists \(.*\), "events"\."updated_at", "google_event_links"\."updated_at", "google_event_links"\."released_at", case when \(.*"etag" in \(\?, \?\)\) then "events"\."title" end, case when \(.*"etag" in \(\?, \?\)\) then "events"\."description" end, case when \(.*"etag" in \(\?, \?\)\) then "events"\."location" end from /,
    )
    const state = vi.mocked(planSync).mock.calls[0]![0]
    expect(state.events.get(EVENT)).toEqual({
      id: EVENT,
      seriesId: null,
      startAt: new Date('2026-01-07T20:30:00Z'),
      endAt: new Date('2026-01-07T21:00:00Z'),
      allDay: false,
      status: 'pending',
      fixed: false,
      checkedIn: false,
      editedSinceSync: false,
    })
    expect(state.events.get(MOVED)).toMatchObject({ id: MOVED, editedSinceSync: true })
    expect(state.events.get(RELEASED)).toMatchObject({ id: RELEASED, editedSinceSync: false })
  })
})

describe('the same Google item in two calendars', () => {
  const GYM_OVERRIDE: GoogleEvent = {
    ...FALLBACK_INSTANCE,
    id: 'gym_20260107T140000Z',
    recurringEventId: 'gym',
  }

  it('skips an item another of the person’s calendars links active or detached, with its master’s instances', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST, DAILY_MASTER, GYM_OVERRIDE]))
    play({ claimed: FIRST_RUN, copies: [['dentist'], ['gym']] })

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(outcome).toEqual({ kind: 'synced', summary: EMPTY_SUMMARY })
    const [copy] = callsMatching(COPY_READ)
    // An `active`, `detached` or `suppressed` link elsewhere owns the item (a
    // deselect or a "keep" leaves its rows there; a suppressed one is a Cybond
    // delete that must stick); a released one (Google's delete, a move) lets it in.
    expect(shape(copy!.sql)).toBe(
      'select "google_event_id" from "google_event_links" where ("google_event_links"."user_id" = ?' +
        ' and "google_event_links"."calendar_id" <> ?' +
        ' and "google_event_links"."state" in (?, ?, ?)' +
        // A released link (one Google's delete freed, #377) owns nothing.
        ' and "google_event_links"."released_at" is null' +
        ' and "google_event_links"."google_event_id" in (?, ?, ?))',
    )
    expect(copy!.params).toEqual([
      USER,
      CAL,
      'active',
      'detached',
      'suppressed',
      'dentist',
      'gym',
      'gym_20260107T140000Z',
    ])
    // Nothing is imported, matched or linked for a copy: the other calendar owns it.
    expect(vi.mocked(planSync).mock.calls[0]![0].items).toEqual([])
    expect(callsMatching(MATCH_READ)).toEqual([])
    expect(callsMatching(/^insert into /)).toEqual([])
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, items: 3, copies: 3 }),
      'Google calendar synced',
    )
  })

  it('keeps syncing an item, or a master’s instance, this calendar already links', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST, GYM_OVERRIDE]))
    play({
      links: [
        ['dentist', 'event', 'active', EVENT, null, null, null, '"old"', '[]', null],
        ['gym', 'series', 'active', null, SERIES, null, null, '"gym"', '[]', null],
      ],
      copies: [['dentist'], ['gym']],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)).toEqual([
      'dentist',
      'gym_20260107T140000Z',
    ])
  })

  it('reads the copies in chunks of 500 ids and skips a copy from any chunk', async () => {
    const many = Array.from({ length: MANY_EVENTS }, (_, i) =>
      oneOff(`e${i}`, { dateTime: '2026-01-07T20:30:00Z' }, { dateTime: '2026-01-07T21:00:00Z' }),
    )
    read.listGoogleEvents.mockResolvedValueOnce(listed(many))
    play({ copies: [['e0'], ['e500']] })

    await syncGoogleCalendar(USER, CAL, NOW)

    const reads = callsMatching(COPY_READ)
    expect(reads.map((call) => call.params.length - 5)).toEqual([500, 1])
    expect(reads[1]!.params).toEqual([USER, CAL, 'active', 'detached', 'suppressed', 'e500'])
    const kept = vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)
    expect(kept).toHaveLength(MANY_EVENTS - 2)
    expect(kept).not.toContain('e0')
    expect(kept).not.toContain('e500')
  })

  it('sends no copy read when the list is empty', async () => {
    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(COPY_READ)).toEqual([])
  })
})

describe('the same meeting under another Google id (#377 iCalUID)', () => {
  const MEETING = 'meeting@example.test'
  const SERIES_UID = 'gym@example.test'
  const child = (id: string, original: string): GoogleEvent => ({
    ...FALLBACK_INSTANCE,
    id,
    recurringEventId: 'gym-b',
    originalStartTime: { dateTime: original },
    iCalUID: SERIES_UID,
  })
  const HELD_CHILD = child('gym-b_held', '2026-01-07T14:00:00Z')
  const FREE_CHILD = child('gym-b_free', '2026-01-08T14:00:00Z')
  const COPY = { ...DENTIST, id: 'dentist-b', iCalUID: MEETING }
  const MASTER = { ...DAILY_MASTER, id: 'gym-b', iCalUID: SERIES_UID }
  /** Another calendar's links: the meeting, the series master and one of its overrides. */
  const OWNERS = [
    [MEETING, null, null],
    [SERIES_UID, null, null],
    [SERIES_UID, 'gym', '2026-01-07 14:00:00+00'],
  ]

  it('skips an item whose iCalUID, or an instance whose iCalUID and original start, another calendar holds', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([COPY, MASTER, HELD_CHILD, FREE_CHILD, DENTIST]),
    )
    play({ claimed: FIRST_RUN, owners: OWNERS })

    await syncGoogleCalendar(USER, CAL, NOW)

    const [owners] = callsMatching(UID_READ)
    // Held means `active`, `detached` or `suppressed`, as for a Google id, and never released.
    expect(shape(owners!.sql)).toBe(
      'select "ical_uid", "recurring_event_id", "original_start_at" from "google_event_links"' +
        ' where ("google_event_links"."user_id" = ?' +
        ' and "google_event_links"."calendar_id" <> ?' +
        ' and "google_event_links"."state" in (?, ?, ?)' +
        ' and "google_event_links"."released_at" is null' +
        ' and "google_event_links"."ical_uid" in (?, ?))',
    )
    expect(owners!.params).toEqual([
      USER,
      CAL,
      'active',
      'detached',
      'suppressed',
      MEETING,
      SERIES_UID,
    ])
    // Another instance of the same meeting is its own: only (uid, original start) matches it.
    expect(vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)).toEqual([
      'gym-b_free',
      'dentist',
    ])
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, items: 5, copies: 3 }),
      'Google calendar synced',
    )
    // An iCalUID is never logged.
    expect(logged()).not.toContain('example.test')
  })

  it('keeps syncing an item this calendar already links, whoever else holds its iCalUID', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY, HELD_CHILD]))
    play({
      links: [
        ['dentist-b', 'event', 'active', EVENT, null, null, null, '"old"', '[]', null, MEETING],
        [
          'gym-b_held',
          'override',
          'active',
          EVENT,
          null,
          'gym-b',
          '2026-01-07 14:00:00+00',
          '"old"',
          '[]',
          null,
          SERIES_UID,
        ],
      ],
      owners: OWNERS,
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)).toEqual([
      'dentist-b',
      'gym-b_held',
    ])
  })

  it('reads the iCalUIDs in chunks of 500', async () => {
    const many = Array.from({ length: MANY_EVENTS }, (_, i) => ({
      ...oneOff(
        `e${i}`,
        { dateTime: '2026-01-07T20:30:00Z' },
        { dateTime: '2026-01-07T21:00:00Z' },
      ),
      iCalUID: `u${i}@example.test`,
    }))
    read.listGoogleEvents.mockResolvedValueOnce(listed(many))
    play({ owners: [['u500@example.test', null, null]] })

    await syncGoogleCalendar(USER, CAL, NOW)

    const reads = callsMatching(UID_READ)
    expect(reads.map((call) => call.params.length - 5)).toEqual([500, 1])
    const kept = vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)
    expect(kept).toHaveLength(MANY_EVENTS - 1)
    expect(kept).not.toContain('e500')
  })

  it('never skips an instance whose master this calendar links live or imports in this run (review Major 1)', async () => {
    const OWN_MASTER = { ...DAILY_MASTER, id: 'gym-c', iCalUID: SERIES_UID }
    const ownChild = { ...HELD_CHILD, id: 'gym-c_held', recurringEventId: 'gym-c' }
    read.listGoogleEvents.mockResolvedValueOnce(listed([OWN_MASTER, ownChild, HELD_CHILD]))
    play({
      links: [
        ['gym-b', 'series', 'active', null, SERIES, null, null, '"gym"', '[]', null, SERIES_UID],
      ],
      // Only the instance is held elsewhere: the master `gym-c` is new here.
      owners: [[SERIES_UID, 'gym', '2026-01-07 14:00:00+00']],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)).toEqual([
      'gym-c',
      'gym-c_held',
      'gym-b_held',
    ])
  })

  it('sends no iCalUID read when no listed item carries one', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST]))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(UID_READ)).toEqual([])
  })
})

describe('#735 a released series’ kept rows hold their slots in the new one', () => {
  const UID = 'gym@example.test'
  const OTHER = 'team@example.com'
  const MASTER = { ...DAILY_MASTER, id: 'gym-b', iCalUID: UID }
  const child = (id: string, original: string): GoogleEvent => ({
    ...FALLBACK_INSTANCE,
    id,
    recurringEventId: 'gym-b',
    originalStartTime: { dateTime: original },
    iCalUID: UID,
  })
  const KEPT_CHILD = child('gym-b_kept', '2026-01-09T14:00:00Z')
  const FREE_CHILD = child('gym-b_free', '2026-01-10T14:00:00Z')
  const at = (iso: string): number => Date.parse(iso)
  const planned = () => vi.mocked(planSync).mock.calls[0]![0]

  it('reads them owner-scoped, holds their instants, and skips a child a kept override holds', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([MASTER, KEPT_CHILD, FREE_CHILD]))
    play({
      claimed: FIRST_RUN,
      released: [
        [OTHER, 'gym', ENDED_SERIES, UID],
        // A series link whose series is gone has no rows, only override links.
        [OTHER, 'gone', null, UID],
      ],
      keptRows: [
        [ENDED_SERIES, null, '2026-01-08 14:00:00+00', true],
        // Checked in, so the end made it a one-off: its check-in still names the series.
        [null, ENDED_SERIES, '2026-01-12 14:00:00+00', false],
        // Checked in under it, but in another series now: that series' row.
        [SERIES, ENDED_SERIES, '2026-01-14 14:00:00+00', true],
        // All-day, fixed: two hold their spans, the one not fixed only its instant.
        [ENDED_SERIES, null, '2026-01-20 05:00:00+00', true, '2026-01-22 04:59:00+00', true],
        [ENDED_SERIES, null, '2026-01-25 05:00:00+00', true, '2026-01-26 04:59:00+00', true],
        [ENDED_SERIES, null, '2026-01-27 05:00:00+00', false, '2026-01-28 04:59:00+00', true],
      ],
      keptOverrides: [
        [UID, OTHER, 'gym', '2026-01-09 14:00:00+00'],
        // Another master's override, or the same id in another calendar, holds nothing.
        [UID, OTHER, 'other', '2026-01-11 14:00:00+00'],
        [UID, CAL, 'gym', '2026-01-13 14:00:00+00'],
        [UID, OTHER, 'gym', null],
      ],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const [released] = callsMatching(RELEASED_READ)
    // Any calendar's series link Google's delete released; never a deselect's, which moves.
    expect(shape(released!.sql)).toBe(
      'select "calendar_id", "google_event_id", "series_id", "ical_uid" from "google_event_links"' +
        ' where ("google_event_links"."user_id" = ?' +
        ' and "google_event_links"."kind" = ?' +
        ' and "google_event_links"."released_at" is not null' +
        ' and "google_event_links"."etag" <> ?' +
        ' and "google_event_links"."ical_uid" in (?))',
    )
    expect(released!.params).toEqual([USER, 'series', DESELECTED_ETAG, UID])
    const [rows] = callsMatching(KEPT_ROW_READ)
    // Any status, upcoming: in the series still, or a one-off its check-in ties to it.
    expect(shape(rows!.sql)).toBe(
      'select "events"."series_id", "check_ins"."series_id", "events"."start_at", "events"."fixed", "events"."end_at", "events"."all_day" from "events"' +
        ' left join "check_ins" on ("check_ins"."event_id" = "events"."id"' +
        ' and "check_ins"."user_id" = "events"."user_id")' +
        ' where ("events"."user_id" = ?' +
        ' and ("events"."start_at" > ? or ("events"."all_day" = ? and "events"."end_at" > ?))' +
        ' and ("events"."series_id" in (?) or "check_ins"."series_id" in (?)))',
    )
    const now = NOW.toISOString()
    expect(rows!.params).toEqual([USER, now, true, now, ENDED_SERIES, ENDED_SERIES])
    const [overrides] = callsMatching(KEPT_OVERRIDE_READ)
    // Owning as `readCopies` reads it: unreleased, of any owning state.
    expect(shape(overrides!.sql)).toBe(
      'select "ical_uid", "calendar_id", "recurring_event_id", "original_start_at"' +
        ' from "google_event_links" where ("google_event_links"."user_id" = ?' +
        ' and "google_event_links"."kind" = ?' +
        ' and "google_event_links"."state" in (?, ?, ?)' +
        ' and "google_event_links"."released_at" is null' +
        ' and "google_event_links"."ical_uid" in (?))',
    )
    expect(overrides!.params).toEqual([USER, 'override', 'active', 'detached', 'suppressed', UID])
    expect(planned().releasedKept).toEqual(
      new Map([
        [
          UID,
          new Set([
            at('2026-01-08T14:00:00Z'),
            at('2026-01-12T14:00:00Z'),
            at('2026-01-20T05:00:00Z'),
            at('2026-01-25T05:00:00Z'),
            at('2026-01-27T05:00:00Z'),
            at('2026-01-09T14:00:00Z'),
          ]),
        ],
      ]),
    )
    // Only a fixed one holds more: its whole day or, all-day, its span (#898).
    expect(planned().releasedFixed).toEqual(new Map([[UID, new Set([at('2026-01-08T14:00:00Z')])]]))
    const span = (startAt: string, endAt: string) => ({
      startAt: new Date(startAt),
      endAt: new Date(endAt),
    })
    expect(planned().releasedSpans).toEqual(
      new Map([
        [
          UID,
          [
            span('2026-01-20T05:00:00Z', '2026-01-22T04:59:00Z'),
            span('2026-01-25T05:00:00Z', '2026-01-26T04:59:00Z'),
          ],
        ],
      ]),
    )
    // The kept override stays the one row there, under this calendar's own master too.
    expect(planned().items.map((item) => item.id)).toEqual(['gym-b', 'gym-b_free'])
    // An iCalUID and a calendar id are never logged.
    expect(logged()).not.toContain('example.test')
    expect(logged()).not.toContain(OTHER)
  })

  it('keeps syncing a child this calendar links itself, whatever a kept override holds', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([MASTER, KEPT_CHILD]))
    play({
      claimed: FIRST_RUN,
      links: [
        [
          'gym-b_kept',
          'override',
          'active',
          EVENT,
          null,
          'gym-b',
          '2026-01-09 14:00:00+00',
          '"old"',
          '[]',
          null,
          UID,
        ],
      ],
      released: [[OTHER, 'gym', null, UID]],
      keptOverrides: [[UID, OTHER, 'gym', '2026-01-09 14:00:00+00']],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    // A released link whose series is gone reads no rows; its override links still hold.
    expect(callsMatching(KEPT_ROW_READ)).toEqual([])
    expect(planned().releasedKept).toEqual(new Map([[UID, new Set([at('2026-01-09T14:00:00Z')])]]))
    expect(planned().items.map((item) => item.id)).toEqual(['gym-b', 'gym-b_kept'])
  })

  it('reads them for the relist check too, which plans the same items (#778)', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([MASTER, KEPT_CHILD]))
    play({
      released: [[OTHER, 'gym', null, UID]],
      keptOverrides: [[UID, OTHER, 'gym', '2026-01-09 14:00:00+00']],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(RELEASED_READ)).toHaveLength(2)
    expect(planned().items.map((item) => item.id)).toEqual(['gym-b'])
  })

  it('reads on only as far as it finds: no released link, no master, no iCalUID', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([MASTER]))
    play({ claimed: FIRST_RUN })
    await syncGoogleCalendar(USER, CAL, NOW)
    expect(callsMatching(RELEASED_READ)).toHaveLength(1)
    expect(callsMatching(KEPT_ROW_READ)).toEqual([])
    expect(callsMatching(KEPT_OVERRIDE_READ)).toEqual([])
    expect(planned().releasedKept).toEqual(new Map())

    proxy.calls.length = 0
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([DAILY_MASTER, { ...DENTIST, iCalUID: UID }]),
    )
    await syncGoogleCalendar(USER, CAL, NOW)
    expect(callsMatching(RELEASED_READ)).toEqual([])
  })
})

describe('the iCalUID backfill (#377)', () => {
  const UID = 'dentist@example.test'
  /** The calendar's one link: the dentist's, upcoming, with or without its iCalUID. */
  const dentistLink = (icalUid: string | null): Scenario => ({
    links: [
      ['dentist', 'event', 'active', EVENT, null, null, null, DENTIST.etag, '[]', null, icalUid],
    ],
    targets: [
      [
        EVENT,
        null,
        '2026-01-07 20:30:00+00',
        '2026-01-07 21:00:00+00',
        false,
        'pending',
        false,
        false,
        ...SYNCED,
      ],
    ],
  })

  it('lists in full, not from the token, while a live link in the window has no iCalUID, and fills it', async () => {
    play(dentistLink(null))
    read.listGoogleEvents.mockResolvedValueOnce(listed([{ ...DENTIST, iCalUID: UID }]))

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: null, now: NOW }],
    ])
    expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ fullList: true })
    const [fill] = callsMatching(UID_FILL)
    expect(fill!.params).toEqual(['dentist', UID, USER, CAL, 'dentist'])
    expect(batchCalls()).toContain(fill)
    // It keeps its prior token, so the next run re-reads the delta under the normal rule.
    expect(batchCalls()[0]!.params).toContain(OLD_TOKEN)
    expect(batchCalls()[0]!.params).not.toContain(NEW_TOKEN)
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, uidBackfill: true, uidFills: 1 }),
      'Google calendar synced',
    )
    expect(logged()).not.toContain(UID)
  })

  it('reads from the token once every such link has its iCalUID', async () => {
    play(dentistLink(UID))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: OLD_TOKEN, now: NOW }],
    ])
    expect(callsMatching(UID_FILL)).toEqual([])
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ uidBackfill: false, uidFills: 0 }),
      'Google calendar synced',
    )
  })

  /** The summary the batch stores, read back from the guard's parameters. */
  const storedSummary = (): unknown =>
    JSON.parse(
      batchCalls()[0]!.params.find(
        (param) => typeof param === 'string' && param.startsWith('{"created"'),
      ) as string,
    )
  const backfilledRun: Claimed = {
    ...LATER_RUN,
    lastSummary: { ...LATER_RUN.lastSummary!, uidBackfilled: true },
  }

  it('stores that its backfill list ran, so Google sending an item no iCalUID never asks again (#736)', async () => {
    play(dentistLink(null))
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST]))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(UID_FILL)).toEqual([])
    expect(storedSummary()).toMatchObject({ uidBackfilled: true })
  })

  it('reads from the token after its backfill list ran, though a link still has no iCalUID (#736)', async () => {
    play({ ...dentistLink(null), claimed: backfilledRun })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: OLD_TOKEN, now: NOW }],
    ])
    expect(callsMatching(ADOPT_READ)).toHaveLength(1)
    // It carries the mark forward, so no later run asks again either.
    expect(storedSummary()).toMatchObject({ uidBackfilled: true })
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ uidBackfill: false }),
      'Google calendar synced',
    )
  })

  it('stores no mark for a calendar that never ran a backfill list', async () => {
    play(dentistLink(UID))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(storedSummary()).not.toHaveProperty('uidBackfilled')
  })

  it('counts a suppressed link elsewhere as owning during a backfill list, so it brings nothing back (review Major 2)', async () => {
    play({ ...dentistLink(null), copies: [['other']], owners: [] })
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([
        { ...DENTIST, iCalUID: UID },
        { ...DENTIST, id: 'other', iCalUID: 'o@example.test' },
      ]),
    )

    await syncGoogleCalendar(USER, CAL, NOW)

    const owning = ['active', 'detached', 'suppressed']
    expect(callsMatching(COPY_READ)[0]!.params.slice(2, 5)).toEqual(owning)
    expect(shape(callsMatching(COPY_READ)[0]!.sql)).toContain('"state" in (?, ?, ?)')
    expect(callsMatching(UID_READ)[0]!.params.slice(2, 5)).toEqual(owning)
    expect(vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)).toEqual(['dentist'])
  })

  it('counts an unreleased suppressed link elsewhere as owning on a 410 resync too', async () => {
    play({ ...dentistLink(UID), copies: [] })
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed([{ ...DENTIST, id: 'other' }]))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(COPY_READ)[0]!.params.slice(2, 5)).toEqual([
      'active',
      'detached',
      'suppressed',
    ])
    expect(shape(callsMatching(COPY_READ)[0]!.sql)).toContain('"released_at" is null')
  })
})

describe('the mapper-version full list (#756)', () => {
  /** A live fallback master the older mapper could not repeat, with its iCalUID. */
  const fallbackLink = [
    'teamsync0001',
    'fallback',
    'active',
    null,
    null,
    null,
    null,
    '"t"',
    '[]',
    null,
    'teamsync@example.test',
  ]
  const olderRun = (lastSummary: GoogleImportSummary | null): Claimed => ({
    ...LATER_RUN,
    lastSummary,
  })
  /** The summary the batch stores, read back from the guard's parameters. */
  const storedSummary = (): unknown =>
    JSON.parse(
      batchCalls()[0]!.params.find(
        (param) => typeof param === 'string' && param.startsWith('{"created"'),
      ) as string,
    )

  it('lists in full once, keeping its token, while a live fallback link waits on an older mapper', async () => {
    play({ claimed: olderRun(EMPTY_SUMMARY), links: [fallbackLink] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: null, now: NOW }],
    ])
    expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ fullList: true })
    // A forced list keeps the prior token, as the iCalUID backfill's does, and reads no
    // adoption page: the full list holds every copy already.
    expect(batchCalls()[0]!.params).toContain(OLD_TOKEN)
    expect(batchCalls()[0]!.params).not.toContain(NEW_TOKEN)
    expect(callsMatching(ADOPT_READ)).toEqual([])
    expect(storedSummary()).toMatchObject({ mapperVersion: MAPPER_VERSION })
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, remap: true, uidBackfill: false }),
      'Google calendar synced',
    )
  })

  it('lists in full for a summary stored before the version was', async () => {
    play({ claimed: olderRun(null), links: [fallbackLink] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: null, now: NOW }],
    ])
  })

  it('reads from the token once the stored version is current', async () => {
    play({ links: [fallbackLink] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: OLD_TOKEN, now: NOW }],
    ])
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ remap: false }),
      'Google calendar synced',
    )
  })

  it('reads from the token with no live fallback link, and stores the current version', async () => {
    play({ claimed: olderRun(EMPTY_SUMMARY) })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: OLD_TOKEN, now: NOW }],
    ])
    expect(batchCalls()[0]!.params).toContain(NEW_TOKEN)
    expect(storedSummary()).toEqual({ ...EMPTY_SUMMARY, mapperVersion: MAPPER_VERSION })
  })

  it('keeps the last change when a later run changes nothing, moving only the mapper version (#413)', async () => {
    const lastChange: GoogleImportSummary = {
      ...EMPTY_SUMMARY,
      created: 12,
      mapperVersion: MAPPER_VERSION - 1,
      changedAt: '2026-12-01T09:00:00.000Z',
    }
    play({ claimed: olderRun(lastChange) })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(storedSummary()).toEqual({ ...lastChange, mapperVersion: MAPPER_VERSION })
  })

  it('stores a run that changed something with its instant (#413)', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST]))
    play({
      claimed: olderRun({ ...EMPTY_SUMMARY, updated: 4, changedAt: '2026-12-01T09:00:00.000Z' }),
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(storedSummary()).toEqual({
      ...EMPTY_SUMMARY,
      created: 1,
      mapperVersion: MAPPER_VERSION,
      changedAt: NOW.toISOString(),
    })
  })

  it('stores a first run that found nothing as "no changes", stamped (#413)', async () => {
    play({ claimed: FIRST_RUN })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(storedSummary()).toEqual({
      ...EMPTY_SUMMARY,
      mapperVersion: MAPPER_VERSION,
      changedAt: NOW.toISOString(),
    })
  })
})

describe('a delta that brings a fallback master back as a series (#756)', () => {
  /** The live fallback link of `team`, stored before the person edited its rule. */
  // Each with its iCalUID, so no run lists in full to backfill one (#377).
  const teamLink = [
    ...['team', 'fallback', 'active', null, null, null, null, '"old"', '[]', null],
    'team@google.com',
  ]
  /** A live instance link of `team` from `at`, a full list holding its master from the window on. */
  const instanceLink = (at: Date) => [
    `team_${at.toISOString().replaceAll(/[-:]|\.\d{3}/g, '')}`,
    'instance',
    'active',
    EVENT,
    null,
    'team',
    at.toISOString().replace('T', ' ').replace('.000Z', '+00'),
    '"i"',
    '[]',
    null,
    'team@google.com',
  ]
  const inWindow = instanceLink(new Date('2026-01-08T14:00:00Z'))
  const NOW_DAILY: GoogleEvent = {
    ...FALLBACK_MASTER,
    etag: '"team2"',
    recurrence: ['RRULE:FREQ=DAILY'],
  }

  it('lists again in full, keeping its token, so only a full list adopts its rows', async () => {
    play({ links: [teamLink, inWindow] })
    read.listGoogleEvents
      .mockResolvedValueOnce(listed([NOW_DAILY]))
      .mockResolvedValueOnce(listed([NOW_DAILY], 'token-full'))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: OLD_TOKEN, now: NOW }],
      [USER, { calendarId: CAL, syncToken: null, now: NOW }],
    ])
    expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ fullList: true })
    // The next run re-reads the delta since the prior token: nothing it holds is lost.
    expect(batchCalls()[0]!.params).toContain(OLD_TOKEN)
    expect(batchCalls()[0]!.params).not.toContain(NEW_TOKEN)
    expect(batchCalls()[0]!.params).not.toContain('token-full')
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ adoptionRelist: true }),
      'Google calendar synced',
    )
  })

  it('plans the delta of one whose instances all ended before the window, once (review 3)', async () => {
    // A full list (from now - 30 days) leaves such a master out: relisting
    // for it would keep the token and ask again every run.
    const ended = instanceLink(new Date(NOW.getTime() - (FIRST_SYNC_PAST_DAYS + 1) * MS_PER_DAY))
    play({ links: [teamLink, ended] })
    read.listGoogleEvents.mockResolvedValueOnce(listed([NOW_DAILY]))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents).toHaveBeenCalledTimes(1)
    expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ fullList: false })
    const [planned] = vi.mocked(planSync).mock.results
    expect((planned!.value as SyncPlan).links).toContainEqual(
      expect.objectContaining({ googleEventId: 'team', kind: 'series' }),
    )
    expect(batchCalls()[0]!.params).toContain(NEW_TOKEN)

    // The next run reads the series link that batch stored: its delta asks nothing.
    vi.clearAllMocks()
    proxy.calls.length = 0
    const teamSeries = [
      ...['team', 'series', 'active', null, SERIES, null, null, '"team2"', '[]', null],
      'team@google.com',
    ]
    play({ links: [teamSeries, ended] })
    read.listGoogleEvents.mockResolvedValueOnce(listed([NOW_DAILY], 'token-next'))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ adoptionRelist: false }),
      'Google calendar synced',
    )
  })

  describe('one a deselected calendar’s link brings here (#377 move, review 3)', () => {
    const UID = 'team@example.test'
    const FROM = 'deselected@example.test'
    // Weekly on Tuesdays plus one Saturday RDATE, which the move takes by iCalUID.
    const MOVED: GoogleEvent = {
      ...NOW_DAILY,
      id: 'team-b',
      iCalUID: UID,
      recurrence: ['RDATE;TZID=America/New_York:20260110T090000', 'RRULE:FREQ=WEEKLY;BYDAY=TU'],
    }
    const donor = (id: string, googleEventId: string, fields: unknown[]) => [
      id,
      FROM,
      '2026-01-01 00:00:00',
      googleEventId,
      ...fields,
      DESELECTED_ETAG,
      '[]',
      null,
      UID,
    ]
    const masterDonor = donor('d-master', 'team-a', [
      'fallback',
      'detached',
      null,
      null,
      null,
      null,
    ])
    const rdateDonor = donor('d-rdate', 'team-a_20260110T140000Z', [
      'instance',
      'detached',
      EVENT,
      null,
      'team-a',
      '2026-01-10 14:00:00+00',
    ])

    it('lists again in full when the master moves in with a live instance to adopt', async () => {
      play({ donors: [masterDonor, rdateDonor] })
      read.listGoogleEvents
        .mockResolvedValueOnce(listed([MOVED]))
        .mockResolvedValueOnce(listed([MOVED], 'token-full'))

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(read.listGoogleEvents).toHaveBeenCalledTimes(2)
      expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ fullList: true })
      expect(batchCalls()[0]!.params).toContain(OLD_TOKEN)
    })

    it('plans the delta as it is when another calendar owns the master, so the run takes no donor (#778)', async () => {
      // The run skips a copy (`withoutCopies`) before it reads donors: a relist
      // predicted from the unfiltered delta would adopt nothing, keep the token
      // and ask again on every run.
      play({ donors: [masterDonor, rdateDonor], copies: [['team-b']] })
      read.listGoogleEvents.mockResolvedValueOnce(listed([MOVED]))

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(read.listGoogleEvents).toHaveBeenCalledTimes(1)
      expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ fullList: false, items: [] })
      expect(batchCalls()[0]!.params).toContain(NEW_TOKEN)
    })

    it('moves an adopted instance link here before it adopts the row and drops the link (#773)', async () => {
      const TUESDAY = 'team-b_20260113T140000Z'
      const tuesdayDonor = donor('d-tue', 'team-a_20260113T140000Z', [
        'instance',
        'detached',
        EVENT,
        null,
        'team-a',
        '2026-01-13 14:00:00+00',
      ])
      const row = [
        EVENT,
        null,
        '2026-01-13 14:00:00+00',
        '2026-01-13 14:30:00+00',
        false,
        'pending',
        false,
        false,
        ...SYNCED,
      ]
      play({ donors: [masterDonor, tuesdayDonor], donorTargets: [row] })
      read.listGoogleEvents
        .mockResolvedValueOnce(listed([MOVED]))
        .mockResolvedValueOnce(listed([MOVED], 'token-full'))

      await syncGoogleCalendar(USER, CAL, NOW)

      const batch = batchCalls()
      const at = (match: (call: (typeof batch)[number]) => boolean): number => {
        const index = batch.findIndex(match)
        expect(index).toBeGreaterThan(0)
        return index
      }
      const move = at((c) => c.sql.startsWith('with "moved"') && c.params.includes('d-tue'))
      expect(batch[move]!.params.slice(0, 3)).toEqual([CAL, TUESDAY, 'team-b'])
      const adopt = at(
        (c) => /^update "events" set "series_id"/.test(c.sql) && c.params.includes(EVENT),
      )
      const drop = at(
        (c) => c.sql.startsWith('delete from "google_event_links"') && c.params.includes(TUESDAY),
      )
      expect(move).toBeLessThan(adopt)
      expect(adopt).toBeLessThan(drop)
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ moved: 2 }),
        'Google calendar synced',
      )
    })

    it('plans the delta as it is when the moving master holds no instance', async () => {
      play({ donors: [masterDonor] })
      read.listGoogleEvents.mockResolvedValueOnce(listed([MOVED]))

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(read.listGoogleEvents).toHaveBeenCalledTimes(1)
      expect(batchCalls()[0]!.params).toContain(NEW_TOKEN)
    })
  })

  it('plans a delta as it is when no listed fallback master maps', async () => {
    play({ links: [teamLink, inWindow] })
    read.listGoogleEvents.mockResolvedValueOnce(listed([{ ...FALLBACK_MASTER, etag: '"team2"' }]))
    read.listGoogleInstances.mockResolvedValueOnce([])

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents).toHaveBeenCalledTimes(1)
    expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ fullList: false })
    expect(batchCalls()[0]!.params).toContain(NEW_TOKEN)
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ adoptionRelist: false }),
      'Google calendar synced',
    )
  })
})

describe('fallback masters and generation', () => {
  it('fetches a fallback master’s instances over the expansion window and imports them', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([FALLBACK_MASTER]))
    read.listGoogleInstances.mockResolvedValueOnce([FALLBACK_INSTANCE])

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(outcome).toMatchObject({
      kind: 'synced',
      summary: { fallbackEvents: 1, fallbackMasters: 1 },
    })
    expect(read.listGoogleInstances).toHaveBeenCalledWith(USER, {
      calendarId: CAL,
      eventId: 'team',
      timeMin: new Date(NOW.getTime() - FIRST_SYNC_PAST_DAYS * MS_PER_DAY),
      timeMax: expect.any(Date),
    })
  })

  it('logs how many masters fell back for each reason, and nothing that names one', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([FALLBACK_MASTER]))
    read.listGoogleInstances.mockResolvedValueOnce([FALLBACK_INSTANCE])

    await syncGoogleCalendar(USER, CAL, NOW)

    const synced = vi
      .mocked(logger.info)
      .mock.calls.find(([, message]) => message === 'Google calendar synced')
    expect(synced?.[0]).toMatchObject({ fallbackReasons: { interval: 1 } })
    const line = JSON.stringify(synced)
    for (const secret of [CAL, 'team', 'Team sync', '"team"']) expect(line).not.toContain(secret)
  })

  it('plans a new series through planSeriesGeneration and stores its mark', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([DAILY_MASTER]))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(planSeriesGeneration).toHaveBeenCalledTimes(1)
    const [series, now, , options] = vi.mocked(planSeriesGeneration).mock.calls[0]!
    expect(series).toMatchObject({ userId: USER, title: 'Gym', freq: 'daily' })
    expect(now).toBe(NOW)
    expect(options).toMatchObject({ skipFixedDays: true })
    const [insert] = callsMatching(/^insert into "event_series"/)
    expect(insert!.params).toContain(MARK.toISOString())
  })
})

describe('#377 adoption: a meeting another calendar released is looked up here', () => {
  const UID = 'dentist@example.test'
  const RELEASED = '2026-01-03 00:00:00+00'
  const LINK = '44444444-4444-4444-8444-dddddddddddd'
  const CURSOR_AT = '2026-01-02 00:00:00+00'
  const CURSOR_ID = '55555555-5555-4555-8555-eeeeeeeeeeee'
  const WITH_CURSOR: Claimed = {
    ...LATER_RUN,
    adoptCursorReleasedAt: CURSOR_AT,
    adoptCursorLinkId: CURSOR_ID,
  }
  const COPY: GoogleEvent = { ...DENTIST, id: 'dentist-b', iCalUID: UID }
  /** A link id that sorts by `i`, as Postgres orders uuids. */
  const linkId = (i: number): string => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
  /** `n` released links, one meeting each, all released at ONE instant (one run's `now`). */
  const tied = (n: number): unknown[][] =>
    Array.from({ length: n }, (_, i) => [linkId(i), `uid-${i}@example.test`, RELEASED])
  /** The value the run's guard stores in `column`, or undefined when it leaves it alone. */
  const stored = (column: string): unknown => {
    const guard = callsMatching(GUARD)[0]!
    const placeholder = new RegExp(`"${column}" = \\$(\\d+)`).exec(guard.sql)
    return placeholder === null ? undefined : guard.params[Number(placeholder[1]) - 1]
  }
  const lookedUp = (): unknown[] =>
    read.listGoogleEventsByUid.mock.calls.map(([, args]) => args.iCalUID)

  it('reads released links past its cursor, owner-scoped, and imports the copy a lookup finds', async () => {
    play({ claimed: WITH_CURSOR, adoptable: [[LINK, UID, RELEASED]] })
    read.listGoogleEventsByUid.mockResolvedValueOnce([COPY])

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(outcome).toMatchObject({ kind: 'synced', summary: { created: 1 } })
    const [adoptRead] = callsMatching(ADOPT_READ)
    const sqlText = shape(adoptRead!.sql)
    for (const part of [
      '"google_event_links"."user_id" = ?',
      '"google_event_links"."calendar_id" <> ?',
      // The compound keyset: a page never skips or repeats a release that ties another.
      '("google_event_links"."released_at", "google_event_links"."id") > (?::timestamptz, ?::uuid)',
      '"google_event_links"."recurring_event_id" is null',
      // No unreleased owning link of the same person (any calendar) holds the meeting:
      // by iCalUID, or by Google id for a link released before it had one (#740).
      'not exists (select 1 from "google_event_links" "owner" where ("owner"."user_id" =' +
        ' "google_event_links"."user_id" and ("owner"."ical_uid" = "google_event_links"."ical_uid"' +
        ' or ("google_event_links"."ical_uid" is null and "owner"."google_event_id" =' +
        ' "google_event_links"."google_event_id")) and "owner"."recurring_event_id" is null' +
        ' and "owner"."state" in (?, ?, ?) and "owner"."released_at" is null))',
      'order by "google_event_links"."released_at", "google_event_links"."id" limit ?',
    ]) {
      expect(sqlText).toContain(part)
    }
    expect(adoptRead!.params).toEqual([
      USER,
      CAL,
      new Date(CURSOR_AT).toISOString(),
      CURSOR_ID,
      'active',
      'detached',
      'suppressed',
      ADOPT_ROWS_PER_READ,
    ])
    expect(read.listGoogleEventsByUid).toHaveBeenCalledExactlyOnceWith(USER, {
      calendarId: CAL,
      iCalUID: UID,
    })
    // The looked-up meeting is listed whole (#756): an unlisted child of it is no exception.
    expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({
      fullList: false,
      wholeUids: new Set([UID]),
    })
    expect(vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)).toEqual([
      'dentist-b',
    ])
    // Its own token advances as normal, its last sync is this run's `now`, and
    // the cursor moves past the settled release, in the same lease-guarded UPDATE.
    expect(stored('sync_token')).toBe(NEW_TOKEN)
    expect(stored('last_synced_at')).toBe(NOW.toISOString())
    expect(stored('adopt_cursor_released_at')).toBe(new Date(RELEASED).toISOString())
    expect(stored('adopt_cursor_link_id')).toBe(LINK)
  })

  it('with no stored cursor, starts the margin before its first sync, at the lowest link id', async () => {
    play({ adoptable: [[LINK, UID, RELEASED]] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(ADOPT_READ)[0]!.params.slice(2, 4)).toEqual([
      new Date(Date.parse(STAMP) - ADOPT_SETTLE_MS).toISOString(),
      '00000000-0000-0000-0000-000000000000',
    ])
    expect(lookedUp()).toEqual([UID])
  })

  it('a lookup that finds nothing still moves the cursor past its row', async () => {
    play({ claimed: WITH_CURSOR, adoptable: [[LINK, UID, RELEASED]] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(lookedUp()).toEqual([UID])
    expect(stored('adopt_cursor_link_id')).toBe(LINK)
  })

  it('dedupes by Google id: an item the delta lists too is planned once, as the delta has it', async () => {
    play({ adoptable: [[LINK, UID, RELEASED]] })
    const delta = { ...COPY, etag: '"delta"' }
    read.listGoogleEvents.mockResolvedValueOnce(listed([delta, DAILY_MASTER]))
    read.listGoogleEventsByUid.mockResolvedValueOnce([{ ...COPY, etag: '"lookup"' }, COPY])

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(vi.mocked(planSync).mock.calls[0]![0].items).toEqual([delta, DAILY_MASTER])
  })

  /** The settled bound a full list raises the cursor to (#745): `now - ADOPT_SETTLE_MS`, the lowest id. */
  const SETTLED_EDGE = new Date(NOW.getTime() - ADOPT_SETTLE_MS).toISOString()
  const NIL = '00000000-0000-0000-0000-000000000000'

  it('reads and looks up nothing on a first sync, and stores no cursor: its start is the bound already', async () => {
    play({ claimed: FIRST_RUN, adoptable: [[LINK, UID, RELEASED]] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(ADOPT_READ)).toEqual([])
    expect(read.listGoogleEventsByUid).not.toHaveBeenCalled()
    expect(stored('adopt_cursor_released_at')).toBeUndefined()
    expect(stored('adopt_cursor_link_id')).toBeUndefined()
  })

  it('reads and looks up nothing on a calendar that never finished a run, and leaves the cursor', async () => {
    play({ claimed: { ...WITH_CURSOR, firstSyncedAt: null }, adoptable: [[LINK, UID, RELEASED]] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(ADOPT_READ)).toEqual([])
    expect(read.listGoogleEventsByUid).not.toHaveBeenCalled()
    // Its delta lists from the token, so it passes no release.
    expect(stored('adopt_cursor_released_at')).toBeUndefined()
    expect(stored('adopt_cursor_link_id')).toBeUndefined()
  })

  it('reads and looks up nothing on a calendar with no token, and its full list raises the cursor to the settled bound (#745)', async () => {
    play({ claimed: { ...LATER_RUN, syncToken: null }, adoptable: [[LINK, UID, RELEASED]] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(ADOPT_READ)).toEqual([])
    expect(read.listGoogleEventsByUid).not.toHaveBeenCalled()
    expect(stored('adopt_cursor_released_at')).toBe(SETTLED_EDGE)
    expect(stored('adopt_cursor_link_id')).toBe(NIL)
  })

  it('looks up nothing on a 410 resync, and raises the cursor to the settled bound: a full list holds every copy already (#745)', async () => {
    play({ claimed: WITH_CURSOR, adoptable: [[LINK, UID, RELEASED]] })
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed([DENTIST]))

    await syncGoogleCalendar(USER, CAL, NOW)

    // The page is read before the list (a full one would list in full), then set aside.
    expect(callsMatching(ADOPT_READ)).toHaveLength(1)
    expect(read.listGoogleEventsByUid).not.toHaveBeenCalled()
    // Every release settled by `now - ADOPT_SETTLE_MS` had landed, so the list held its copy.
    expect(stored('adopt_cursor_released_at')).toBe(SETTLED_EDGE)
    expect(stored('adopt_cursor_link_id')).toBe(NIL)
    expect(stored('last_synced_at')).toBe(NOW.toISOString())
  })

  it('never moves a stored cursor back: one past the bound stays where it is on a full list', async () => {
    const ahead = new Date(NOW.getTime() - ADOPT_SETTLE_MS + 1).toISOString()
    play({ claimed: { ...WITH_CURSOR, adoptCursorReleasedAt: ahead }, adoptable: [] })
    read.listGoogleEvents
      .mockResolvedValueOnce({ kind: 'syncTokenExpired' })
      .mockResolvedValueOnce(listed([DENTIST]))

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(stored('adopt_cursor_released_at')).toBeUndefined()
    expect(stored('adopt_cursor_link_id')).toBeUndefined()
  })

  it('looks up every meeting of a page one short of the cap, from the token', async () => {
    const rows = tied(MAX_ADOPTIONS_PER_RUN - 1)
    // A second release of the first meeting (released in two calendars): consumed, not looked up twice.
    rows.splice(1, 0, [linkId(900), 'uid-0@example.test', RELEASED])
    play({ adoptable: rows })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(lookedUp()).toEqual(
      Array.from({ length: MAX_ADOPTIONS_PER_RUN - 1 }, (_, i) => `uid-${i}@example.test`),
    )
    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: OLD_TOKEN, now: NOW }],
    ])
    // The cursor is a (released_at, id) pair, so the next run starts inside a tie.
    expect(stored('adopt_cursor_released_at')).toBe(new Date(RELEASED).toISOString())
    expect(stored('adopt_cursor_link_id')).toBe(linkId(MAX_ADOPTIONS_PER_RUN - 2))
    expect(stored('sync_token')).toBe(NEW_TOKEN)
  })

  it('lists in full instead when the page reaches the cap: no lookup, its token kept, the cursor past every settled row', async () => {
    const recent = new Date(NOW.getTime() - ADOPT_SETTLE_MS + 1).toISOString()
    const rows = tied(MAX_ADOPTIONS_PER_RUN + 1)
    rows.splice(1, 0, [linkId(900), 'uid-0@example.test', RELEASED])
    rows.push([linkId(901), 'recent@example.test', recent])
    play({ adoptable: rows })
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    expect(callsMatching(ADOPT_READ)).toHaveLength(1)
    expect(read.listGoogleEventsByUid).not.toHaveBeenCalled()
    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: null, now: NOW }],
    ])
    // A full list: the donor read sees every listed meeting, so a deselected link moves now.
    expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ fullList: true })
    expect(callsMatching(DONOR_READ)).toHaveLength(1)
    // It keeps its prior token, as the backfill list does: the next delta loses no change.
    expect(stored('sync_token')).toBe(OLD_TOKEN)
    expect(stored('last_synced_at')).toBe(NOW.toISOString())
    // Past every settled release, the read's and the rest (#745), never past the
    // release still in flight.
    expect(stored('adopt_cursor_released_at')).toBe(SETTLED_EDGE)
    expect(stored('adopt_cursor_link_id')).toBe(NIL)
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ adoptLookups: 0, adoptionList: true }),
      'Google calendar synced',
    )
  })

  it('a full page keeps the first-sync window: a released meeting the list does not hold is never looked up or moved (#751)', async () => {
    // Decided: a released meeting that ended before `FIRST_SYNC_PAST_DAYS` stays
    // where it is. The list is windowed, so the donor read sees only listed
    // iCalUIDs; a past row is unchangeable anyway, and no calendar imports it.
    const rows = tied(MAX_ADOPTIONS_PER_RUN + 1)
    play({ adoptable: rows })
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: null, now: NOW }],
    ])
    expect(read.listGoogleEventsByUid).not.toHaveBeenCalled()
    const [donors] = callsMatching(DONOR_READ)
    expect(donors!.params).toEqual([USER, CAL, 'detached', DESELECTED_ETAG, COPY.iCalUID])
    expect(donors!.params.join(' ')).not.toContain('uid-0@example.test')
    const planned = vi.mocked(planSync).mock.calls[0]![0]
    expect(planned.donors).toEqual([])
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ moved: 0, adoptLookups: 0, adoptionList: true }),
      'Google calendar synced',
    )
  })

  it('never reads the page on a calendar with no token: it lists in full anyway', async () => {
    play({ claimed: { ...LATER_RUN, syncToken: null }, adoptable: tied(MAX_ADOPTIONS_PER_RUN) })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(ADOPT_READ)).toEqual([])
    expect(stored('adopt_cursor_link_id')).toBe(NIL)
  })

  it('keeps the page cursor on a full list when it ties the bound and passes its lowest id', async () => {
    const rows = tied(MAX_ADOPTIONS_PER_RUN).map(([id, uid]) => [id, uid, SETTLED_EDGE])
    play({ claimed: WITH_CURSOR, adoptable: rows })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents.mock.calls).toEqual([
      [USER, { calendarId: CAL, syncToken: null, now: NOW }],
    ])
    expect(stored('adopt_cursor_released_at')).toBe(SETTLED_EDGE)
    expect(stored('adopt_cursor_link_id')).toBe(linkId(MAX_ADOPTIONS_PER_RUN - 1))
  })

  it('looks up a release newer than the margin, but the cursor stops before it', async () => {
    const recent = new Date(NOW.getTime() - ADOPT_SETTLE_MS + 1).toISOString()
    const edge = new Date(NOW.getTime() - ADOPT_SETTLE_MS).toISOString()
    play({
      adoptable: [
        [linkId(1), 'old@example.test', RELEASED],
        [linkId(2), 'edge@example.test', edge],
        [linkId(3), 'recent@example.test', recent],
      ],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(lookedUp()).toEqual(['old@example.test', 'edge@example.test', 'recent@example.test'])
    expect(stored('adopt_cursor_released_at')).toBe(edge)
    expect(stored('adopt_cursor_link_id')).toBe(linkId(2))
  })

  it.each<[string, unknown[][]]>([
    ['no release is past the cursor', []],
    [
      'every release is newer than the margin',
      [[LINK, UID, new Date(NOW.getTime() - 60_000).toISOString()]],
    ],
  ])('stores no cursor when %s', async (_, adoptable) => {
    play({ claimed: WITH_CURSOR, adoptable })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEventsByUid).toHaveBeenCalledTimes(adoptable.length)
    expect(stored('adopt_cursor_released_at')).toBeUndefined()
    expect(stored('adopt_cursor_link_id')).toBeUndefined()
  })

  it('a Google error on a lookup fails the run at the list stage, keeping the old token and cursor', async () => {
    play({ claimed: WITH_CURSOR, adoptable: [[LINK, UID, RELEASED]] })
    read.listGoogleEventsByUid.mockRejectedValueOnce(failure('GaxiosError'))

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'list:GaxiosError',
    })
    expect(batchCalls()).toEqual([])
  })

  describe('a lookup Google keeps refusing for one iCalUID (#744)', () => {
    const OTHER_UID = 'gym@example.test'
    const OTHER_LINK = '66666666-6666-4666-8666-ffffffffffff'
    const TWO_RELEASES = [
      [LINK, UID, RELEASED],
      [OTHER_LINK, OTHER_UID, RELEASED],
    ]
    const OTHER_COPY: GoogleEvent = { ...DENTIST, id: 'gym-b', iCalUID: OTHER_UID }
    /** A Gaxios-shaped refusal: Google's HTTP status, a body naming the uid. */
    const refusal = (status: number): Error =>
      Object.assign(failure('GaxiosError'), {
        response: { status, data: { error: { message: `no event ${UID}` } } },
      })

    beforeEach(() => {
      // clearAllMocks keeps queued once-answers: a case that stops early must not leak them.
      read.listGoogleEventsByUid.mockReset().mockResolvedValue([])
    })

    it.each([404, 400])(
      'skips a uid Google answers %i for: the run syncs, adopts the other and passes both',
      async (status) => {
        play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })
        read.listGoogleEventsByUid
          .mockRejectedValueOnce(refusal(status))
          .mockResolvedValueOnce([OTHER_COPY])

        expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({
          kind: 'synced',
          summary: { created: 1 },
        })
        expect(lookedUp()).toEqual([UID, OTHER_UID])
        expect(vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)).toEqual([
          'gym-b',
        ])
        expect(stored('sync_token')).toBe(NEW_TOKEN)
        expect(stored('adopt_cursor_link_id')).toBe(OTHER_LINK)
      },
    )

    it('skips a 404 even when no other lookup of the page succeeded', async () => {
      play({ claimed: WITH_CURSOR, adoptable: [[LINK, UID, RELEASED]] })
      read.listGoogleEventsByUid.mockRejectedValueOnce(refusal(404))

      expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })
      expect(stored('adopt_cursor_link_id')).toBe(LINK)
    })

    it.each<[string, () => void]>([
      [
        'before',
        () =>
          read.listGoogleEventsByUid
            .mockRejectedValueOnce(refusal(500))
            .mockRejectedValueOnce(refusal(503))
            .mockResolvedValueOnce([OTHER_COPY]),
      ],
      [
        'after',
        () =>
          read.listGoogleEventsByUid
            .mockResolvedValueOnce([OTHER_COPY])
            .mockRejectedValueOnce(refusal(503))
            .mockRejectedValueOnce(refusal(500)),
      ],
    ])(
      'skips a 5xx on both tries %s another lookup of the page succeeded: synced, the cursor past both',
      async (_, arrange) => {
        play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })
        arrange()

        expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({
          kind: 'synced',
          summary: { created: 1 },
        })
        expect(lookedUp()).toHaveLength(3)
        expect(stored('adopt_cursor_link_id')).toBe(OTHER_LINK)
      },
    )

    it('retries a 5xx once in the run: a retry that answers adopts the copy, nothing skipped', async () => {
      play({ claimed: WITH_CURSOR, adoptable: [[LINK, UID, RELEASED]] })
      read.listGoogleEventsByUid
        .mockRejectedValueOnce(refusal(503))
        .mockResolvedValueOnce([{ ...DENTIST, id: 'dentist-b' }])

      expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({
        kind: 'synced',
        summary: { created: 1 },
      })
      expect(lookedUp()).toEqual([UID, UID])
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ adoptLookupsSkipped: 0, adopted: 1 }),
        'Google calendar synced',
      )
    })

    it('fails the run at list when a 5xx retry answers 401: the retry is classified again', async () => {
      play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })
      read.listGoogleEventsByUid
        .mockResolvedValueOnce([OTHER_COPY])
        .mockRejectedValueOnce(refusal(500))
        .mockRejectedValueOnce(refusal(401))

      expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'failed' })
      expect(batchCalls()).toEqual([])
    })

    it('skips a uid whose 5xx retry answers 404', async () => {
      play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })
      read.listGoogleEventsByUid
        .mockRejectedValueOnce(refusal(500))
        .mockRejectedValueOnce(refusal(404))
        .mockResolvedValueOnce([OTHER_COPY])

      expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })
      expect(stored('adopt_cursor_link_id')).toBe(OTHER_LINK)
    })

    it.each<[string, unknown[][], () => void]>([
      [
        'the only lookup',
        [[LINK, UID, RELEASED]],
        () =>
          read.listGoogleEventsByUid
            .mockRejectedValueOnce(refusal(500))
            .mockRejectedValueOnce(refusal(500)),
      ],
      [
        'every lookup',
        TWO_RELEASES,
        () =>
          read.listGoogleEventsByUid
            .mockRejectedValueOnce(refusal(502))
            .mockRejectedValueOnce(refusal(500))
            .mockRejectedValueOnce(refusal(502))
            .mockRejectedValueOnce(refusal(503)),
      ],
      [
        'one lookup while the other was skipped for a 404',
        TWO_RELEASES,
        () =>
          read.listGoogleEventsByUid
            .mockRejectedValueOnce(refusal(404))
            .mockRejectedValueOnce(refusal(502))
            .mockRejectedValueOnce(refusal(500)),
      ],
    ])(
      'fails the run at list on a 5xx on %s: an outage never skips a page',
      async (_, adoptable, arrange) => {
        play({ claimed: WITH_CURSOR, adoptable })
        arrange()

        expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
          kind: 'failed',
          error: 'list:GaxiosError',
        })
        // No batch: the old token and the cursor stay as stored.
        expect(batchCalls()).toEqual([])
        // The first uid's last 5xx is the one rethrown.
        expect(logger.error).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ stage: 'list', httpStatus: 500 }),
          'Google calendar sync failed',
        )
      },
    )

    it.each([401, 403, 429, 304])(
      'fails the run at list on a %i, even when another lookup succeeded',
      async (status) => {
        play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })
        read.listGoogleEventsByUid
          .mockResolvedValueOnce([OTHER_COPY])
          .mockRejectedValueOnce(refusal(status))

        expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
          kind: 'failed',
          error: 'list:GaxiosError',
        })
        expect(batchCalls()).toEqual([])
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ stage: 'list', httpStatus: status }),
          'Google calendar sync failed',
        )
      },
    )

    it('fails the run at list on an error with no status (network, token refresh), even after a success', async () => {
      play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })
      read.listGoogleEventsByUid
        .mockResolvedValueOnce([OTHER_COPY])
        .mockRejectedValueOnce(failure('FetchError'))

      expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
        kind: 'failed',
        error: 'list:FetchError',
      })
      expect(batchCalls()).toEqual([])
    })

    it.each([400, 404, 503])(
      'fails the run at list on a token-refresh failure (cause status %i), never skipping the uid (#753)',
      async (status) => {
        play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })
        read.listGoogleEventsByUid
          .mockResolvedValueOnce([OTHER_COPY])
          .mockRejectedValue(new GoogleTokenRefreshError(refusal(status)))

        expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
          kind: 'failed',
          error: 'list:GoogleTokenRefreshError',
        })
        expect(batchCalls()).toEqual([])
        // Not retried as an outage: one attempt per lookup.
        expect(read.listGoogleEventsByUid).toHaveBeenCalledTimes(2)
      },
    )

    it('logs the count of skipped lookups only: never the uid, the calendar or the error body', async () => {
      play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })
      read.listGoogleEventsByUid
        .mockRejectedValueOnce(refusal(404))
        .mockResolvedValueOnce([OTHER_COPY])

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ adoptLookups: 2, adoptLookupsSkipped: 1, adopted: 1 }),
        'Google calendar synced',
      )
      for (const secret of [UID, OTHER_UID, CAL, 'no event', 'must never be stored']) {
        expect(logged()).not.toContain(secret)
      }
    })

    it('treats only the meetings Google answered for as listed whole, never a skipped one (#756)', async () => {
      play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })
      read.listGoogleEventsByUid
        .mockRejectedValueOnce(refusal(404))
        .mockResolvedValueOnce([OTHER_COPY])

      await syncGoogleCalendar(USER, CAL, NOW)

      // A refused lookup listed nothing, so an unlisted child of it proves nothing.
      expect(vi.mocked(planSync).mock.calls[0]![0].wholeUids).toEqual(new Set([OTHER_UID]))
    })

    it('logs zero skipped lookups when every lookup answered', async () => {
      play({ claimed: WITH_CURSOR, adoptable: TWO_RELEASES })

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ adoptLookups: 2, adoptLookupsSkipped: 0 }),
        'Google calendar synced',
      )
    })
  })

  it('logs counts only: never the calendar id or an iCalUID', async () => {
    play({ adoptable: [[LINK, UID, RELEASED]] })
    read.listGoogleEventsByUid.mockResolvedValueOnce([COPY])

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ items: 0, adoptLookups: 1, adopted: 1, copies: 0 }),
      'Google calendar synced',
    )
    expect(logged()).not.toContain(UID)
    expect(logged()).not.toContain(CAL)
  })

  describe('a link released before its iCalUID was backfilled (#740)', () => {
    const GOOGLE_ID = 'moved-away-0001'
    const NO_UID_RELEASE = [LINK, null, RELEASED, GOOGLE_ID]
    /** The same Google id in this calendar, as `events.get` answers it. */
    const HELD: GoogleEvent = { ...DENTIST, id: GOOGLE_ID, iCalUID: UID }
    const fetched = (): unknown[] => read.getGoogleEvent.mock.calls.map(([, args]) => args)
    const refusal = (status: number): Error =>
      Object.assign(failure('GaxiosError'), { response: { status } })

    it('reads it by its Google id here, then lists its meeting whole by the iCalUID it has now', async () => {
      play({ claimed: WITH_CURSOR, adoptable: [NO_UID_RELEASE] })
      read.getGoogleEvent.mockResolvedValueOnce(HELD)
      read.listGoogleEventsByUid.mockResolvedValueOnce([HELD])

      expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({
        kind: 'synced',
        summary: { created: 1 },
      })
      expect(fetched()).toEqual([{ calendarId: CAL, eventId: GOOGLE_ID }])
      expect(lookedUp()).toEqual([UID])
      expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({
        wholeUids: new Set([UID]),
      })
      expect(vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)).toEqual([
        GOOGLE_ID,
      ])
      expect(stored('adopt_cursor_link_id')).toBe(LINK)
    })

    it('reads each Google id once, and lists a meeting the page names by iCalUID too once', async () => {
      play({
        claimed: WITH_CURSOR,
        adoptable: [
          NO_UID_RELEASE,
          [linkId(1), null, RELEASED, GOOGLE_ID],
          [linkId(2), UID, RELEASED],
        ],
      })
      read.getGoogleEvent.mockResolvedValueOnce(HELD)

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(fetched()).toHaveLength(1)
      expect(lookedUp()).toEqual([UID])
    })

    it('takes an item Google still sends no iCalUID as it is, never listed whole', async () => {
      play({ claimed: WITH_CURSOR, adoptable: [NO_UID_RELEASE] })
      read.getGoogleEvent.mockResolvedValueOnce({ ...HELD, iCalUID: undefined })

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(lookedUp()).toEqual([])
      expect(vi.mocked(planSync).mock.calls[0]![0]).toMatchObject({ wholeUids: new Set() })
      expect(vi.mocked(planSync).mock.calls[0]![0].items.map((item) => item.id)).toEqual([
        GOOGLE_ID,
      ])
    })

    it.each<[string, GoogleEvent | null]>([
      ['the calendar holds no such item', null],
      ['the item is cancelled here', { id: GOOGLE_ID, status: 'cancelled', iCalUID: UID }],
    ])('adopts nothing when %s, and the cursor passes it', async (_, answer) => {
      play({ claimed: WITH_CURSOR, adoptable: [NO_UID_RELEASE] })
      read.getGoogleEvent.mockResolvedValueOnce(answer)

      expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })
      expect(lookedUp()).toEqual([])
      expect(vi.mocked(planSync).mock.calls[0]![0].items).toEqual([])
      expect(stored('adopt_cursor_link_id')).toBe(LINK)
    })

    it('skips an id Google refuses on its own (#744), and fails the run on auth', async () => {
      play({ claimed: WITH_CURSOR, adoptable: [NO_UID_RELEASE] })
      read.getGoogleEvent.mockRejectedValueOnce(refusal(400))
      expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })
      expect(stored('adopt_cursor_link_id')).toBe(LINK)
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ adoptIdLookups: 1, adoptLookupsSkipped: 1 }),
        'Google calendar synced',
      )

      proxy.calls.length = 0
      play({ claimed: WITH_CURSOR, adoptable: [NO_UID_RELEASE] })
      read.getGoogleEvent.mockRejectedValueOnce(refusal(401))
      expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
        kind: 'failed',
        error: 'list:GaxiosError',
      })
      expect(batchCalls()).toEqual([])
    })

    it('fails the run when every try of its only lookup meets an outage', async () => {
      play({ claimed: WITH_CURSOR, adoptable: [NO_UID_RELEASE] })
      read.getGoogleEvent.mockRejectedValueOnce(refusal(503)).mockRejectedValueOnce(refusal(500))

      expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'failed' })
      expect(read.getGoogleEvent).toHaveBeenCalledTimes(2)
    })

    it('counts its ids toward the cap: a full page lists in full instead', async () => {
      play({
        adoptable: [...tied(MAX_ADOPTIONS_PER_RUN - 1), [linkId(900), null, RELEASED, GOOGLE_ID]],
      })

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(read.getGoogleEvent).not.toHaveBeenCalled()
      expect(read.listGoogleEvents.mock.calls).toEqual([
        [USER, { calendarId: CAL, syncToken: null, now: NOW }],
      ])
    })

    it('logs counts only: never the Google id', async () => {
      play({ adoptable: [NO_UID_RELEASE] })
      read.getGoogleEvent.mockResolvedValueOnce(HELD)

      await syncGoogleCalendar(USER, CAL, NOW)

      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ adoptLookups: 0, adoptIdLookups: 1 }),
        'Google calendar synced',
      )
      expect(logged()).not.toContain(GOOGLE_ID)
      expect(logged()).not.toContain(UID)
    })
  })
})

describe('the batch', () => {
  // The series the plan updates, as the run read it: the update compares its
  // rule against this read (#401 m5).
  beforeEach(() => {
    play({ series: [seriesColumns({ dayVariants: [] })] })
  })

  /** The version and the rule as read, after the owner and `fixed = false`: a rebuilt series' UPDATE's WHERE (#401 m5). */
  const SERIES_AS_READ =
    'where ("event_series"."id" = ? and "event_series"."user_id" = ? and "event_series"."fixed" = ?' +
    ` and date_trunc('milliseconds', "event_series"."updated_at") = ?` +
    ' and ("event_series"."freq" = ? and "event_series"."weekdays" is null' +
    ' and "event_series"."day_of_month" is null and "event_series"."nth_ordinal" is null' +
    ' and "event_series"."nth_weekday" is null and "event_series"."month" is null' +
    ' and "event_series"."start_minutes" = ? and "event_series"."duration_min" = ?' +
    ' and "event_series"."time_zone" is null and "event_series"."until" is null' +
    ' and "event_series"."day_variants" = ? and "event_series"."slots" = ?))'
  /** The batch's last statement: each updated series still standing was written by it (#401 m5). */
  const SERIES_HELD =
    'select ln(("event_series".xmin = pg_current_xact_id()::xid)::int) from "event_series"' +
    ' where ("event_series"."user_id" = ? and "event_series"."id" in (?))'

  /** A plan with one of every write, and event rows past one INSERT's chunk. */
  function everyWrite(): SyncPlan {
    const event = {
      userId: USER,
      title: 'Imported',
      startAt: new Date('2026-01-06T10:00:00.000Z'),
      endAt: new Date('2026-01-06T10:30:00.000Z'),
    }
    return {
      seriesInserts: [
        {
          id: SERIES,
          userId: USER,
          title: 'Gym',
          freq: 'daily',
          startMinutes: 540,
          durationMin: 30,
        } as SyncPlan['seriesInserts'][number],
      ],
      seriesUpdates: [{ id: SERIES, fields: { title: 'Gym 2' } }],
      seriesClears: [SERIES],
      seriesEnds: [ENDED_SERIES],
      eventDeletes: [EVENT],
      eventInserts: Array.from({ length: MANY_EVENTS }, () => event),
      eventUpdates: [
        { id: EVENT, fields: { ...event, description: null, location: null, allDay: false } },
      ],
      links: [
        {
          googleEventId: 'dentist',
          kind: 'event',
          state: 'active',
          eventId: EVENT,
          seriesId: null,
          recurringEventId: null,
          originalStartAt: null,
          etag: '"e"',
          exdates: [],
          expandedThrough: null,
          icalUid: 'dentist@example.test',
        },
      ],
      linkDeletes: [],
      linkDrops: [],
      refills: [],
      uidFills: [{ googleEventId: 'gym', icalUid: 'gym@example.test' }],
      adoptions: [],
      instanceRetags: [],
      moves: [],
      generations: [],
      summary: EMPTY_SUMMARY,
      unknownKinds: 0,
      fallbackReasons: {},
    }
  }

  // #771, #876: neither an end nor a rebuild's clear deletes a row a check-in
  // names. An end detaches it right after, as a one-off; a clear keeps it in the series.
  it('an end alone keeps every row a check-in names, then detaches it from the series', async () => {
    vi.mocked(planSync).mockReturnValueOnce({ ...everyWrite(), seriesClears: [] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(shape(batchCalls()[3]!.sql)).toContain(
      'where ("events"."user_id" = ? and "events"."series_id" in (?)' +
        ' and not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")',
    )
    expect(shape(batchCalls()[4]!.sql)).toMatch(/^update "events" set "series_id" = \?/)
  })

  it('a rebuild’s clear alone keeps every row a check-in names, and detaches none', async () => {
    vi.mocked(planSync).mockReturnValueOnce({ ...everyWrite(), seriesEnds: [] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(shape(batchCalls()[3]!.sql)).toContain(
      'where ("events"."user_id" = ? and "events"."series_id" in (?)' +
        ' and not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")',
    )
    expect(callsMatching(/^update "events" set "series_id" = /)).toEqual([])
  })

  it('a rebuild’s clear spares the row whose reminder may have gone out, and rewrites it', async () => {
    const REMINDED = '33333333-3333-4333-8333-333333333333'
    const START = '2026-01-06T10:00:00.000Z'
    const base = everyWrite()
    const planned = {
      ...base.eventInserts[0]!,
      seriesId: SERIES,
      startAt: new Date(NOW.getTime() + 5 * 60_000),
      remindMinutesBefore: 10,
    }
    const single = { ...base.eventInserts[0]!, startAt: new Date(START) }
    vi.mocked(planSync).mockReturnValueOnce({ ...base, eventInserts: [planned, single] })
    const answer = proxy.respond
    proxy.respond = (call) =>
      call.sql.includes('order by "events"."reminder_sent_at"')
        ? [[REMINDED, SERIES, planned.startAt.toISOString(), 10, 0]]
        : answer(call)

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    const [clear, rewrite] = batchCalls().slice(3, 5)
    expect(shape(clear!.sql)).toMatch(
      /^delete from "events" .* and "events"\."id" not in \(\?\)\)$/,
    )
    expect(clear!.params).toContain(REMINDED)
    expect(shape(rewrite!.sql)).toMatch(/^update "events" set .* where \("events"\."id" = \? and /)
    expect(shape(rewrite!.sql)).toContain(
      '"reminder_sent_at" = case when "events"."start_at" is distinct from ? then null else "events"."reminder_sent_at" end',
    )
    expect(rewrite!.params).toContain(REMINDED)
    const inserts = callsMatching(/^insert into "events"/)
    expect(inserts).toHaveLength(1)
    expect(inserts[0]!.params).toContain(START)
    expect(inserts[0]!.params).not.toContain(planned.startAt.toISOString())
  })

  it('sends no series removal when the run neither ends nor rebuilds one', async () => {
    vi.mocked(planSync).mockReturnValueOnce({ ...everyWrite(), seriesClears: [], seriesEnds: [] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(batchCalls().filter((call) => call.sql.includes('"series_id" in'))).toEqual([])
  })

  it('sends the guard, then every write in order, each scoped to the owner', async () => {
    vi.mocked(planSync).mockReturnValueOnce(everyWrite())

    await syncGoogleCalendar(USER, CAL, NOW)

    const statements = batchCalls().map((call) => shape(call.sql))
    expect(statements.map((sql) => sql.split(' where ')[0]!.split(' (')[0])).toEqual([
      'with "guard" as',
      'insert into "event_series"',
      // The stamp moves on monotonically, as every series write's does (#473).
      `update "event_series" set "title" = ?, "updated_at" = greatest(now() at time zone 'utc', "event_series"."updated_at" + interval '1 millisecond')`,
      'delete from "events"',
      'update "events" set "series_id" = ?, "updated_at" = ?',
      'delete from "events"',
      'insert into "events"',
      'insert into "events"',
      'insert into "google_event_links"',
      // After the link upserts, inserted or upserted alike, and before the update,
      // by the update's own predicate (#419).
      'update "google_event_links" set "state" = ?, "updated_at" = ?',
      expect.stringMatching(/^update "events" set /),
      expect.stringMatching(/^update "google_event_links" set "ical_uid" = case /),
      'select ln(("event_series".xmin = pg_current_xact_id()::xid)::int) from "event_series"',
      'update "google_import_calendars" set "sync_locked_until" = ?',
    ])
    // A series update writes only over the rule as the run read it, and never a
    // fixed series (#401 m5): an edit since the read keeps its rule.
    expect(statements[2]).toMatch(new RegExp(` ${escape(SERIES_AS_READ)}$`))
    expect(batchCalls()[2]!.params).toEqual([
      'Gym 2',
      SERIES,
      USER,
      false,
      new Date(STAMP).toISOString(),
      'daily',
      540,
      30,
      '[]',
      '[]',
    ])
    // Last, the commit point: a series the update missed rolls the batch back.
    expect(statements[12]).toBe(SERIES_HELD)
    expect(batchCalls()[12]!.params).toEqual([USER, SERIES])
    // The series ends and clears keep fixed, started and linked rows: strictly
    // after the batch's own instant (review m1, #421), and a row a check-in names (#771, #876).
    const unlinked =
      ' and not exists (select "id" from "google_event_links" where ("google_event_links"."user_id" = "events"."user_id" and "google_event_links"."event_id" = "events"."id")))'
    expect(statements[3]).toBe(
      'delete from "events" where ("events"."user_id" = ?' +
        ' and ("events"."series_id" in (?) or "events"."series_id" in (?))' +
        ' and not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")' +
        ` and "events"."status" = ? and ${NOT_STARTED} and "events"."fixed" = ?` +
        unlinked,
    )
    expect(batchCalls()[3]!.params.slice(0, 3)).toEqual([USER, ENDED_SERIES, SERIES])
    // Right after: an ended series' row the delete kept for its check-in alone
    // leaves the series (#876), never a rebuilt series' row, and never another person's.
    expect(statements[4]).toBe(
      'update "events" set "series_id" = ?, "updated_at" = ? where ("events"."user_id" = ?' +
        ' and "events"."series_id" in (?)' +
        ' and exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")' +
        ` and "events"."status" = ? and ${NOT_STARTED} and "events"."fixed" = ?` +
        unlinked,
    )
    expect(batchCalls()[4]!.params).toEqual([
      null,
      NOW.toISOString(),
      USER,
      ENDED_SERIES,
      'pending',
      // The run's `now`, then its claim (`LEASE` less the lease's length).
      NOW.toISOString(),
      NOW.toISOString(),
      false,
    ])
    // A retire or cancel never deletes a row edited after the run began (review 6 m4):
    // its stamp is judged against the run's own `now`, never the database's clock.
    expect(statements[5]).toBe(
      'delete from "events" where ("events"."user_id" = ? and "events"."id" in (?)' +
        ' and not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")' +
        ` and "events"."fixed" = ? and "events"."status" = ? and ${NOT_STARTED}` +
        ' and "events"."updated_at" <= ?)',
    )
    expect(batchCalls()[5]!.params).toEqual([
      USER,
      EVENT,
      false,
      'pending',
      NOW.toISOString(),
      NOW.toISOString(),
      NOW.toISOString(),
    ])
    // An update keeps a row that became fixed, started or completed after the read (M1),
    // and, as the delete does, a row edited after the run began (#777).
    expect(statements[10]).toMatch(
      new RegExp(
        escape(
          'where ("events"."id" = ? and "events"."user_id" = ? and "events"."fixed" = ?' +
            ` and "events"."status" = ? and ${NOT_STARTED}` +
            ' and "events"."updated_at" <= ?)',
        ) + '$',
      ),
    )
    expect(batchCalls()[10]!.params.slice(-3)).toEqual([
      NOW.toISOString(),
      NOW.toISOString(),
      NOW.toISOString(),
    ])
    expect(statements[8]).toContain(
      'on conflict ("user_id","calendar_id","google_event_id") do update set ',
    )
    expect(batchCalls()[8]!.params).toEqual(expect.arrayContaining([USER, CAL, 'dentist']))
    // The upsert writes the plan's state: the detach below judges the row (#419).
    expect(statements[8]).toContain('"state" = excluded.state, ')
    // A suppression's kind goes with its state, so Restore clears only a delete (#406).
    expect(statements[8]).toContain('"suppression" = excluded.suppression, ')
    // The link of a row the batch rewrites is left detached when the row is no
    // longer changeable, by the update's own predicate (#419): this calendar's
    // active links of those rows, inserted or upserted.
    expect(statements[9]).toBe(
      DETACH_REFUSED +
        '(?) and "google_event_links"."state" = ?' +
        ` and not exists (${CHANGEABLE_ROW}))`,
    )
    expect(batchCalls()[9]!.params).toEqual([
      'detached',
      NOW.toISOString(),
      USER,
      CAL,
      EVENT,
      'active',
      USER,
      false,
      'pending',
      NOW.toISOString(),
      NOW.toISOString(),
    ])
    // A stored link that is no longer active (detached by a deselect, or
    // suppressed, mid-run) keeps every column: the update applies only to active ones.
    expect(statements[8]).toMatch(/ where "google_event_links"\."state" = 'active'$/)
    // The iCalUID is written with the link, and a stored one is never cleared (#377).
    expect(batchCalls()[8]!.params).toContain('dentist@example.test')
    expect(statements[8]).toContain(
      '"ical_uid" = coalesce(excluded.ical_uid, "google_event_links"."ical_uid")',
    )
    // The backfill fills only a null iCalUID, of this calendar's links, whatever their state.
    expect(statements[11]).toBe(
      'update "google_event_links" set "ical_uid" = case "google_event_links"."google_event_id"' +
        ' when ? then ? end where (("google_event_links"."user_id" = ?' +
        ' and "google_event_links"."calendar_id" = ?)' +
        ' and "google_event_links"."ical_uid" is null' +
        ' and "google_event_links"."google_event_id" in (?))',
    )
    expect(batchCalls()[11]!.params).toEqual(['gym', 'gym@example.test', USER, CAL, 'gym'])
    // Every link is stamped with the run's own instant, so a later edit of its row shows (#733).
    expect(batchCalls()[8]!.params).toContain(NOW.toISOString())
    expect(statements[8]).not.toMatch(/, default\)/)
  })

  // #421: the batch lands up to a lease after the run's `now`, so each guard
  // judges "started" at the batch's own instant: the run's `now` carried on by
  // the time since the claim, by the database's clock. A row that started in
  // between is never rewritten or deleted.
  it('judges a started row at the batch’s own instant, not at the run’s now (#421)', async () => {
    vi.mocked(planSync).mockReturnValueOnce(everyWrite())
    const runNow = new Date(NOW.getTime() - RUN_LEAD_MS)

    await syncGoogleCalendar(USER, CAL, runNow)

    const guarded = batchCalls().filter((call) => shape(call.sql).includes(NOT_STARTED))
    // The end's DELETE and detach, the retire's DELETE, the link detach (#419)
    // and the update.
    expect(guarded).toHaveLength(5)
    for (const { params } of guarded) {
      // The run's `now`, then its claim: the lease the database answered, less its length.
      const at = params.findIndex(
        (param, i) => param === runNow.toISOString() && params[i + 1] === NOW.toISOString(),
      )
      expect(at).toBeGreaterThanOrEqual(0)
    }
    const batch = batchCalls().map((call) => shape(call.sql))
    expect(batch.join('\n')).not.toContain('"events"."start_at" > ?')
  })

  it('judges the batch instant from a shorter lease’s own claim (#421, #411)', async () => {
    vi.mocked(planSync).mockReturnValueOnce(everyWrite())
    const ROUND_LEASE_MS = 30_000

    await syncGoogleCalendar(USER, CAL, NOW, undefined, ROUND_LEASE_MS)

    const claimedAt = new Date(LEASE.getTime() - ROUND_LEASE_MS).toISOString()
    const guarded = batchCalls().filter((call) => shape(call.sql).includes(NOT_STARTED))
    // The end's DELETE and detach, the retire's DELETE, the link detach (#419) and the update.
    expect(guarded).toHaveLength(5)
    for (const { params } of guarded) {
      const at = params.findIndex(
        (param, i) => param === NOW.toISOString() && params[i + 1] === claimedAt,
      )
      expect(at).toBeGreaterThanOrEqual(0)
    }
  })

  it('deletes the links the plan drops before it writes the others (#756 RDATE)', async () => {
    vi.mocked(planSync).mockReturnValueOnce({
      ...everyWrite(),
      linkDeletes: ['weekend_20261103T140000Z'],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const statements = batchCalls().map((call) => shape(call.sql))
    // After the event delete and the detach of the links of rows it spared (#399),
    // and after the event inserts, before the upsert that may hand the row to another id.
    expect(statements[10]).toBe(
      'delete from "google_event_links" where (("google_event_links"."user_id" = ?' +
        ' and "google_event_links"."calendar_id" = ?)' +
        ' and "google_event_links"."google_event_id" in (?)' +
        ' and "google_event_links"."kind" in (?, ?)' +
        ' and "google_event_links"."state" = ?)',
    )
    expect(batchCalls()[10]!.params).toEqual([
      USER,
      CAL,
      'weekend_20261103T140000Z',
      'instance',
      'override',
      'active',
    ])
    expect(statements[11]).toMatch(/^insert into "google_event_links"/)
  })

  it('retags the deleted rows’ instance links after the drops, before the upsert (#765)', async () => {
    vi.mocked(planSync).mockReturnValueOnce({
      ...everyWrite(),
      linkDeletes: ['weekly_20260106T140000Z'],
      instanceRetags: ['weekly_20260113T140000Z'],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const statements = batchCalls().map((call) => shape(call.sql))
    expect(statements[10]).toMatch(/^delete from "google_event_links"/)
    // Only this calendar's target-less instance links the person's delete left:
    // a link Google's delete released follows Google, and an active one is the upsert's.
    expect(statements[11]).toBe(
      'update "google_event_links" set "kind" = ?, "state" = ?, "suppression" = ?, "updated_at" = ?' +
        ' where (("google_event_links"."user_id" = ?' +
        ' and "google_event_links"."calendar_id" = ?)' +
        ' and "google_event_links"."google_event_id" in (?)' +
        ' and "google_event_links"."kind" = ?' +
        ' and "google_event_links"."state" in (?, ?)' +
        ' and "google_event_links"."event_id" is null' +
        ' and "google_event_links"."released_at" is null)',
    )
    expect(batchCalls()[11]!.params).toEqual([
      'override',
      'suppressed',
      'deleted',
      NOW.toISOString(),
      USER,
      CAL,
      'weekly_20260113T140000Z',
      'instance',
      'suppressed',
      'detached',
    ])
    expect(statements[12]).toMatch(/^insert into "google_event_links"/)
  })

  it('moves adopted rows into their series after the series, before the link writes (#756)', async () => {
    const other = '44444444-4444-4444-8444-dddddddddddd'
    const otherSeries = '55555555-5555-4555-8555-eeeeeeeeeeee'
    const plan = everyWrite()
    vi.mocked(planSync).mockReturnValueOnce({
      ...plan,
      adoptions: [
        { eventId: EVENT, seriesId: SERIES },
        { eventId: MINE, seriesId: otherSeries },
        { eventId: other, seriesId: SERIES },
      ],
      eventUpdates: plan.eventUpdates.map((update) => ({ ...update, adoption: true as const })),
      linkDeletes: ['weekly_20260106T140000Z'],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const statements = batchCalls().map((call) => shape(call.sql))
    // The series rows exist first (the foreign key), the event inserts have run, and the
    // dropped links go after: the adopted row is still linked while it moves.
    expect(statements[1]).toMatch(/^insert into "event_series"/)
    expect(statements[9]).toMatch(/^insert into "events"/)
    const adopt =
      'update "events" set "series_id" = ? where ("events"."user_id" = ?' +
      ' and "events"."id" in (?, ?) and "events"."series_id" is null' +
      ' and "events"."id" in (select "event_id" from "google_event_links"' +
      ' where ("google_event_links"."user_id" = ? and "google_event_links"."calendar_id" = ?)))'
    expect(statements[10]).toBe(adopt)
    expect(batchCalls()[10]!.params).toEqual([SERIES, USER, EVENT, other, USER, CAL])
    expect(statements[11]).toBe(adopt.replace('in (?, ?)', 'in (?)'))
    expect(batchCalls()[11]!.params).toEqual([otherSeries, USER, MINE, USER, CAL])
    // The row's own stamp stays: adopting it is not an edit of it.
    expect(statements[10]).not.toContain('updated_at')
    expect(statements[12]).toMatch(/^delete from "google_event_links"/)
    expect(statements[13]).toMatch(/^insert into "google_event_links"/)
    // An adoption's update is the series' text: its link stays as the plan wrote it (#419).
    expect(statements[14]).toMatch(/^update "events" set .*"updated_at" = \?/)
    expect(callsMatching(/^update "google_event_links" set "state" = .* not exists /)).toEqual([])
  })

  /** The re-arm as the event UPDATE's SET: cleared when the start changes, else kept. */
  const REARM =
    '"reminder_sent_at" = case when "events"."start_at" is distinct from ?' +
    ' then null else "events"."reminder_sent_at" end'

  it('re-arms the reminder of a row whose start Google changes, compared with the stored start', async () => {
    const plan = everyWrite()
    vi.mocked(planSync).mockReturnValueOnce(plan)

    await syncGoogleCalendar(USER, CAL, NOW)

    const update = batchCalls()[10]!
    expect(shape(update.sql)).toMatch(/^update "events" set /)
    expect(shape(update.sql)).toContain(REARM)
    // The start it compares is the start it writes, each bound as the same instant.
    const startAt = plan.eventUpdates[0]!.fields.startAt!.getTime()
    const bound = update.params.filter((p) => new Date(String(p)).getTime() === startAt)
    expect(bound).toHaveLength(2)
  })

  it('leaves the reminder stamp out of an update that carries no start', async () => {
    vi.mocked(planSync).mockReturnValueOnce({
      ...everyWrite(),
      eventUpdates: [
        {
          id: EVENT,
          fields: { title: 'Gym 2', description: null, location: null, allDay: false },
          adoption: true,
        },
      ],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const [update] = callsMatching(/^update "events" set "title" = /)
    expect(shape(update!.sql)).not.toContain('"start_at" =')
    expect(shape(update!.sql)).not.toContain('reminder_sent_at')
  })

  // #419: the exclusion is keyed by where an update came from, never by the row:
  // an adopted row a listed child of the converting master edits in Google is
  // that child's own edit, and its link is judged as any other.
  it('detaches the link of an adopted row a child’s own edit rewrites, not an adoption’s (#419)', async () => {
    vi.mocked(planSync).mockReturnValueOnce({
      ...everyWrite(),
      adoptions: [{ eventId: EVENT, seriesId: SERIES }],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const [detach] = callsMatching(/^update "google_event_links" set "state" = /)
    expect(shape(detach!.sql)).toMatch(new RegExp('^' + escape(DETACH_REFUSED + '(?)')))
    expect(detach!.params).toContain(EVENT)
  })

  it('never writes another calendar’s token or lease (review 6 Major: no relist)', async () => {
    vi.mocked(planSync).mockReturnValueOnce(everyWrite())

    await syncGoogleCalendar(USER, CAL, NOW)

    const calendarWrites = callsMatching(/^(with "guard" as \()?update "google_import_calendars"/)
    expect(calendarWrites.length).toBeGreaterThan(0)
    for (const call of calendarWrites) {
      expect(shape(call.sql)).toContain('"google_import_calendars"."calendar_id" = ?')
      expect(shape(call.sql)).not.toContain('"calendar_id" <>')
      expect(call.params).toContain(CAL)
    }
  })

  it('writes a released link’s stamp, and a link written without one never clears it (#377)', async () => {
    const plan = everyWrite()
    const [dentist] = plan.links
    const releasedAt = new Date('2026-01-05T09:00:00.000Z')
    vi.mocked(planSync).mockReturnValueOnce({
      ...plan,
      links: [dentist!, { ...dentist!, googleEventId: 'gym', state: 'detached', releasedAt }],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const upsert = batchCalls()[8]!
    expect(shape(upsert.sql)).toMatch(/^insert into "google_event_links"/)
    expect(upsert.params).toContain(releasedAt.toISOString())
    expect(shape(upsert.sql)).toContain(
      '"released_at" = coalesce(excluded.released_at, "google_event_links"."released_at")',
    )
  })

  /** The UPDATE right after the event delete: the links of rows it spared (#399). */
  const DETACH_SPARED =
    'update "google_event_links" set "state" = ?, "updated_at" = ?' +
    ' where (("google_event_links"."user_id" = ? and "google_event_links"."calendar_id" = ?)' +
    ' and "google_event_links"."google_event_id" in '

  it('detaches, after the delete and its checks, an active link still naming a row the delete spared (#399)', async () => {
    const plan = everyWrite()
    const [dentist] = plan.links
    vi.mocked(planSync).mockReturnValueOnce({
      ...plan,
      // A Google delete: the plan deletes the row and writes its link target-less.
      links: [{ ...dentist!, state: 'suppressed', eventId: null, releasedAt: NOW }],
      linkDeletes: ['weekend_20261103T140000Z'],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const statements = batchCalls().map((call) => shape(call.sql))
    const deleted = statements.findIndex((sql) =>
      sql.startsWith('delete from "events" where ("events"."user_id" = ? and "events"."id" in'),
    )
    expect(deleted).toBeGreaterThan(0)
    // Keyed on the delete's outcome: a row it removed nulled its links (ON DELETE
    // SET NULL), so only a spared row's link (fixed, completed, started, checked in
    // or edited mid-run) still names it, and stays detached, owning it, unreleased:
    // the upsert below leaves a link no longer active alone.
    expect(statements[deleted + 2]).toBe(
      DETACH_SPARED +
        '(?, ?) and "google_event_links"."state" = ?' +
        ' and "google_event_links"."event_id" in (?))',
    )
    expect(batchCalls()[deleted + 2]!.params).toEqual([
      'detached',
      NOW.toISOString(),
      USER,
      CAL,
      'dentist',
      'weekend_20261103T140000Z',
      'active',
      EVENT,
    ])
    expect(statements[deleted + 3]).toMatch(/^insert into "events"/)
  })

  it.each<[string, (plan: SyncPlan) => Partial<SyncPlan>]>([
    ['the plan deletes no row', () => ({ eventDeletes: [] })],
    ['no link is left target-less', () => ({})],
    [
      // A kind change: the row goes and its link now names the new series.
      'the link is rewritten onto a new target',
      (plan) => ({
        links: [{ ...plan.links[0]!, kind: 'series', eventId: null, seriesId: SERIES }],
      }),
    ],
  ])('sends no spared-row detach when %s', async (_, change) => {
    const plan = everyWrite()
    vi.mocked(planSync).mockReturnValueOnce({ ...plan, ...change(plan) })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(batchCalls().filter((call) => shape(call.sql).startsWith(DETACH_SPARED))).toEqual([])
  })

  it('writes a link’s row only while it stands: a row deleted mid-run is nulled, its active link suppressed (#399)', async () => {
    const plan = everyWrite()
    const [dentist] = plan.links
    vi.mocked(planSync).mockReturnValueOnce({
      ...plan,
      eventDeletes: [],
      links: [
        dentist!,
        { ...dentist!, googleEventId: 'gym', kind: 'series', eventId: null, seriesId: SERIES },
        { ...dentist!, googleEventId: 'kept', state: 'detached', eventId: MINE },
        { ...dentist!, googleEventId: 'gone', state: 'suppressed', eventId: null },
      ],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const upsert = batchCalls().find((call) =>
      call.sql.startsWith('insert into "google_event_links"'),
    )!
    const sqlText = shape(upsert.sql)
    const row =
      '(select "events"."id" from "events" where ("events"."id" = ? and "events"."user_id" = ?))'
    const count = (part: string): number => sqlText.split(part).length - 1
    // The active link naming a row: its id, and its state judged on that row.
    expect(count(`case when ${row} is null then 'suppressed' else 'active' end`)).toBe(1)
    // A row gone by the batch is the person's delete: Restore brings it back (#406).
    expect(count(`case when ${row} is null then 'deleted' end`)).toBe(1)
    // The dentist's id, state and suppression kind, and the detached link's id.
    expect(count(row)).toBe(4)
    expect(upsert.params.filter((param) => param === EVENT)).toHaveLength(3)
    expect(upsert.params.filter((param) => param === MINE)).toHaveLength(1)
    // A series link, and a link the plan writes no longer active, go as written.
    expect(upsert.params.filter((param) => param === SERIES)).toHaveLength(1)
    expect(upsert.params).toEqual(expect.arrayContaining(['detached', 'suppressed']))
    // The conflict update takes the guarded values, so a stored link follows too.
    expect(sqlText).toContain('"event_id" = excluded.event_id')
    expect(sqlText).toContain('"state" = excluded.state')
  })

  /** A series the run read and did not insert: the person may delete it mid-run (#399). */
  const STORED_SERIES = '66666666-6666-4666-8666-ffffffffffff'
  /** The series a row or link names, read at write time (#399). */
  const SERIES_ROW =
    '(select "event_series"."id" from "event_series"' +
    ' where ("event_series"."id" = ? and "event_series"."user_id" = ?))'
  const OCCURRENCE = '77777777-7777-4777-8777-111111111111'

  it('inserts a stored series’ rows only while it stands: a series deleted mid-run takes none (#399)', async () => {
    const plan = everyWrite()
    const row = (id: string, seriesId: string | null) => ({
      ...plan.eventInserts[0]!,
      id,
      seriesId,
    })
    const newRow = '77777777-7777-4777-8777-222222222222'
    const oneOff = '77777777-7777-4777-8777-333333333333'
    // A generated occurrence, as generation plans it: no id of its own.
    const generated = { ...plan.eventInserts[0]!, seriesId: STORED_SERIES }
    vi.mocked(planSync).mockReturnValueOnce({
      ...plan,
      eventInserts: [
        row(OCCURRENCE, STORED_SERIES),
        row(newRow, SERIES),
        row(oneOff, null),
        generated,
      ],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const statements = batchCalls().map((call) => shape(call.sql))
    const insert = statements.findIndex((sql) => sql.startsWith('insert into "events"'))
    // A stored series' row names it as it stands at write time; a series this
    // batch inserted stands, and a one-off names none.
    expect(statements[insert]!.split(SERIES_ROW)).toHaveLength(3)
    expect(batchCalls()[insert]!.params.filter((param) => param === STORED_SERIES)).toHaveLength(2)
    expect(batchCalls()[insert]!.params.filter((param) => param === SERIES)).toHaveLength(1)
    // Right after the inserts, a row whose stored series was gone is removed:
    // the batch leaves nothing of a series the person deleted, and its links find no row.
    expect(statements[insert + 1]).toBe(
      'delete from "events" where ("events"."user_id" = ? and "events"."id" in (?, ?)' +
        ' and "events"."series_id" is null)',
    )
    const [, first, given] = batchCalls()[insert + 1]!.params
    expect(first).toBe(OCCURRENCE)
    // The generated row is inserted under the id the DELETE names.
    expect(batchCalls()[insert]!.params).toContain(given)
    expect(given).toMatch(/^[0-9a-f-]{36}$/)
    expect(statements.findIndex((sql) => sql.startsWith('insert into "google_event_links"'))).toBe(
      insert + 2,
    )
  })

  it('removes no inserted row when none is of a stored series (#399)', async () => {
    vi.mocked(planSync).mockReturnValueOnce(everyWrite())

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(/"series_id" is null\)$/)).toEqual([])
    // No row reads its series at write time (the commit point reads the updated series, #401 m5).
    expect(
      batchCalls().filter((call) => call.sql.includes('(select "event_series"."id" from')),
    ).toEqual([])
  })

  it('writes a link’s stored series only while it stands: one deleted mid-run leaves it suppressed (#399)', async () => {
    const plan = everyWrite()
    const [dentist] = plan.links
    const master = { ...dentist!, kind: 'series' as const, eventId: null }
    vi.mocked(planSync).mockReturnValueOnce({
      ...plan,
      links: [
        { ...master, googleEventId: 'gym', seriesId: STORED_SERIES },
        {
          ...master,
          googleEventId: 'gym_20260113T140000Z',
          kind: 'cancelled',
          seriesId: STORED_SERIES,
        },
        { ...master, googleEventId: 'run', seriesId: SERIES },
      ],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const upsert = batchCalls().find((call) =>
      call.sql.startsWith('insert into "google_event_links"'),
    )!
    const sqlText = shape(upsert.sql)
    const count = (part: string): number => sqlText.split(part).length - 1
    // Each active link naming a stored series: its id, and its state judged on that series.
    expect(count(`case when ${SERIES_ROW} is null then 'suppressed' else 'active' end`)).toBe(2)
    expect(count(`case when ${SERIES_ROW} is null then 'deleted' end`)).toBe(2)
    expect(count(SERIES_ROW)).toBe(6)
    // A series this batch inserted goes as written.
    expect(upsert.params.filter((param) => param === SERIES)).toHaveLength(1)
    expect(sqlText).toContain('"series_id" = excluded.series_id')
  })

  /** The check right after the event delete: a kind change's retired row it spared (#399). */
  const SPARED_CHECK = /^select ln\(\(count/
  const SPARED_RETARGET =
    'select ln((count(*) = 0)::int) from "google_event_links"' +
    ' where (("google_event_links"."user_id" = ? and "google_event_links"."calendar_id" = ?)' +
    ' and "google_event_links"."google_event_id" in (?)' +
    ' and "google_event_links"."state" = ? and "google_event_links"."event_id" in (?))'

  it('rolls the batch back when a kind change’s retired row was spared mid-run (#399)', async () => {
    const plan = everyWrite()
    vi.mocked(planSync).mockReturnValueOnce({
      ...plan,
      // A kind change: the plan deletes the one-off's row and writes its link onto a series.
      links: [{ ...plan.links[0]!, kind: 'series', eventId: null, seriesId: SERIES }],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const statements = batchCalls().map((call) => shape(call.sql))
    const deleted = statements.findIndex((sql) =>
      sql.startsWith('delete from "events" where ("events"."user_id" = ? and "events"."id" in'),
    )
    // Still naming the row after the delete, the link's row was spared (fixed,
    // started, completed, checked in or edited since the read): the batch takes the
    // log of zero, rolls back as a lost lease, and the next run plans from the row as it is.
    expect(statements[deleted + 1]).toBe(SPARED_RETARGET)
    expect(batchCalls()[deleted + 1]!.params).toEqual([USER, CAL, 'dentist', 'active', EVENT])
  })

  it('checks for a dropped RDATE’s spared row right after the delete, before its link is detached (cybond-specs#1116)', async () => {
    const plan = everyWrite()
    vi.mocked(planSync).mockReturnValueOnce({
      ...plan,
      linkDeletes: ['weekend_20261103T140000Z'],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const statements = batchCalls().map((call) => shape(call.sql))
    const deleted = statements.findIndex((sql) =>
      sql.startsWith('delete from "events" where ("events"."user_id" = ? and "events"."id" in'),
    )
    // Before the spared rows' links are detached, or it would never see one. Only
    // an RDATE's own link: a dropped instance or exception keeps its spared row.
    expect(statements[deleted + 1]).toBe(
      SPARED_RETARGET.replace(/\)$/, ' and "google_event_links"."etag" = ?)'),
    )
    expect(batchCalls()[deleted + 1]!.params).toEqual([
      USER,
      CAL,
      'weekend_20261103T140000Z',
      'active',
      EVENT,
      'rdate',
    ])
    expect(statements[deleted + 2]).toMatch(/^update "google_event_links" set "state" = \?/)
  })

  // #407 round 4: the lease guard, in front of every write, passed, so the
  // batch ran within the lease; only that guard's division by zero can be read as
  // LeaseExpired. A spared row's own SQLSTATE always ends as a lost lease.
  it('never records LeaseExpired for a kind change’s spared row, even once its lease has run out', async () => {
    const plan = everyWrite()
    vi.mocked(planSync).mockReturnValueOnce({ ...plan, links: retargeted(plan) })
    play({
      series: [seriesColumns({ dayVariants: [] })],
      fail: {
        on: SPARED_CHECK,
        error: Object.assign(new Error('cannot take logarithm of zero'), {
          name: 'NeonDbError',
          code: '2201E',
        }),
      },
      leaseExpired: true,
    })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({ kind: 'lost-lease' })
    expect(callsMatching(SPARED_CHECK)).toHaveLength(1)
    expect(callsMatching(/^update "google_import_calendars" set "last_error"/)).toEqual([])
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      { userId: USER },
      'Google calendar sync lost its lease',
    )
  })

  it.each<[string, (plan: SyncPlan) => Partial<SyncPlan>]>([
    ['the plan deletes no row', (plan) => ({ eventDeletes: [], links: retargeted(plan) })],
    ['no row goes with a dropped link', () => ({ eventDeletes: [], linkDeletes: ['weekend_1'] })],
    ['the active link names the deleted row', () => ({})],
    [
      'the link is written target-less',
      (plan) => ({ links: [{ ...plan.links[0]!, state: 'suppressed', eventId: null }] }),
    ],
  ])('sends no retired-row check when %s', async (_, change) => {
    const plan = everyWrite()
    vi.mocked(planSync).mockReturnValueOnce({ ...plan, ...change(plan) })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(SPARED_CHECK)).toEqual([])
  })

  // #401 m5: the run plans a series' rows from the series as it read it. A rule
  // edit or a save that fixed it since makes the update miss, and the commit
  // point takes the log of zero: nothing applies, and the next run reads the edit.
  it('rolls back as a lost lease when a series edited since the read kept its update out', async () => {
    vi.mocked(planSync).mockReturnValueOnce(everyWrite())
    play({
      series: [seriesColumns({ dayVariants: [] })],
      fail: {
        on: /^select ln\(\("event_series"\.xmin /,
        error: Object.assign(new Error('cannot take logarithm of zero'), {
          name: 'NeonDbError',
          code: '2201E',
        }),
      },
      leaseExpired: true,
    })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({ kind: 'lost-lease' })
    expect(callsMatching(/^update "google_import_calendars" set "last_error"/)).toEqual([])
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      { userId: USER },
      'Google calendar sync lost its lease',
    )
  })

  it('compares an ended series against its rule as read, its until included', async () => {
    vi.mocked(planSync).mockReturnValueOnce({
      ...everyWrite(),
      seriesUpdates: [{ id: SERIES, fields: { until: NOW } }],
    })
    play({
      series: [seriesColumns({ dayVariants: [{ weekday: 1, startMinutes: 600 }], until: MARK })],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const [update] = callsMatching(/^update "event_series"/)
    expect(shape(update!.sql)).toContain(
      ' and "event_series"."until" = ? and "event_series"."day_variants" = ? and "event_series"."slots" = ?))',
    )
    expect(update!.params.slice(-3)).toEqual([
      MARK.toISOString(),
      JSON.stringify([{ weekday: 1, startMinutes: 600 }]),
      '[]',
    ])
  })

  it('sends no series commit point when the plan updates no series', async () => {
    vi.mocked(planSync).mockReturnValueOnce({ ...everyWrite(), seriesUpdates: [] })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(/^select ln\(\("event_series"\.xmin /)).toEqual([])
  })

  /** `everyWrite`, its series one the run rebuilds. */
  function rebuilding(): SyncPlan {
    const series = {
      ...everyWrite().seriesInserts[0],
      timeZone: 'UTC',
      startsAt: new Date('2026-01-01T09:00:00.000Z'),
      until: null,
      dayVariants: [],
      slots: [],
    } as unknown as SyncPlan['generations'][number]['series']
    return {
      ...everyWrite(),
      generations: [
        {
          series,
          window: { from: NOW, to: MARK },
          skipStartAtMs: new Set(),
          keptStartAtMs: new Set(),
          rebuild: true,
          floors: new Map(),
          storedTimeZone: 'UTC',
          newZoneFloors: new Map(),
          floorRows: [],
          offRuleKept: [],
        },
      ],
    }
  }

  it('compares a rebuilt series against the version read too, an ended one by its rule alone', async () => {
    const version = ` and date_trunc('milliseconds', "event_series"."updated_at") = ?`
    vi.mocked(planSync).mockReturnValueOnce(everyWrite())
    play({ series: [seriesColumns()] })
    await syncGoogleCalendar(USER, CAL, NOW)
    const [rebuilt] = callsMatching(/^update "event_series"/)
    expect(shape(rebuilt!.sql)).toContain(version)
    expect(rebuilt!.params).toContain(new Date(STAMP).toISOString())

    proxy.calls = []
    vi.mocked(planSync).mockReturnValueOnce({
      ...everyWrite(),
      seriesUpdates: [{ id: SERIES, fields: { until: NOW } }],
      seriesClears: [],
    })
    await syncGoogleCalendar(USER, CAL, NOW)
    const [ended] = callsMatching(/^update "event_series"/)
    expect(shape(ended!.sql)).not.toContain('date_trunc')
  })

  it('reads the sharing choices once, of the series it rebuilds, and no stored row without one', async () => {
    vi.mocked(sharingChoicesOf).mockClear()
    vi.mocked(storedSessionsOf).mockClear()
    vi.mocked(planSync).mockReturnValueOnce(rebuilding())
    vi.mocked(planSeriesGeneration).mockResolvedValueOnce({ rows: [], generatedThrough: MARK })
    play({ series: [seriesColumns()] })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    expect(sharingChoicesOf).toHaveBeenCalledOnce()
    expect(callsMatching(/^select .*"held_dates".* from /)).toHaveLength(1)
    expect(vi.mocked(storedSessionsOf).mock.calls[0]![1]).toEqual([])
    expect(callsMatching(/^update .* set "held_dates" = /)).toEqual([])
  })

  it('reads no sharing choice when it rebuilds no series', async () => {
    vi.mocked(planSync).mockReturnValueOnce(everyWrite())

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(/"held_dates"/)).toEqual([])
  })

  it.each([
    ['one a choice holds counts for a new day', '2026-01-12T09:00:00.000Z', 'private'],
    ['one no choice holds does not', '2026-01-19T09:00:00.000Z', 'public'],
  ])('reads which stored sessions a choice holds: %s', async (_name, chosenAt, level) => {
    const stood = new Date('2026-01-12T09:00:00.000Z')
    const fresh = new Date('2026-02-02T09:00:00.000Z')
    const choice: ReadSharingChoice = {
      id: 'c1',
      seriesId: SERIES,
      version: '7',
      originalStartAt: new Date(chosenAt),
      timeZone: 'UTC',
      seriesSlot: 0,
      onRule: true,
      visibility: 'private',
      locationHidden: false,
      descriptionHidden: false,
      hiddenBlockIds: [],
      heldDates: [],
    }
    const hidden = { visibility: 'private', locationVisible: false, descriptionVisible: false }
    vi.mocked(sharingChoicesOf).mockResolvedValueOnce(new Map([[SERIES, [choice]]]))
    vi.mocked(storedSessionsOf).mockResolvedValueOnce(
      new Map([
        [
          SERIES,
          [
            {
              eventId: EVENT,
              originalStartAt: stood,
              seriesSlot: 0,
              level: { ...hidden, visibility: 'private' as const, sharedBlockIds: [] },
            },
          ],
        ],
      ]),
    )
    const plan = rebuilding()
    const day = '2026-01-12'
    const floorRow = {
      eventId: EVENT,
      floor: { ...hidden, visibility: 'private' as const, sharedBlockIds: new Set<string>() },
      storedKey: day,
      newZoneKey: day,
      places: [stood.getTime()],
    }
    vi.mocked(planSync).mockReturnValueOnce({
      ...plan,
      generations: [{ ...plan.generations[0]!, floorRows: [floorRow] }],
    })
    const row = {
      userId: USER,
      seriesId: SERIES,
      seriesSlot: 0,
      title: 'Fresh',
      startAt: fresh,
      endAt: fresh,
      visibility: 'public' as const,
      details: [],
    }
    vi.mocked(planSeriesGeneration).mockResolvedValueOnce({ rows: [row], generatedThrough: MARK })
    play({ series: [seriesColumns({ startsAt: '2026-01-01 09:00:00+00', dayVariants: [] })] })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    const inserts = batchCalls().filter((call) => call.sql.startsWith('insert into "events"'))
    const written = inserts.find((call) => call.params.includes('Fresh'))!
    expect(written.params).toContain(level)
  })

  it('stores the dates a choice settled on in its own batch, before the commit point', async () => {
    const startAt = new Date('2026-01-12T09:00:00.000Z')
    const hidden: ReadSharingChoice = {
      id: 'c1',
      seriesId: SERIES,
      version: '7',
      originalStartAt: startAt,
      timeZone: 'UTC',
      seriesSlot: 0,
      onRule: true,
      visibility: 'private',
      locationHidden: false,
      descriptionHidden: false,
      hiddenBlockIds: [],
      heldDates: [{ startAt: startAt.toISOString(), timeZone: 'UTC', base: null }],
    }
    vi.mocked(sharingChoicesOf).mockResolvedValueOnce(new Map([[SERIES, [hidden]]]))
    vi.mocked(planSync).mockReturnValueOnce(rebuilding())
    const row = {
      userId: USER,
      seriesId: SERIES,
      seriesSlot: 0,
      title: 'Gym',
      startAt,
      endAt: startAt,
      visibility: 'public' as const,
      details: [],
    }
    vi.mocked(planSeriesGeneration).mockResolvedValueOnce({ rows: [row], generatedThrough: MARK })
    play({ series: [seriesColumns({ startsAt: '2026-01-01 09:00:00+00', dayVariants: [] })] })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    const statements = batchCalls().map((call) => shape(call.sql))
    const stored = statements.findIndex((sql) => sql.includes(' set "held_dates" = '))
    const commit = statements.findIndex((sql) => sql.startsWith('select ln(("event_series".xmin'))
    expect(stored).toBeGreaterThan(-1)
    expect(commit).toBeGreaterThan(stored)
    expect(batchCalls()[stored]!.params).toContain(
      JSON.stringify([
        {
          id: 'c1',
          seriesId: SERIES,
          version: '7',
          heldDates: [
            {
              startAt: startAt.toISOString(),
              timeZone: 'UTC',
              base: {
                visibility: 'public',
                locationVisible: false,
                descriptionVisible: false,
                sharedBlockIds: [],
              },
            },
          ],
        },
      ]),
    )
  })

  // Every series the plan updates is one it read: an update with no read rule
  // to compare is a plan bug, and the run fails before any write.
  it('fails at the write stage, writing nothing, for a series update it never read', async () => {
    vi.mocked(planSync).mockReturnValueOnce(everyWrite())
    play({})

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'write:Error',
    })
    expect(batchCalls()).toEqual([])
  })

  /** The plan's one link, rewritten onto a new series. */
  function retargeted(plan: SyncPlan): SyncPlan['links'] {
    return [{ ...plan.links[0]!, kind: 'series', eventId: null, seriesId: SERIES }]
  }
})

/** A literal for a RegExp. */
function escape(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

describe('calendarListOnce (#681 m2)', () => {
  it('reads nothing until it is called', () => {
    calendarListOnce(USER)

    expect(read.listGoogleCalendars).not.toHaveBeenCalled()
  })

  it("reads the person's calendarList once, however many calendars ask", async () => {
    const entries = [{ id: CAL, backgroundColor: '#d50000' }]
    read.listGoogleCalendars.mockResolvedValueOnce(entries)
    const reader = calendarListOnce(USER)

    expect(await reader()).toBe(entries)
    expect(await reader()).toBe(entries)
    expect(read.listGoogleCalendars).toHaveBeenCalledTimes(1)
    expect(read.listGoogleCalendars).toHaveBeenCalledWith(USER)
  })

  it('shares a failed read: the round does not retry it, the next round does', async () => {
    read.listGoogleCalendars.mockRejectedValueOnce(failure('GaxiosError'))
    const reader = calendarListOnce(USER)

    await expect(reader()).rejects.toThrow()
    await expect(reader()).rejects.toThrow()
    expect(read.listGoogleCalendars).toHaveBeenCalledTimes(1)
  })
})

describe('#377 a deselected calendar’s link moves here', () => {
  const UID = 'dentist@example.test'
  const FROM = 'deselected@example.test'
  const DONOR = '66666666-6666-4666-8666-ffffffffffff'
  const SERIES_DONOR = '77777777-7777-4777-8777-ffffffffffff'
  const COPY: GoogleEvent = { ...DENTIST, id: 'dentist-b', iCalUID: UID }
  /**
   * A move guard's answer once it matches no row (#407 review): `ln(count(*))`
   * of zero, a SQLSTATE of its own, so a missed move is never read as the lease
   * guard's division by zero.
   */
  const MOVE_MISSED = Object.assign(new Error('cannot take logarithm of zero'), {
    name: 'NeonDbError',
    code: '2201E',
  })
  /** The donor link as the read answers it: id, calendar, created, then the link's columns. */
  const donorRow = (
    fields: { id?: string; kind?: string; eventId?: string | null; seriesId?: string | null } = {},
  ) => [
    fields.id ?? DONOR,
    FROM,
    '2026-01-01 00:00:00',
    'dentist-a',
    fields.kind ?? 'event',
    'detached',
    fields.eventId === undefined ? EVENT : fields.eventId,
    fields.seriesId ?? null,
    null,
    null,
    DESELECTED_ETAG,
    '[]',
    null,
    UID,
  ]
  /** The deselect's release, after the sync last wrote the link (`SYNCED`). */
  const RELEASED_AT = '2026-01-03 00:00:00+00'
  /**
   * The donor's row, written by the sync with its link (`SYNCED`), or edited
   * after (#901), and its link's release stamp.
   */
  const target = (
    eventUpdatedAt: string = SYNCED[0],
    releasedAt: string = RELEASED_AT,
  ): unknown[] => [
    EVENT,
    null,
    '2026-01-07 20:30:00+00',
    '2026-01-07 21:00:00+00',
    false,
    'pending',
    false,
    false,
    eventUpdatedAt,
    SYNCED[1],
    releasedAt,
  ]
  const TARGET = target()
  const movePlayed = (scenario: Scenario = {}): void =>
    play({ donors: [donorRow()], donorTargets: [TARGET], ...scenario })

  it('reads donors owner-scoped by the sentinel, with their rows, and hands them to the plan', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    movePlayed()

    await syncGoogleCalendar(USER, CAL, NOW)

    const [donors] = callsMatching(DONOR_READ)
    expect(shape(donors!.sql)).toMatch(
      new RegExp(
        [
          ' where \\("google_event_links"\\."user_id" = \\?',
          ' and "google_event_links"\\."calendar_id" <> \\?',
          ' and "google_event_links"\\."state" = \\?',
          ' and "google_event_links"\\."etag" = \\?',
          ' and "google_event_links"\\."released_at" is not null',
          ' and "google_event_links"\\."ical_uid" in \\(\\?\\)\\)$',
        ].join(''),
      ),
    )
    expect(donors!.params).toEqual([USER, CAL, 'detached', DESELECTED_ETAG, UID])
    // Through the donor link, as `readState` reads its own: the join is on id
    // and user_id, and both stamps come back (#901).
    const [targets] = callsMatching(DONOR_TARGET_READ)
    expect(shape(targets!.sql)).toMatch(
      /^select "events"\."id", .*"events"\."fixed", exists \(.*\), "events"\."updated_at", "google_event_links"\."updated_at", "google_event_links"\."released_at", case when \(.*"etag" in \(\?, \?\)\) then "events"\."title" end, case when \(.*"etag" in \(\?, \?\)\) then "events"\."description" end, case when \(.*"etag" in \(\?, \?\)\) then "events"\."location" end from /,
    )
    expect(shape(targets!.sql)).toContain(
      'where ("google_event_links"."user_id" = ? and "google_event_links"."id" in (?))',
    )
    expect(targets!.params.slice(-2)).toEqual([USER, DONOR])
    const state = vi.mocked(planSync).mock.calls[0]![0]
    expect(state.donors).toEqual([
      expect.objectContaining({ id: DONOR, calendarId: FROM, googleEventId: 'dentist-a' }),
    ])
    expect(state.events.get(EVENT)).toMatchObject({
      id: EVENT,
      status: 'pending',
      editedSinceSync: false,
    })
  })

  it('marks a donor row the person changed after the sync last wrote its link (#901)', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    movePlayed({ donorTargets: [target('2026-01-02 09:00:00')] })

    await syncGoogleCalendar(USER, CAL, NOW)

    const state = vi.mocked(planSync).mock.calls[0]![0]
    expect(state.events.get(EVENT)).toMatchObject({ id: EVENT, editedSinceSync: true })
    // The row stays as the person left it: its link moves here, active (#901).
    expect(callsMatching(/^update "events"/)).toEqual([])
    expect(callsMatching(MOVE)).toHaveLength(1)
  })

  it('marks a legacy donor row edited: an older deselect stamped its link with the release (#901)', async () => {
    // Before #901 a deselect stamped `updated_at` with `released_at`, so the
    // row's own stamp no longer tells whether the person edited it: it is
    // kept, as the #900 stopgap kept every donor row.
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    movePlayed({ donorTargets: [target(SYNCED[0], SYNCED[1])] })

    await syncGoogleCalendar(USER, CAL, NOW)

    const state = vi.mocked(planSync).mock.calls[0]![0]
    expect(state.events.get(EVENT)).toMatchObject({ id: EVENT, editedSinceSync: true })
  })

  it('keeps a donor target’s mark when a series or slot read returns the same row (#901)', async () => {
    const GYM_LINK = ['gym', 'series', 'active', null, SERIES, null, null, '"gym"', '[]', null]
    const unmarked = target().slice(0, 7)
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([
        COPY,
        {
          id: 'gym_a',
          etag: '"gym_a"',
          status: 'confirmed',
          summary: 'Gym',
          recurringEventId: 'gym',
          originalStartTime: { dateTime: '2026-01-06T14:00:00Z' },
          start: { dateTime: '2026-01-06T15:00:00Z' },
          end: { dateTime: '2026-01-06T15:30:00Z' },
        },
      ]),
    )
    movePlayed({
      // A donor series of the meeting too (newer, so the copy takes the event
      // donor): its occurrence read returns the row as well.
      donors: [
        donorRow(),
        donorRow({ id: SERIES_DONOR, kind: 'series', eventId: null, seriesId: SERIES }),
      ],
      links: [GYM_LINK],
      series: [seriesColumns({ timeZone: 'UTC', importOffsetMin: 0 })],
      occurrences: [unmarked],
      slotRows: [unmarked],
      donorTargets: [target('2026-01-02 09:00:00')],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(SLOT_READ)).toHaveLength(1)
    expect(callsMatching(DONOR_SERIES_READ)).toHaveLength(1)
    const state = vi.mocked(planSync).mock.calls[0]![0]
    expect(state.events.get(EVENT)).toMatchObject({ id: EVENT, editedSinceSync: true })
  })

  it('moves the link in the batch after the guard and before every other write', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    movePlayed()

    await syncGoogleCalendar(USER, CAL, NOW)

    const batch = batchCalls()
    expect(batch[0]!.sql).toMatch(GUARD)
    const move = batch[1]!
    expect(shape(move.sql)).toMatch(
      new RegExp(
        [
          '^with "moved" as \\(update "google_event_links" set "calendar_id" = \\?,',
          ' "google_event_id" = \\?, "recurring_event_id" = \\?, "state" = \\?,',
          ' "released_at" = \\?, "updated_at" = \\?',
          ' where \\("google_event_links"\\."id" = \\?',
          ' and "google_event_links"\\."user_id" = \\?',
          ' and "google_event_links"\\."calendar_id" = \\?',
          ' and "google_event_links"\\."state" = \\?',
          ' and "google_event_links"\\."etag" = \\?',
          ' and "google_event_links"\\."released_at" is not null\\) returning "id"\\)',
          ' select ln\\(count\\(\\*\\)\\) from "moved"$',
        ].join(''),
      ),
    )
    expect(move.params).toEqual([
      CAL,
      'dentist-b',
      null,
      'active',
      null,
      NOW.toISOString(),
      DONOR,
      USER,
      FROM,
      'detached',
      DESELECTED_ETAG,
    ])
    // The rest lands on the moved row: the link upserted, detached if the row is
    // no longer changeable (#419), then the event rewritten.
    expect(batch.slice(2).map((call) => call.sql)).toEqual([
      expect.stringMatching(/^insert into "google_event_links"/),
      expect.stringMatching(/^update "google_event_links" set "state" = /),
      expect.stringMatching(/^update "events"/),
      // The lease release, after the batch.
      expect.stringMatching(/^update "google_import_calendars" set "sync_locked_until"/),
    ])
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ moved: 1, created: 0, updated: 1 }),
      'Google calendar synced',
    )
  })

  it('ends as a lost lease when a move misses: nothing applies, token and cursor stay', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    movePlayed({ fail: { on: MOVE, error: MOVE_MISSED } })

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(outcome).toEqual({ kind: 'lost-lease' })
    // The guard's token and cursor rolled back with the batch: the move was its last
    // statement. A missed move is another writer's, never this run's lease running
    // out, so no lease-expired write is sent: only the release follows.
    expect(batchCalls().map((call) => call.sql)).toEqual([
      expect.stringMatching(GUARD),
      expect.stringMatching(MOVE),
      expect.stringMatching(/^update "google_import_calendars" set "sync_locked_until"/),
    ])
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      { userId: USER },
      'Google calendar sync lost its lease',
    )
  })

  // #407 review: the lease guard passed, so the batch was sent within the lease;
  // a lease that has run out by the time the move misses is still no LeaseExpired.
  it('never records LeaseExpired for a missed move, even once its lease has run out', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    movePlayed({ fail: { on: MOVE, error: MOVE_MISSED }, leaseExpired: true })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({ kind: 'lost-lease' })
    expect(callsMatching(/^update "google_import_calendars" set "last_error"/)).toEqual([])
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('moves through the donor read on a full list (a first sync)', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    movePlayed({ claimed: FIRST_RUN })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(read.listGoogleEvents.mock.calls[0]![1]).toMatchObject({ syncToken: null })
    expect(callsMatching(MOVE)).toHaveLength(1)
    expect(read.listGoogleEventsByUid).not.toHaveBeenCalled()
  })

  it('reads a donor series and its occurrences of any status, so a child finds its slot', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(
      listed([{ ...DAILY_MASTER, id: 'gym-b', iCalUID: UID }]),
    )
    play({
      donors: [donorRow({ kind: 'series', eventId: null, seriesId: SERIES })],
      donorSeries: [seriesColumns()],
    })

    await syncGoogleCalendar(USER, CAL, NOW)

    const [series] = callsMatching(DONOR_SERIES_READ)
    expect(series!.params).toEqual([USER, SERIES])
    const occurrences = callsMatching(OCCURRENCE_READ)
    expect(occurrences).toHaveLength(1)
    expect(occurrences[0]!.params).toEqual(expect.arrayContaining([USER, SERIES]))
    expect(occurrences[0]!.params).not.toContain('pending')
    // The donor's occurrences carry `checkedIn` too, so a check-in's row is held (#813),
    // and their sharing, so a rebuild of the moved series loosens none.
    expect(shape(occurrences[0]!.sql)).toMatch(
      /^select "id", "series_id", "start_at", "end_at", "all_day", "status", "fixed", exists \(select "id" from "check_ins" where "check_ins"\."event_id" = "events"\."id"\), "series_slot", "visibility", "location_visible", "description_visible", "details" from "events" /,
    )
    expect(callsMatching(DONOR_TARGET_READ)).toEqual([])
    expect(vi.mocked(planSync).mock.calls[0]![0].series.get(SERIES)).toMatchObject({ id: SERIES })
    expect(callsMatching(MOVE)).toHaveLength(1)
  })

  it('reads the donors in chunks of 500 iCalUIDs, and nothing when no item carries one', async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({
      ...DENTIST,
      id: `d${i}`,
      iCalUID: `u${i}@example.test`,
    }))
    read.listGoogleEvents.mockResolvedValueOnce(listed(many))
    await syncGoogleCalendar(USER, CAL, NOW)
    expect(callsMatching(DONOR_READ).map((call) => call.params.length)).toEqual([504, 5])

    proxy.calls.length = 0
    read.listGoogleEvents.mockResolvedValueOnce(listed([DENTIST]))
    await syncGoogleCalendar(USER, CAL, NOW)
    expect(callsMatching(DONOR_READ)).toEqual([])
  })

  it('reads the donor calendars’ zones for the all-day children it may match, owner-scoped (#751)', async () => {
    const child = donorRow({ kind: 'override' })
    child[8] = 'dentist-parent'
    child[9] = '2026-01-12 15:00:00+00'
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    play({ donors: [child], donorZones: [[FROM, 'Asia/Tokyo']] })

    await syncGoogleCalendar(USER, CAL, NOW)

    const [zones] = callsMatching(DONOR_ZONE_READ)
    expect(shape(zones!.sql)).toMatch(
      /where \("google_import_calendars"\."user_id" = \? and "google_import_calendars"\."calendar_id" in \(\?\)\)$/,
    )
    expect(zones!.params).toEqual([USER, FROM])
    const state = vi.mocked(planSync).mock.calls[0]![0]
    expect(state.donors).toEqual([
      expect.objectContaining({ id: DONOR, calendarTimeZone: 'Asia/Tokyo' }),
    ])
  })

  it('reads no zones when no donor is a child with an original start (#751)', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    movePlayed()

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(callsMatching(DONOR_ZONE_READ)).toEqual([])
  })

  it('logs counts only: never the calendar id it moved from, nor an iCalUID', async () => {
    read.listGoogleEvents.mockResolvedValueOnce(listed([COPY]))
    movePlayed()

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(logged()).toContain('"moved":1')
    expect(logged()).not.toContain('example.test')
    expect(logged()).not.toContain(CAL)
  })
})

describe('a provider that lists in full on every run (cybond-specs#62)', () => {
  const FULL: Claimed = { ...LATER_RUN, syncToken: null }
  const RELEASED_AT = '2026-01-03 00:00:00+00'
  const START = '2026-01-07 20:30:00+00'
  const OTHER = oneOff(
    'other',
    { dateTime: '2026-01-08T20:30:00Z' },
    { dateTime: '2026-01-08T21:30:00Z' },
  )
  const confirmAbsent = vi.fn()

  /** The dentist's link, still followed or released by the provider's own delete. */
  function dentistLink(releasedAt: string | null = null): unknown[] {
    const held = releasedAt === null
    return [
      'dentist',
      'event',
      held ? 'active' : 'suppressed',
      held ? EVENT : null,
      null,
      null,
      null,
      '"stored"',
      [],
      null,
      'dentist@example.test',
      releasedAt,
    ]
  }
  const HELD: Pick<Scenario, 'claimed' | 'links' | 'targets'> = {
    claimed: FULL,
    links: [dentistLink()],
    targets: [[EVENT, null, START, START, false, 'pending', false, false, ...SYNCED]],
  }

  function planned(): Parameters<typeof planSync>[0] {
    return vi.mocked(planSync).mock.calls[0]![0]
  }

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@/server/google-import/reader')>(
      '@/server/google-import/reader',
    )
    confirmAbsent.mockReset().mockResolvedValue([])
    vi.mocked(readerFor).mockImplementation((userId, provider) => ({
      ...actual.readerFor(userId, provider),
      confirmAbsent,
    }))
    read.listGoogleEvents.mockResolvedValue(listed([OTHER]))
  })

  afterEach(() => {
    // Back to the real reader (`vi.fn`'s own implementation).
    vi.mocked(readerFor).mockReset()
  })

  it('asks about an item its list left out, and leaves alone one it has no answer for', async () => {
    play(HELD)

    const outcome = await syncGoogleCalendar(USER, CAL, NOW)

    expect(confirmAbsent.mock.calls).toEqual([
      [{ calendarId: CAL, now: NOW, held: [{ id: 'dentist', etag: '"stored"' }] }],
    ])
    expect(outcome).toMatchObject({ kind: 'synced', summary: { created: 1, removed: 0 } })
    expect(planned().items.map((item) => item.id)).toEqual(['other'])
    expect(planned().fullReads).toEqual({ revived: new Set(), since: new Date(ADDED_AT) })
  })

  it('retires the item the provider says is gone', async () => {
    confirmAbsent.mockResolvedValue([{ id: 'dentist', status: 'cancelled' }])
    play(HELD)

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({
      kind: 'synced',
      summary: { created: 1, removed: 1 },
    })
    expect(logged()).toContain('"confirmed":1')
  })

  it('asks nothing when the list holds every live item', async () => {
    read.listGoogleEvents.mockResolvedValue(listed([OTHER, DENTIST]))
    play(HELD)

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(confirmAbsent).not.toHaveBeenCalled()
  })

  it('tells the plan when the calendar was added', async () => {
    play({ ...HELD, claimed: { ...FULL, createdAt: '2026-01-02 00:00:00+00' } })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(planned().fullReads?.since).toEqual(new Date('2026-01-02T00:00:00.000Z'))
  })

  it('writes nothing when the provider cannot answer', async () => {
    confirmAbsent.mockRejectedValue(failure('OutlookError'))
    play(HELD)

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toEqual({
      kind: 'failed',
      error: 'list:OutlookError',
    })
    expect(batchCalls()).toEqual([])
  })

  it('starts over with an item that is back after its delete, dropping the released link first', async () => {
    read.listGoogleEvents.mockResolvedValue(listed([DENTIST]))
    play({ claimed: FULL, links: [dentistLink(RELEASED_AT)] })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({
      kind: 'synced',
      summary: { created: 1 },
    })

    expect(planned().links.has('dentist')).toBe(false)
    const statements = batchCalls().map((call) => shape(call.sql))
    const drop = statements.findIndex((sql) => sql.startsWith('delete from "google_event_links"'))
    // Only a link still as the plan read it: an exception, or one the provider released.
    expect(statements[drop]).toBe(
      'delete from "google_event_links" where (("google_event_links"."user_id" = ?' +
        ' and "google_event_links"."calendar_id" = ?)' +
        ' and "google_event_links"."google_event_id" in (?)' +
        ' and (("google_event_links"."state" = ? and "google_event_links"."kind" in (?, ?))' +
        ' or ("google_event_links"."state" <> ? and "google_event_links"."released_at" is not null' +
        ' and "google_event_links"."etag" <> ?)))',
    )
    expect(batchCalls()[drop]!.params).toEqual([
      USER,
      CAL,
      'dentist',
      'active',
      'override',
      'cancelled',
      'active',
      DESELECTED_ETAG,
    ])
    const upsert = statements.findIndex((sql) => sql.startsWith('insert into "google_event_links"'))
    expect(upsert).toBeGreaterThan(drop)
  })

  it('holds an occurrence put back with no row to replace to what is stored for its session', async () => {
    const startAt = new Date('2026-01-08T14:00:00.000Z')
    const series = {
      id: SERIES,
      title: 'Put back',
      freq: 'weekly',
      weekdays: [4],
      startMinutes: 840,
      durationMin: 30,
      startsAt: new Date('2026-01-01T14:00:00.000Z'),
      timeZone: 'UTC',
      until: null,
      dayVariants: [],
      slots: [],
    } as unknown as SyncPlan['refills'][number]['series']
    const choice: ReadSharingChoice = {
      id: 'c1',
      seriesId: SERIES,
      version: '7',
      originalStartAt: startAt,
      timeZone: 'UTC',
      seriesSlot: 0,
      onRule: true,
      visibility: 'busy',
      locationHidden: false,
      descriptionHidden: false,
      hiddenBlockIds: [],
      heldDates: [],
    }
    vi.mocked(sharingChoicesOf).mockResolvedValueOnce(new Map([[SERIES, [choice]]]))
    vi.mocked(occurrenceAt).mockReturnValueOnce([
      {
        userId: USER,
        seriesId: SERIES,
        title: 'Put back',
        visibility: 'public',
        startAt,
        endAt: new Date('2026-01-08T14:30:00.000Z'),
        details: [],
      } as GenerationPlan['rows'][number],
    ])
    const floor = {
      visibility: 'public',
      locationVisible: true,
      descriptionVisible: true,
      sharedBlockIds: new Set<string>(),
    } as const
    const actual = await vi.importActual<typeof import('@/server/google-import/plan')>(
      '@/server/google-import/plan',
    )
    vi.mocked(planSync).mockImplementationOnce((input) => ({
      ...actual.planSync(input),
      refills: [{ series, starts: [startAt], floor }],
    }))
    play({
      claimed: FULL,
      series: [seriesColumns({ startsAt: '2026-01-01 14:00:00+00', dayVariants: [] })],
    })

    expect(await syncGoogleCalendar(USER, CAL, NOW)).toMatchObject({ kind: 'synced' })

    const inserts = batchCalls().filter((call) => call.sql.startsWith('insert into "events"'))
    const written = inserts.find((call) => call.params.includes('Put back'))!
    expect(written.params).toContain('busy')
    expect(written.params).not.toContain('public')
  })

  it.each([
    ['at its series’ level when the row it replaces stood no lower', 'public'],
    ['no looser than the row it replaces', 'busy'],
  ] as const)('writes the occurrence an undone exception leaves free, %s', async (_name, level) => {
    const floor = {
      visibility: level,
      locationVisible: false,
      descriptionVisible: false,
      sharedBlockIds: new Set<string>(),
    }
    const series = { id: SERIES } as SyncPlan['refills'][number]['series']
    const starts = [new Date('2026-01-08T14:00:00.000Z')]
    const row = {
      userId: USER,
      seriesId: SERIES,
      title: 'Put back',
      visibility: 'public',
      startAt: starts[0]!,
      endAt: new Date('2026-01-08T14:30:00.000Z'),
    } as GenerationPlan['rows'][number]
    vi.mocked(occurrenceAt).mockReturnValueOnce([row])
    const actual = await vi.importActual<typeof import('@/server/google-import/plan')>(
      '@/server/google-import/plan',
    )
    vi.mocked(planSync).mockImplementationOnce((input) => ({
      ...actual.planSync(input),
      refills: [{ series, starts, floor }],
    }))
    play({ claimed: FULL })

    await syncGoogleCalendar(USER, CAL, NOW)

    expect(vi.mocked(occurrenceAt).mock.calls).toEqual([[series, starts]])
    const inserts = batchCalls().filter((call) => call.sql.startsWith('insert into "events"'))
    const written = inserts.find((call) => call.params.includes('Put back'))!
    expect(written.params).toContain(level)
  })
})
