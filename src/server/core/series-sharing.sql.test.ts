// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as SeriesKeep from '@/server/core/series-keep'

// What a session shares by hand, as the SQL a rule change and "All in series"
// send. The core runs over a real drizzle query builder on the pg-proxy
// driver, as in series.sql.test.ts; `respond` plays the database. Postgres
// proof: tests/integration/series-sharing-*.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

/** Where a batch begins in the recorded calls. */
const BATCH = vi.hoisted(() => '-- batch')

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
  /** Whether the rebuild replaces a session that shares less, or was set by hand. */
  apart: false,
}))

// Edited plans are read and carried in real Postgres
// (tests/integration/series-replaced.pg.test.ts): no queued read is spent here.
// Whether a rebuild replaces sessions that share less, or were set by hand, is asked
// in real Postgres (tests/integration/session-sharing-by-hand.pg.test.ts).
vi.mock('@/server/core/series-keep', async (original) => ({
  ...(await original<typeof SeriesKeep>()),
  anySession: async () => proxy.apart,
}))
vi.mock('@/server/core/edited-plans', () => ({
  reachingOwnPlans: async (_current: unknown, _removed: unknown, window: unknown) => window,
  carryEditedPlans: async ({ planned }: { planned: unknown }) => ({ rows: planned, held: [] }),
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: vi.fn() }))
vi.mock('@/server/google-import/skip-slots', async () => {
  const { sql } = await import('drizzle-orm')
  return {
    importedAllDaySpans: vi.fn(async () => new Map()),
    importedFixedRows: vi.fn(async () => []),
    importedSkipSlots: vi.fn(async () => new Map()),
    linkedStartsAfter: vi.fn(async () => new Set()),
    notLinked: () => sql.raw('not linked'),
    linked: () => sql.raw('linked'),
  }
})
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql: sql.replaceAll(/\$\d+/g, '?'), params }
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

import { getTableColumns, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { eventSeries } from '@/db/schema'
import { fixedSessionInTheWay, SERIES_CHANGED } from '@/lib/refusals'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { sharingOpensAsRead, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { planSeriesGeneration } from '@/server/generation'
import { zoneClock } from '@/server/zone-clock'

const USER = 'user-a'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const EVENT = '22222222-2222-4222-8222-bbbbbbbbbbbb'
const NOW = new Date('2026-01-05T09:30:00.000Z')
/** A start on a zone's clock, as sent, and the offsets and instants bound for it. */
const ON_CLOCK =
  '(("events"."start_at" at time zone \'UTC\') + (?::int[])[width_bucket("events"."start_at", ?::timestamptz[])] * interval \'1 second\')'
const clockParams = (zone: string): unknown[] =>
  new PgDialect().sqlToQuery(zoneClock(zone)(sql``)).params
const STAMP = '2026-01-01 00:00:00+00'
/** Tuesday 6 January, 22:00 in New York: Wednesday in UTC. */
const STANDING_START = '2026-01-07 03:00:00+00'
/** The same Tuesday at 18:00. */
const PLANNED_START = new Date('2026-01-06T23:00:00.000Z')
const NEXT_DAY = new Date('2026-01-07T23:00:00.000Z')

const note = (shared: boolean, id = 'n1') => ({ id, kind: 'note' as const, text: 'Towel', shared })
const SHARED = {
  visibility: 'friends',
  locationVisible: true,
  descriptionVisible: true,
  details: [note(true)],
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  proxy.calls = []
  proxy.respond = () => []
  proxy.apart = false
})

afterEach(() => {
  vi.useRealTimers()
})

function statements(): string[] {
  return proxy.calls.map(({ sql }) => sql.split(' ').slice(0, 3).join(' '))
}

describe('a rule change and the sessions it replaces', () => {
  const STORED = {
    id: SERIES,
    userId: USER,
    title: 'Gym',
    tracked: false,
    fixed: false,
    freq: 'daily',
    startMinutes: 1320,
    durationMin: 60,
    timeZone: 'America/New_York',
    dayVariants: [],
    slots: [],
    createdAt: STAMP,
    updatedAt: STAMP,
    ...SHARED,
  }
  const STANDING_ID = '33333333-3333-4333-8333-cccccccccccc'
  const FIRST_READ = 'select "id", "user_id",'
  /** The sharing chosen for its single sessions (cybond-specs#64). */
  const CHOICES_READ = 'select "id", "user_id",'
  /** The series merged into it. */
  const MERGED_READ = 'select "id", "user_id",'
  const SERIES_WRITE = 'update "event_series" set'
  const RULE_HELD = 'select 1 /'
  const REMOVED =
    '(("events"."series_id" = ? and "events"."user_id" = ? and "events"."status" = ? and "events"."start_at" > ?) and "events"."fixed" = ? and not linked and not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id"))'

  /** One `event_series` row as the driver answers it: a value per column, in column order. */
  function seriesAnswer(): unknown[][] {
    const row: Record<string, unknown> = STORED
    return [Object.keys(getTableColumns(eventSeries)).map((column) => row[column] ?? null)]
  }

  /** The stored series, and `standing` for the read of the rows the DELETE takes. */
  /** The days a save that keeps the upcoming sessions' sharing plans through. */
  const LAST_DAYS_READ = 'select coalesce('

  function answers(standing: unknown[][]) {
    return ({ sql }: Call): unknown[][] => {
      if (sql.startsWith('select "id", "start_at"')) return standing
      if (sql.startsWith(LAST_DAYS_READ)) return []
      return sql.startsWith('select 1 /') || !sql.includes('"event_series"') ? [] : seriesAnswer()
    }
  }

  function plans(...starts: (Date | undefined)[]): void {
    vi.mocked(planSeriesGeneration).mockResolvedValue({
      rows: starts.map((startAt) => ({ userId: USER, title: 'Gym', startAt })),
      generatedThrough: NEXT_DAY,
    })
  }

  const PRIVATE_ROW = [STANDING_ID, STANDING_START, 'private', true, false, [note(false)], 0]

  it('reads every row of the series near the planned days, and plans their stricter parts on their own day', async () => {
    proxy.respond = answers([PRIVATE_ROW, [STANDING_ID, null, 'private', true, true, [], 0]])
    plans(PLANNED_START, NEXT_DAY, undefined)

    expect(await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })).toHaveProperty('data')

    expect(statements()).toEqual([
      FIRST_READ,
      CHOICES_READ,
      MERGED_READ,
      'select "id", "start_at",',
      BATCH,
      SERIES_WRITE,
      RULE_HELD,
      'select 1 /',
      'delete from "events"',
      'insert into "events"',
    ])
    const merged = proxy.calls[2]!
    const read = proxy.calls[3]!
    const removal = proxy.calls[8]!
    expect(merged.sql.split(' from "event_series" where ')[1]).toBe(
      '("event_series"."user_id" = ? and "event_series"."merged_into_id" in (?))',
    )
    expect(merged.params).toEqual([USER, SERIES])
    // Whatever its status, checked in, linked or fixed: a kept row counts too.
    expect(read.sql.split(' from "events" where ')[1]).toBe(
      '("events"."series_id" in (?) and "events"."user_id" = ? and "events"."start_at" >= ? and "events"."start_at" <= ?)',
    )
    // 25 hours either side: as far apart as one date's starts get, where the clock falls back.
    expect(read.params).toEqual([
      SERIES,
      USER,
      '2026-01-05T22:00:00.000Z',
      '2026-01-09T00:00:00.000Z',
    ])
    expect(removal.sql).toBe(`delete from "events" where ${REMOVED}`)

    const inserted = proxy.calls[9]!.params
    // The one planned on the same New York day; the other two take the plan's.
    expect(inserted.filter((value) => value === 'private')).toHaveLength(1)
    expect(inserted.filter((value) => value === JSON.stringify([note(false)]))).toHaveLength(1)
  })

  it('hands a cut made by hand to every planned row of its day', async () => {
    proxy.respond = answers([[STANDING_ID, STANDING_START, 'private', true, true, [note(true)], 1]])
    const planned = (seriesSlot: number, startAt: Date) => ({
      userId: USER,
      title: `Time ${seriesSlot}`,
      startAt,
      seriesSlot,
      ...SHARED,
    })
    vi.mocked(planSeriesGeneration).mockResolvedValue({
      // The same New York day, twice.
      rows: [planned(0, new Date('2026-01-06T15:00:00.000Z')), planned(1, PLANNED_START)],
      generatedThrough: NEXT_DAY,
    } as Awaited<ReturnType<typeof planSeriesGeneration>>)

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })

    const { params } = proxy.calls.find(({ sql }) => sql.startsWith('insert into "events"'))!
    const [morning, evening] = [params.indexOf('Time 0'), params.indexOf('Time 1')]
    for (const written of [params.slice(morning, evening), params.slice(evening)]) {
      expect(written).toContain('private')
      expect(written).not.toContain('friends')
    }
    // A row moved onto the day meanwhile is held against the day, whatever its time.
    const check = proxy.calls.find(({ sql }) => sql.includes('FMYYYY-FMMM-FMDD'))!
    const days = check.params.find((value) => String(value).startsWith('{"2026-1-6"'))
    expect(Object.keys(JSON.parse(days as string) as object)).toEqual(['2026-1-6'])
  })

  it('kept as they are, reads the upcoming sessions and compares them before the DELETE', async () => {
    const UPCOMING_READ = 'select "id", "start_at", "moved_from_at"'
    const HELD = "jsonb_build_object('at', floor("
    proxy.respond = ({ sql, params }) =>
      sql.startsWith(UPCOMING_READ)
        ? [[STANDING_ID, STANDING_START, null, 0, 'private', false, true, [note(true)], true]]
        : answers([])({ sql, params })
    vi.mocked(planSeriesGeneration).mockResolvedValue({
      rows: [
        { userId: USER, title: 'Gym', startAt: PLANNED_START, ...SHARED, visibility: 'public' },
      ],
      generatedThrough: NEXT_DAY,
    } as Awaited<ReturnType<typeof planSeriesGeneration>>)
    const change = { id: SERIES, startMinutes: 1080, visibility: 'public' }

    expect(await updateSeriesFor(USER, change)).toHaveProperty('data')

    const inserted = proxy.calls.find(({ sql }) => sql.startsWith('insert into "events"'))!
    expect(inserted.params).toContain('private')
    expect(inserted.params).not.toContain('public')
    const read = proxy.calls.findIndex(({ sql }) => sql.startsWith(UPCOMING_READ))
    const checked = proxy.calls.findIndex(({ sql }) => sql.includes(HELD))
    const removed = proxy.calls.findIndex(({ sql }) => sql.startsWith('delete from "events"'))
    expect(read).toBeGreaterThan(-1)
    expect(checked).toBeGreaterThan(read)
    expect(removed).toBeGreaterThan(checked)

    // Shared too: planned as the series is now, with nothing kept to compare.
    proxy.calls = []
    await updateSeriesFor(USER, { ...change, upcomingSharing: 'share' })
    const shared = proxy.calls.find(({ sql }) => sql.startsWith('insert into "events"'))!
    expect(shared.params).toContain('public')
    expect(proxy.calls.some(({ sql }) => sql.startsWith(UPCOMING_READ))).toBe(false)
    expect(proxy.calls.some(({ sql }) => sql.includes(HELD))).toBe(false)
  })

  describe('with a sharing choice stored for one of its sessions', () => {
    const CHOICE = '44444444-4444-4444-8444-dddddddddddd'
    const VERSION = '731'
    /** The choice's own session, on a Tuesday. */
    const CHOSEN_START = '2026-01-06 15:00:00+00'
    const LEVEL = {
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: true,
      sharedBlockIds: ['n1'],
    }
    const TO_WEDNESDAY = { id: SERIES, startMinutes: 1080, freq: 'weekly', weekdays: [3] }
    const date = (startAt: string, base: unknown) => ({
      startAt,
      timeZone: 'America/New_York',
      base,
    })
    const PAST = date('2025-12-31T23:00:00.000Z', null)

    function choiceRow(level: string, locationHidden: boolean, heldDates: unknown = []) {
      return [
        ...[CHOICE, USER, SERIES, CHOSEN_START, 'America/New_York', 0, true],
        ...[level, locationHidden, false, [], heldDates, STAMP, STAMP, VERSION],
      ]
    }

    /** The choice's reads, and `answer` for the rest. */
    function withChoice(choice: unknown[], answer: (call: Call) => unknown[][]) {
      return (call: Call): unknown[][] =>
        call.sql.startsWith(CHOICES_READ) && !call.sql.includes('"event_series"')
          ? [choice]
          : answer(call)
    }

    beforeEach(() => {
      vi.mocked(planSeriesGeneration).mockResolvedValue({
        rows: [{ userId: USER, title: 'Gym', startAt: NEXT_DAY, seriesSlot: 0, ...SHARED }],
        generatedThrough: NEXT_DAY,
      } as Awaited<ReturnType<typeof planSeriesGeneration>>)
    })

    it.each([
      ['set by hand, keeps its level', true, 'friends'],
      ['nobody changed, opens with its series', false, 'public'],
    ])('a session of another day %s, choice stored or not', async (_, byHand, level) => {
      const UPCOMING_READ = 'select "id", "start_at", "moved_from_at"'
      const respond = (call: Call): unknown[][] =>
        call.sql.startsWith(UPCOMING_READ)
          ? [
              [
                STANDING_ID,
                STANDING_START,
                null,
                0,
                'friends',
                true,
                true,
                [note(true)],
                byHand,
                true,
              ],
            ]
          : answers([])(call)
      proxy.apart = true
      vi.mocked(planSeriesGeneration).mockResolvedValue({
        rows: [NEXT_DAY, new Date('2026-02-11T23:00:00.000Z')].map((startAt) => ({
          ...{ userId: USER, title: 'Gym', startAt, seriesSlot: 0 },
          ...{ ...SHARED, visibility: 'public' },
        })),
        generatedThrough: NEXT_DAY,
      } as Awaited<ReturnType<typeof planSeriesGeneration>>)
      const save = { ...TO_WEDNESDAY, visibility: 'public', upcomingSharing: 'share' }

      for (const answer of [respond, withChoice(choiceRow('public', false), respond)]) {
        proxy.calls = []
        proxy.respond = answer
        expect(await updateSeriesFor(USER, save)).toHaveProperty('data')

        const { params } = proxy.calls.find(({ sql }) => sql.startsWith('insert into "events"'))!
        const levels = params.filter((value) => value === 'friends' || value === 'public')
        // Tuesday's session goes to the Wednesday after it; the later one is new.
        expect(levels).toEqual([level, 'public'])
      }
    })

    it('holds a planned row around its date, and stores that date on the choice as read', async () => {
      proxy.respond = withChoice(choiceRow('private', false), answers([]))

      expect(await updateSeriesFor(USER, TO_WEDNESDAY)).toHaveProperty('data')

      expect(statements()).toEqual([
        FIRST_READ,
        CHOICES_READ,
        'select "events"."id", "events"."series_id",',
        MERGED_READ,
        'select "id", "start_at",',
        BATCH,
        SERIES_WRITE,
        RULE_HELD,
        'select 1 /',
        'delete from "events"',
        expect.stringMatching(/^update "\w+" set$/),
        'insert into "events"',
      ])
      const [stored, inserted] = proxy.calls.slice(-2)
      expect(stored!.sql).toMatch(
        /^update "\w+" set "held_dates" = settled\."heldDates", .*\."user_id" = \? and .*\.xmin::text = settled\.version\)$/,
      )
      const [settled, user] = stored!.params
      expect(user).toBe(USER)
      expect(JSON.parse(settled as string)).toEqual([
        {
          id: CHOICE,
          seriesId: SERIES,
          version: VERSION,
          heldDates: [PAST, date(NEXT_DAY.toISOString(), LEVEL)],
        },
      ])
      expect(inserted!.params).toContain('private')
      expect(inserted!.params).not.toContain('friends')
    })

    it('settles by what the session a row replaces shares without the choice', async () => {
      const wednesday = '2026-01-08 03:00:00+00'
      const cut = ['private', true, true, [note(true)]]
      const answer = answers([[STANDING_ID, wednesday, ...cut, 0]])
      const held = [date('2026-01-08T03:00:00.000Z', LEVEL)]
      proxy.respond = withChoice(choiceRow('private', false, held), (call) =>
        call.sql.startsWith('select "events"."id", "events"."series_id",')
          ? [[STANDING_ID, SERIES, wednesday, null, null, 0, ...cut]]
          : answer(call),
      )

      expect(await updateSeriesFor(USER, TO_WEDNESDAY)).toHaveProperty('data')

      const [stored, inserted] = proxy.calls.slice(-2)
      const [{ heldDates }] = JSON.parse(stored!.params[0] as string) as [{ heldDates: unknown }]
      expect(heldDates).toContainEqual(date(NEXT_DAY.toISOString(), LEVEL))
      expect(inserted!.params).toContain('private')
    })

    it('settles by what a session of another day it stands for shares without the choice', async () => {
      const cut = ['private', true, true, [note(true)]]
      const held = [date(new Date(STANDING_START).toISOString(), LEVEL)]
      proxy.apart = true
      proxy.respond = withChoice(choiceRow('private', false, held), (call) => {
        if (call.sql.startsWith('select "events"."id", "events"."series_id",'))
          return [[STANDING_ID, SERIES, STANDING_START, null, null, 0, ...cut]]
        if (call.sql.startsWith('select "id", "start_at", "moved_from_at"'))
          return [[STANDING_ID, STANDING_START, null, 0, ...cut, true, true]]
        return answers([])(call)
      })

      expect(await updateSeriesFor(USER, TO_WEDNESDAY)).toHaveProperty('data')

      const [stored, inserted] = proxy.calls.slice(-2)
      const [{ heldDates }] = JSON.parse(stored!.params[0] as string) as [{ heldDates: unknown }]
      // The session itself is private: what it counts as is what the choice leaves behind.
      expect(heldDates).toContainEqual(date(NEXT_DAY.toISOString(), LEVEL))
      expect(inserted!.params).toContain('private')
      expect(inserted!.params).not.toContain('friends')
    })

    it('a save that opens the choice writes its new parts and the dates it holds at once', async () => {
      const row = [STANDING_ID, SERIES, CHOSEN_START, null, 0, null, null, true]
      const shares = [true, [note(true)]]
      proxy.respond = withChoice(choiceRow('friends', true), (call) => {
        if (!call.sql.includes(' is true')) return answers([])(call)
        return [[...row, 'friends', false, ...shares, 'public', false, ...shares]]
      })

      const input = { ...TO_WEDNESDAY, visibility: 'public', upcomingSharing: 'share' }
      expect(await updateSeriesFor(USER, input)).toHaveProperty('data')

      const kept = proxy.calls
        .flatMap(({ params }) => params)
        .find((value) => typeof value === 'string' && value.includes('"locationHidden"'))
      expect(JSON.parse(kept as string)).toMatchObject([
        {
          id: CHOICE,
          visibility: null,
          locationHidden: true,
          heldDates: [PAST, date(NEXT_DAY.toISOString(), LEVEL)],
        },
      ])
    })
  })

  it.each([
    { name: 'a private row a Google link names keeps it', level: 'private', linked: true },
    { name: 'a private row no link names moves', level: 'private', linked: false },
    { name: 'a linked row that is not private moves', level: 'busy', linked: true },
  ])('a looser level than a private series: $name', async ({ level, linked }) => {
    const answer = answers([
      [STANDING_ID, STANDING_START, level, true, true, [note(true)], 0, linked],
    ])
    // The same stored series, private.
    proxy.respond = (call) =>
      answer(call).map((row) => row.map((value) => (value === 'friends' ? 'private' : value)))
    plans(PLANNED_START)

    const input = { id: SERIES, startMinutes: 1080, visibility: 'friends' }
    const saved = await updateSeriesFor(USER, { ...input, upcomingSharing: 'share' })
    expect(saved).toHaveProperty('data')

    const inserted = proxy.calls.find(({ sql }) => sql.startsWith('insert into "events"'))!
    const kept = linked && level === 'private'
    expect(inserted.params).toContain(kept ? 'private' : 'friends')
    expect(inserted.params).not.toContain(kept ? 'friends' : 'private')
  })

  it('locks the rows and compares their sharing with what was read, before the DELETE', async () => {
    proxy.respond = answers([PRIVATE_ROW])
    plans(PLANNED_START)

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })

    const { sql, params } = proxy.calls[7]!
    expect(sql).toMatch(
      /^select 1 \/ \(count\(\*\) filter \(where "changed" or "arrived"\) = 0\)::int from \(/,
    )
    // In id order, as a day check-in locks its events.
    const locked = ` where ${REMOVED} order by "events"."id" asc for update) "standing"`
    expect(sql.slice(-locked.length)).toBe(locked)
    expect(params[0]).toBe(
      JSON.stringify({
        [STANDING_ID]: {
          visibility: 'private',
          locationVisible: true,
          descriptionVisible: false,
          details: [note(false)],
        },
      }),
    )
  })

  it('sends where the rows near stood and what each planned day shares, for a row that moves there', async () => {
    const ELSEWHERE = '44444444-4444-4444-8444-dddddddddddd'
    // Sunday 11 January in New York: no day planned here.
    const away = [ELSEWHERE, '2026-01-12 03:00:00+00', 'private', false, false, [], 0]
    proxy.respond = answers([PRIVATE_ROW, away])
    plans(PLANNED_START, NEXT_DAY)

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })

    const { sql, params } = proxy.calls[7]!
    expect(sql).toContain(`to_char(${ON_CLOCK}, 'FMYYYY-FMMM-FMDD')`)
    expect(params).toEqual(expect.arrayContaining(clockParams('America/New_York')))
    // Each row by its start, on a planned day or not; only the one on a planned day is compared.
    expect(params).toContain(
      JSON.stringify({
        [STANDING_ID]: Date.parse('2026-01-07T03:00:00.000Z'),
        [ELSEWHERE]: Date.parse('2026-01-12T03:00:00.000Z'),
      }),
    )
    expect(params[0]).not.toContain(ELSEWHERE)
    // The first day as its private row left it, the second as the series is.
    expect(params).toContain(
      JSON.stringify({
        '2026-1-6': {
          stricter: [],
          locationVisible: true,
          descriptionVisible: false,
          shared: [],
        },
        '2026-1-7': {
          stricter: ['busy', 'private'],
          locationVisible: true,
          descriptionVisible: true,
          shared: ['n1'],
        },
      }),
    )
    // Read first, with no zone: what a row may lack to share less on some planned day.
    expect(sql).toContain('case when floor(')
    expect(params).toContain(
      JSON.stringify({
        stricter: ['busy', 'private'],
        locationVisible: true,
        descriptionVisible: true,
        shared: ['n1'],
      }),
    )
  })

  it('writes nothing to events when that sharing has changed since', async () => {
    const answer = answers([PRIVATE_ROW])
    proxy.respond = (call) => {
      if (call.sql.startsWith('select 1 / (count(*)')) throw new Error('division by zero')
      return answer(call)
    }
    plans(PLANNED_START)

    const result = await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(statements().slice(-1)).toEqual(['select 1 /'])
  })

  // Postgres's own answer when the check divides by zero: the save lost a race,
  // so its dialog closes and refreshes instead of being sent again (cybond-specs#58).
  it('asks for a reopen when that sharing changed since, as Postgres answers it', async () => {
    const answer = answers([PRIVATE_ROW])
    proxy.respond = (call) => {
      if (call.sql.startsWith('select 1 / (count(*)')) {
        throw Object.assign(new Error('division by zero'), { code: '22012' })
      }
      return answer(call)
    }
    plans(PLANNED_START)

    const result = await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })

    expect(result).toEqual({ error: SERIES_CHANGED })
    expect(statements().slice(-1)).toEqual(['select 1 /'])
  })

  describe('with the plan’s pairing of the stored sessions', () => {
    const DAY = '2026-1-6'
    const MORNING = new Date('2026-01-06T15:00:00.000Z')
    type Plan = Awaited<ReturnType<typeof planSeriesGeneration>>
    type Session = NonNullable<Plan['pairing']>['unpaired'][number]

    const session = (overrides: Partial<Session> = {}): Session => ({
      id: STANDING_ID,
      startAtMs: Date.parse('2026-01-07T03:00:00.000Z'),
      slot: 0,
      day: DAY,
      deletable: true,
      holdsTime: false,
      fixed: false,
      ...overrides,
    })

    /** A stricter session of time `slot`, on the planned day. */
    const stricter = (slot: number) => [
      [STANDING_ID, STANDING_START, 'private', true, true, [note(true)], slot, false],
    ]

    /** A plan of one 10:00 session titled "Gym", with `pairing`. */
    function pairs(pairing: Partial<NonNullable<Plan['pairing']>>, plan: Partial<Plan> = {}): void {
      vi.mocked(planSeriesGeneration).mockResolvedValue({
        rows: [{ userId: USER, title: 'Gym', startAt: MORNING, seriesSlot: 0, ...SHARED }],
        generatedThrough: NEXT_DAY,
        pairing: { byStart: new Map(), unpaired: [], blocking: undefined, ...pairing },
        ...plan,
      } as Plan)
    }

    async function insertedLevels(): Promise<readonly unknown[]> {
      await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })
      const { params } = proxy.calls.find(({ sql }) => sql.startsWith('insert into "events"'))!
      return params.filter((value) => value === 'private' || value === 'friends')
    }

    it('refuses the save and writes nothing while a Fixed session is in the way', async () => {
      proxy.respond = answers([])
      pairs({ blocking: session({ deletable: false, fixed: true }) })
      expect(await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })).toEqual({
        error: fixedSessionInTheWay('Tue, Jan 6, 10:00 PM'),
      })
      expect(proxy.calls.filter(({ sql }) => !sql.startsWith('select'))).toEqual([])
    })

    it.each([
      { name: 'one the rebuild removes', deletable: true },
      { name: 'one that stays, of a time removed earlier', deletable: false },
    ])('a stricter session left without a time hands it on: $name', async ({ deletable }) => {
      proxy.respond = answers(stricter(4))
      pairs({ unpaired: [session({ slot: 4, deletable })] })
      expect(await insertedLevels()).toEqual(['private'])
    })

    it('a stricter session paired with another time hands its sharing on, and by its title last', async () => {
      const respond = answers(stricter(4))
      // The series is read holding a session of a time beside its base one.
      proxy.respond = (call) =>
        call.sql.startsWith(FIRST_READ)
          ? [[...seriesAnswer()[0]!, MORNING.getTime(), [[MORNING.getTime(), 4]]]]
          : respond(call)
      pairs({ byStart: new Map([[1, session({ slot: 4 })]]) })
      expect(await insertedLevels()).toEqual(['private'])

      // How the sessions stood is kept before any is written, once the rule is held.
      const held = proxy.calls.findIndex(({ sql }) => sql.startsWith(RULE_HELD))
      expect(proxy.calls[held + 1]!.sql).toMatch(/^select length\(set_config\([^]* for update\)/)
      const last = proxy.calls.at(-1)!
      expect(last.sql).toMatch(/^update "events" .* jsonb_to_recordset\(current_setting\(/)
      expect(last.sql).toMatch(/ as stood\(id uuid, day date, [^)]*\) on stood\.day = /)
      expect(last.sql).toContain('max(stood.level) filter (where stood.title = "events"."title")')
    })

    it('gives a session that stays the number of the time it now has, after every other write', async () => {
      proxy.respond = answers([])
      pairs({}, { renumbered: [{ id: STANDING_ID, slot: 3 }] })
      await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })
      const last = proxy.calls.at(-1)!
      expect(last.sql).toBe(
        'update "events" set "series_slot" = ? where ("events"."id" = ? and "events"."user_id" = ? and "events"."series_id" = ?)',
      )
      expect(last.params).toEqual([3, STANDING_ID, USER, SERIES])
    })
  })

  describe('beside other sessions of its day', () => {
    const SOURCE = '44444444-4444-4444-8444-dddddddddddd'
    const INNER = '55555555-5555-4555-8555-eeeeeeeeeeee'
    const OTHER_ID = '66666666-6666-4666-8666-ffffffffffff'
    /** Tuesday 6 January, 08:00 in New York: another start than the planned one. */
    const MORNING = '2026-01-06 13:00:00+00'
    const COLUMNS = Object.keys(getTableColumns(eventSeries))

    const storedAs = (over: Record<string, unknown>): unknown[] => {
      const row: Record<string, unknown> = { ...STORED, ...over }
      return COLUMNS.map((column) => row[column] ?? null)
    }

    /** `INNER` is merged into `SOURCE`, and that into the saved series. */
    const familyOf = (rows: unknown[][], over: Record<string, unknown> = {}) => {
      const alone = answers(rows)
      return (call: Call): unknown[][] => {
        if (!call.sql.includes('"merged_into_id" in (')) return alone(call)
        const into = call.params.slice(1)
        if (into.includes(SERIES)) return [storedAs({ id: SOURCE, mergedIntoId: SERIES, ...over })]
        return into.includes(SOURCE) ? [storedAs({ id: INNER, mergedIntoId: SOURCE, ...over })] : []
      }
    }

    async function insertedParams(): Promise<readonly unknown[]> {
      expect(await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })).toHaveProperty('data')
      return proxy.calls.find(({ sql }) => sql.startsWith('insert into "events"'))!.params
    }

    const row = (seriesId: string, start: string, level: string, slot: number | null = 0) => [
      STANDING_ID,
      start,
      level,
      true,
      true,
      [note(true)],
      slot,
      false,
      seriesId,
    ]

    it.each([
      { name: 'one merged into it', from: SOURCE },
      { name: 'one merged into that one', from: INNER },
    ])('a session of $name counts on its day, at another start', async ({ from }) => {
      proxy.respond = familyOf([row(from, MORNING, 'private', 3)])
      plans(PLANNED_START)
      const params = await insertedParams()
      expect(params).toContain('private')
      expect(params).not.toContain('friends')
      const read = proxy.calls.find(({ sql }) => sql.startsWith('select "id", "start_at"'))!
      expect(read.params.slice(0, 4)).toEqual([SERIES, SOURCE, INNER, USER])
    })

    it('a merged session as its own series has it counts for nothing', async () => {
      proxy.respond = familyOf([row(SOURCE, MORNING, 'private')], { visibility: 'private' })
      plans(PLANNED_START)
      expect(await insertedParams()).toContain('friends')
    })

    it.each([
      { name: 'first', levels: ['private', 'friends'] },
      { name: 'last', levels: ['friends', 'private'] },
    ])('two sessions at one start count alike, the changed one $name', async ({ levels }) => {
      const [paired, left] = levels.map((level) => row(SERIES, MORNING, level, 4))
      proxy.respond = answers([paired!, [OTHER_ID, ...left!.slice(1)]])
      const session = (id: string) => ({
        id,
        slot: 4,
        day: '2026-01-06',
        startAtMs: Date.parse('2026-01-06T13:00:00.000Z'),
        deletable: true,
        holdsTime: false,
      })
      vi.mocked(planSeriesGeneration).mockResolvedValue({
        rows: [{ userId: USER, title: 'Gym', startAt: PLANNED_START, seriesSlot: 0 }],
        generatedThrough: NEXT_DAY,
        pairing: {
          byStart: new Map([[PLANNED_START.getTime(), session(STANDING_ID)]]),
          unpaired: [session(OTHER_ID)],
        },
      } as unknown as Awaited<ReturnType<typeof planSeriesGeneration>>)
      expect(await insertedParams()).toContain('private')
    })
  })

  it('checks for a row that moved there when none stands on a planned day, and nothing with none planned', async () => {
    proxy.respond = answers([PRIVATE_ROW])
    plans(NEXT_DAY)
    await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })
    expect(statements().filter((sql) => sql === 'select 1 /')).toHaveLength(2)
    // No planned row took its sharing from a standing one.
    expect(proxy.calls[7]!.params[0]).toBe('{}')

    proxy.calls = []
    plans()
    await updateSeriesFor(USER, { id: SERIES, startMinutes: 1080 })
    expect(statements()).toEqual([
      FIRST_READ,
      CHOICES_READ,
      BATCH,
      SERIES_WRITE,
      RULE_HELD,
      'delete from "events"',
    ])
  })
})

describe('sharingOpensAsRead', () => {
  const READ = {
    visibility: 'friends' as const,
    locationVisible: true,
    descriptionVisible: true,
    details: [note(true)],
  }
  const conditions = (details: ReturnType<typeof note>[]): Call[] =>
    sharingOpensAsRead(READ, { details }, undefined).map((condition) => {
      const { sql, params } = new PgDialect().sqlToQuery(condition)
      return { sql: sql.replaceAll(/\$\d+/g, '?'), params }
    })
  const HELD = '"event_series"."details" @> ?::jsonb'

  it('blocks sent shared that the series did not have: its list is compared once, for all of them', () => {
    const [known, added, ...others] = conditions([
      note(true),
      note(true, 'n2'),
      note(true, 'n3'),
      note(false, 'n4'),
    ])

    expect(others).toEqual([])
    expect(known!.sql).toBe(HELD)
    // The list as read, or neither block held unshared.
    const unshared = `not (${HELD} and not ${HELD})`
    expect(added!.sql).toBe(`("event_series"."details" = ? or (${unshared} and ${unshared}))`)
    expect(added!.params).toEqual([
      JSON.stringify(READ.details),
      ...['n2', 'n3'].flatMap((id) => [
        JSON.stringify([{ id }]),
        JSON.stringify([{ id, shared: true }]),
      ]),
    ])
  })

  it('no block added: the list is not compared', () => {
    expect(conditions([note(true)]).map(({ sql }) => sql)).toEqual([HELD])
  })
})

describe('"All in series" and what the other sessions keep', () => {
  interface Stored {
    readonly series?: Partial<typeof SHARED>
    readonly edited?: Partial<typeof SHARED>
    readonly variants?: readonly DayVariant[]
  }

  const sharingAnswer = ({
    visibility,
    locationVisible,
    descriptionVisible,
    details,
  }: typeof SHARED) => [visibility, locationVisible, descriptionVisible, details] as const

  function stored({ series, edited, variants = [] }: Stored = {}): void {
    const rule = ['daily', null, null, null, null, null, 540, 30, null, null, variants, [], false]
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('select "series_id"')) {
        const slot = [SERIES, STANDING_START, STANDING_START, false, false, 0]
        return [[...slot, ...sharingAnswer({ ...SHARED, ...edited })]]
      }
      if (sql.startsWith('select "freq"')) {
        return [[...rule, ...sharingAnswer({ ...SHARED, ...series })]]
      }
      // The commit point answers the standing series.
      if (sql.startsWith('select 1 /')) return [[1]]
      return sql.startsWith('update') ? [[EVENT]] : []
    }
  }

  /** Saves `fields`, sharing the upcoming sessions too where they open. */
  function save(fields: Record<string, unknown>, options = {}): Promise<unknown> {
    const input = { eventId: EVENT, fields, upcomingSharing: 'share' }
    return updateSeriesOccurrencesFor(USER, input, options)
  }

  /** What each `update "events"` sets, without its stamp, and its whole statement. */
  function occurrenceUpdates(): { readonly set: string; readonly call: Call }[] {
    return proxy.calls
      .filter(({ sql }) => sql.startsWith('update "events"'))
      .map((call) => ({ set: /set (.*?), "updated_at" = /.exec(call.sql)![1]!, call }))
  }

  const sets = () => occurrenceUpdates().map(({ set }) => set)
  const ON_EDITED = 'CASE WHEN "events"."id" = ? THEN'
  // A sent list around the row's own exercise plan, for a save that leaves the plan
  // alone; `whole` is what a row keeps when its plan does not fit beside the list.
  const aroundOwnPlan = (whole = '"events"."details"'): string =>
    `(SELECT CASE WHEN octet_length((plan || '{"shared": false}'::jsonb)::text) > ?::int THEN ${whole} ELSE ?::jsonb || CASE WHEN plan IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(plan) END || ?::jsonb END FROM (SELECT CASE WHEN ?::jsonb @> (own -> 'id') THEN jsonb_set(own, '{id}', ?::jsonb) ELSE own END AS plan FROM (SELECT own AS own FROM (SELECT jsonb_path_query_first("events"."details", 'strict $[*] ? (@.kind == "exercise")', '{}', true) AS own) AS stored) AS flagged) AS kept)`
  /** A row's own list with the blocks the save switched off unshared in it. */
  const OWN_LIST_CUT = `coalesce((select jsonb_agg(case when ?::jsonb @> jsonb_build_array(block -> 'id') then block || '{"shared": false}'::jsonb else block end order by place) from jsonb_array_elements("events"."details") with ordinality as listed(block, place)), '[]'::jsonb)`
  /** The edited row, while it holds the list that was read, takes the sent one itself. */
  const asSent = (own: string): string =>
    `CASE WHEN ("events"."id" = ? and "events"."details" = ?::jsonb) THEN ?::jsonb ELSE ${own} END`
  /** Another row than the edited one, that the person set the sharing of. */
  const OTHER_BY_HAND =
    '("events"."id" <> ? and coalesce("events"."sharing_by_hand", "events"."updated_at" is distinct from "events"."created_at"))'
  const LEVELS = `array['public', 'friends', 'busy', 'private']`
  const placeOf = (level: string): string => `coalesce(array_position(${LEVELS}, ${level}), 4)`
  /** `sent` as a save that opens a part writes it: a row set by hand holds it to its own. */
  const heldLevel = (sent: string): string =>
    `"visibility" = case when ${OTHER_BY_HAND} then (${LEVELS})[greatest(${placeOf('"events"."visibility"')}, ${placeOf(`${sent}::text`)})] else ${sent}::text end`
  const heldShare = (column: string, sent = '?', rows = OTHER_BY_HAND): string =>
    `"${column}" = case when ${rows} then "events"."${column}" and ${sent}::boolean else ${sent}::boolean end`
  /** What such a list begins with: the sent one, a block the row does not share unshared in it. */
  const HELD_LIST = `"details" = case when ${OTHER_BY_HAND} then coalesce((select jsonb_agg(case when ("events"."details" @> jsonb_build_array(jsonb_build_object('id', block -> 'id', 'shared', true))) is not true then block || '{"shared": false}'::jsonb else block end order by place) from jsonb_array_elements((`
  type Notes = readonly ReturnType<typeof note>[]
  /** The values `aroundOwnPlan` binds for a list of notes; `cut` are the ids of `OWN_LIST_CUT`. */
  const aroundValues = (sent: Notes, ...cut: string[]): unknown[] => [
    expect.any(Number),
    ...cut,
    JSON.stringify(sent),
    '[]',
    JSON.stringify(sent.map(({ id }) => id)),
    expect.any(String),
  ]
  /** The values `asSent` binds. */
  const asSentValues = (read: Notes, sent: Notes, ...cut: string[]): unknown[] => [
    EVENT,
    JSON.stringify(read),
    JSON.stringify(sent),
    ...aroundValues(sent, ...cut),
  ]

  it('a looser level: a row on a level stricter than both keeps it', async () => {
    stored()
    expect(await save({ visibility: 'public' })).toEqual({ data: { count: 1 } })

    expect(sets()).toEqual([
      heldLevel(
        `${ON_EDITED} ? ELSE CASE WHEN ("events"."visibility" = ? or "events"."visibility" = ?) THEN "events"."visibility" ELSE ? END END`,
      ),
    ])
    expect(occurrenceUpdates()[0]!.call.params.slice(0, 6)).toEqual([
      EVENT,
      EVENT,
      'public',
      'busy',
      'private',
      'public',
    ])
  })

  describe('with the upcoming sessions kept as they are', () => {
    const keep = (fields: Record<string, unknown>): Promise<unknown> =>
      updateSeriesOccurrencesFor(USER, { eventId: EVENT, fields })

    it('an upcoming row takes no part looser than its own, the edited one too', async () => {
      stored({ series: { locationVisible: false }, edited: { locationVisible: false } })
      expect(await keep({ locationVisible: true })).toEqual({ data: { count: 1 } })

      expect(sets()).toEqual([
        heldShare('location_visible', '?', `("events"."start_at" > ? or ${OTHER_BY_HAND})`),
      ])
      const { params } = occurrenceUpdates()[0]!.call
      expect(params.slice(0, 4)).toEqual([NOW.toISOString(), EVENT, true, true])
    })

    it('an edit that opens the edited row alone is held as well', async () => {
      stored({ edited: { locationVisible: false } })
      await keep({ locationVisible: true })

      expect(sets()[0]).toMatch(/^"location_visible" = case when \("events"\."start_at" > \? or /)
    })

    it('an edit that opens nothing writes what it writes otherwise', async () => {
      stored()
      await keep({ locationVisible: false })
      const kept = proxy.calls
      proxy.calls = []
      await save({ locationVisible: false })

      expect(kept).toEqual(proxy.calls)
    })
  })

  it('the shares switched on that the series had on before: a row keeps its own', async () => {
    stored()
    await save({ locationVisible: true, descriptionVisible: true })

    expect(sets()).toEqual([
      `"location_visible" = ${ON_EDITED} true ELSE "events"."location_visible" END, "description_visible" = ${ON_EDITED} true ELSE "events"."description_visible" END`,
    ])
  })

  it('a looser level than a private series: a private row a Google link names keeps it', async () => {
    stored({ series: { visibility: 'private' } })
    await save({ visibility: 'friends' })

    expect(sets()).toEqual([
      heldLevel(
        `${ON_EDITED} ? ELSE CASE WHEN ("events"."visibility" = ? and linked) THEN "events"."visibility" ELSE ? END END`,
      ),
    ])
    expect(occurrenceUpdates()[0]!.call.params.slice(0, 5)).toEqual([
      EVENT,
      EVENT,
      'friends',
      'private',
      'friends',
    ])
  })

  it.each([
    ['does not have', []],
    ['has in a list that cannot be read', [{ id: 'n1', kind: 'unknown' }] as never],
  ])('a block sent as shared that the series %s: a row keeps its own off', async (_, details) => {
    stored({ series: { details } })
    await save({ details: [note(true)] })

    const [{ set, call }] = occurrenceUpdates() as [{ set: string; call: Call }]
    const edited = `"details" = ${ON_EDITED} ${asSent(aroundOwnPlan())} ELSE coalesce((select `
    expect(set.slice(0, edited.length)).toBe(edited)
    const sent = [note(true)]
    const values = [EVENT, ...asSentValues(sent, sent), JSON.stringify(['n1'])]
    expect(call.params.slice(0, values.length)).toEqual(values)
  })

  it('blocks sent as shared: the new list, a block a row has unshared staying so', async () => {
    stored({ series: { details: [note(true), note(false, 'n2')] } })
    const sent = [note(true), note(true, 'n2'), note(false, 'n3')]
    await save({ details: sent })

    const [{ set, call }] = occurrenceUpdates() as [{ set: string; call: Call }]
    const own = aroundOwnPlan(OWN_LIST_CUT)
    const edited = `${HELD_LIST}${ON_EDITED} ${asSent(own)} ELSE coalesce((select jsonb_agg(`
    expect(set.slice(0, edited.length)).toBe(edited)
    expect(set).toContain(`from jsonb_array_elements(${own}) with ordinality`)
    // The one the series had unshared moves with it.
    const cut = JSON.stringify(['n3'])
    const values = [
      EVENT,
      EVENT,
      ...asSentValues([note(true)], sent, cut),
      JSON.stringify(['n1']),
      ...aroundValues(sent, cut),
    ]
    expect(call.params.slice(0, values.length)).toEqual(values)
  })

  describe('a save that names the blocks whose Shared changed', () => {
    const seriesUpdate = (): Call =>
      proxy.calls.find(({ sql }) => sql.startsWith('update "event_series"'))!
    const blockList = (value: unknown) => JSON.stringify(value)

    it('a block it did not name: the series keeps its flag, every session its own', async () => {
      stored({ series: { details: [note(false)] }, edited: { details: [note(true)] } })
      await save({ details: [{ ...note(true), text: 'Towels' }], detailsSharedChanged: [] })

      // The list as sent, its flags worked out from the rows as they are written:
      // the edited row's blocks, then the series', then each session's own.
      const list = blockList([{ ...note(true), text: 'Towels' }])
      const flags =
        /\(select jsonb_agg\(case when .*? then block \|\| '\{"shared": false\}'::jsonb when .*? then block \|\| '\{"shared": true\}'::jsonb else block end order by place\)/g
      const { sql, params } = seriesUpdate()
      expect(params).toContain(list)
      expect(sql.match(flags)).toHaveLength(2)
      expect(sql).toContain('select "events"."details" from "events" where')
      const [{ set }, ...others] = occurrenceUpdates() as [{ set: string; call: Call }]
      expect(set.match(flags)).toHaveLength(6)
      expect(set).toContain('select "event_series"."details" from "event_series" where')
      // It switched nothing off.
      expect(others).toEqual([])
      expect(set).not.toContain('shared_changed')
      expect(seriesUpdate().sql).not.toContain('shared_changed')
    })

    it('a block it named goes on or off as sent, and one switched off reaches the other rows', async () => {
      stored({ series: { details: [note(true), note(false, 'n2')] } })
      const sent = [note(false), note(true, 'n2')]
      await save({ details: sent, detailsSharedChanged: ['n1', 'n2'] })

      expect(seriesUpdate().params).toContain(blockList(sent))
      const [, ...cuts] = occurrenceUpdates()
      // The other sessions, those left on a merged series, and the events added to it.
      expect(cuts).toHaveLength(3)
      for (const { call } of cuts) {
        expect(call.params).toContain(blockList(['n1']))
        expect(call.params).not.toContain(blockList(['n1', 'n2']))
      }
    })

    it('a block it named that stays on in the series: a session that has it off keeps it off', async () => {
      stored({ edited: { details: [note(false)] } })
      await save({ details: [note(true)], detailsSharedChanged: ['n1'] })

      const [{ set, call }] = occurrenceUpdates() as [{ set: string; call: Call }]
      const edited = `${HELD_LIST}${ON_EDITED} ${asSent(aroundOwnPlan())} ELSE coalesce((select `
      expect(set.slice(0, edited.length)).toBe(edited)
      const sent = [note(true)]
      const values = [
        EVENT,
        EVENT,
        ...asSentValues([note(false)], sent),
        blockList(['n1']),
        ...aroundValues(sent),
      ]
      expect(call.params.slice(0, values.length)).toEqual(values)
    })

    it('a list sent empty clears it', async () => {
      stored()
      await save({ details: [], detailsSharedChanged: [] })

      expect(sets()).toEqual([`"details" = ${asSent(aroundOwnPlan())}`])
      const values = asSentValues([note(true)], [])
      expect(occurrenceUpdates()[0]!.call.params.slice(0, values.length)).toEqual(values)
    })
  })

  it('writes the plain value where no row but one set by hand can have a stricter one of its own', async () => {
    stored({
      series: { locationVisible: false, descriptionVisible: false, details: [note(false)] },
    })
    await save({
      visibility: 'private',
      locationVisible: true,
      descriptionVisible: true,
      details: [note(true)],
    })

    const written = [
      heldLevel('?'),
      heldShare('location_visible'),
      heldShare('description_visible'),
      `${HELD_LIST}${asSent(aroundOwnPlan())}`,
    ].join(', ')
    expect(sets()[0]!.slice(0, written.length)).toBe(written)
    expect(sets()[0]!.endsWith(` else ${asSent(aroundOwnPlan())} end`)).toBe(true)
    const held = (value: unknown): unknown[] => [EVENT, value, value]
    const values = [
      ...[...held('private'), ...held(true), ...held(true)],
      ...[EVENT, ...asSentValues([note(true)], [note(true)])],
    ]
    expect(occurrenceUpdates()[0]!.call.params.slice(0, values.length)).toEqual(values)
  })

  it('a save that shares no less, or no sharing at all, writes the targets alone', async () => {
    stored()
    await save({ visibility: 'public', locationVisible: true, details: [note(true)] })
    await save({ title: 'Swim' })

    // The title goes with the step that holds it to its days, which names no level.
    expect(occurrenceUpdates()).toHaveLength(3)
    expect(sets()[1]).toBe('"title" = ?')
    expect(sets()[2]).toMatch(/^"visibility" = case when array_position\(/)
  })

  it.each([
    ['than the series', {}],
    ['than the edited row alone', { series: { visibility: 'private', details: [note(false)] } }],
    ['than the series alone', { edited: { visibility: 'private', details: [note(false)] } }],
  ] as const)('stricter %s: the cut follows onto every row, the mark after it', async (_, from) => {
    stored(from as Stored)
    await save({ visibility: 'busy', details: [note(false)] })

    expect(statements()).toEqual([
      'select "series_id", "start_at",',
      'select "freq", "weekdays",',
      // The sharing chosen for its sessions: none.
      'select "id", "user_id",',
      BATCH,
      'update "event_series" set',
      'select 1 /',
      'update "events" set',
      'update "events" set',
      'update "events" set',
      'update "events" set',
      'update "series_merges" set',
      'update "series_merges" set',
    ])
    const [, { call }, onMerged, onAdded] = occurrenceUpdates() as [
      unknown,
      { call: Call },
      { call: Call },
      { call: Call },
    ]
    const where = call.sql.split('"updated_at" = ? where ')[1]!
    expect(where).toMatch(/^\("events"."series_id" = \? and "events"."user_id" = \? and \(/)
    // Whatever the row's time or status, and on every weekday.
    expect(where).not.toMatch(/start_at|status|extract/)
    expect(call.params).toEqual(expect.arrayContaining(['busy', JSON.stringify(['n1'])]))
    // The same onto the rows left on the series merged into this one.
    const mergedWhere = onMerged.call.sql.split('"updated_at" = ? where ')[1]!
    expect(mergedWhere).toMatch(/^\(\("events"."series_id" in \(with recursive "family"/)
    expect(mergedWhere).toContain('"events"."series_id" <> ?) and "events"."user_id" = ? and (')
    expect(mergedWhere).not.toMatch(/start_at|status|extract/)
    // And onto every event added to it, past ones included, only when the batch wrote the series.
    const addedWhere = onAdded.call.sql.split('"updated_at" = ? where ')[1]!
    expect(addedWhere).toMatch(/^\(+"events"."series_id" is null and "events"."user_id" = \?/)
    expect(addedWhere).not.toMatch(/start_at|status|extract/)
    expect(addedWhere).toContain('xmin = pg_current_xact_id()::xid')
  })

  it('a share alone switched off names no block', async () => {
    stored()
    await save({ locationVisible: false, descriptionVisible: false })

    expect(sets()[1]).toBe('"location_visible" = ?, "description_visible" = ?')
  })

  describe('a weekday with its own copy of a block', () => {
    const TITLED: DayVariant = { weekday: 1, title: 'Swim' }
    const own = (shared: boolean): DayVariant => ({
      weekday: 2,
      details: [note(true, 'n3'), note(shared)],
    })
    const OFF_ALREADY: DayVariant = { weekday: 4, details: [note(false)] }

    const seriesUpdate = (): Call =>
      proxy.calls.find(({ sql }) => sql.startsWith('update "event_series"'))!

    const writesVariants = (): boolean =>
      seriesUpdate().sql.split(' where ')[0]!.includes('"day_variants" = ')

    it('a block switched off goes off in the copy, in the series row’s own UPDATE', async () => {
      stored({ variants: [TITLED, own(true), OFF_ALREADY] })
      await save({ details: [note(false)] })

      expect(writesVariants()).toBe(true)
      expect(seriesUpdate().params).toContain(JSON.stringify([TITLED, own(false), OFF_ALREADY]))
    })

    it.each([
      ['no copy shares the block', { details: [note(false)] }, [TITLED, OFF_ALREADY]],
      ['another share goes off', { locationVisible: false }, [own(true)]],
      ['the block is switched on', { details: [note(true)] }, [own(false)]],
      ['the block stays on', { details: [note(true)] }, [own(true)]],
    ])('is not written when %s', async (_, fields, variants) => {
      stored({ variants })
      await save(fields)

      expect(writesVariants()).toBe(false)
    })
  })

  it('with unlessFixed: the cut is written on the same condition as the rest', async () => {
    stored()
    proxy.calls = []
    await save({ visibility: 'private' }, { unlessFixed: true })

    const [targets, cut, onMerged] = occurrenceUpdates().map(({ call }) => call.sql)
    const condition = targets!.slice(targets!.indexOf('"events"."fixed" = ? and not exists'))
    const held = condition.slice(0, condition.indexOf(' returning')).replace(/\)$/, '')
    expect(held.match(/not exists/g)).toHaveLength(2)
    expect(cut).toContain(held)
    expect(onMerged).toContain(held)
  })
})
