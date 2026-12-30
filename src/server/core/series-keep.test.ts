// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Which sharing a rule edit's planned sessions keep from the upcoming ones they
// stand for, and the SQL of a write in place that keeps it. `rows` plays the
// database. Postgres proof: tests/integration/series-sharing-keep.pg.test.ts.

const proxy = vi.hoisted(() => ({
  calls: [] as { sql: string; params: unknown[] }[],
  rows: [] as unknown[][],
}))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      proxy.calls.push({ sql, params })
      return { rows: proxy.rows }
    }),
  }
})

import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { events, eventSeries } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionPairing, StoredSession } from '@/lib/series-match'
import type { SharingLevel } from '@/lib/session-sharing'
import { heldOnUpcoming, keepUpcomingSharing, type KeptPlan } from './series-keep'

type EventInsert = (typeof events)['$inferInsert']
type SeriesRow = (typeof eventSeries)['$inferSelect']

const USER = 'user-a'
const SERIES = 'aaaaaaaa-0000-4000-8000-000000000001'
const NOW = new Date('2026-03-02T06:00:00.000Z')

const note = (id: string, shared: boolean): DetailBlock => ({
  id,
  kind: 'note',
  text: 'Towel',
  shared,
})

/** A daily 09:00 series that made its sessions through the 5th of March. */
const CURRENT = {
  id: SERIES,
  userId: USER,
  title: 'Gym',
  freq: 'daily',
  weekdays: null,
  dayOfMonth: null,
  nthOrdinal: null,
  nthWeekday: null,
  month: null,
  startMinutes: 540,
  durationMin: 60,
  timeZone: 'UTC',
  startsAt: null,
  until: null,
  generatedThrough: new Date('2026-03-05T23:59:00.000Z'),
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  dayVariants: [],
  slots: [],
  details: [],
} as unknown as SeriesRow

const at = (day: number, hour = 9): Date => new Date(Date.UTC(2026, 2, day, hour))

/** A planned session that shares all it can. */
function planned(day: number, hour = 9, seriesSlot?: number): EventInsert {
  return {
    userId: USER,
    title: 'Gym',
    startAt: at(day, hour),
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    details: [note('n1', true), note('n2', true), note('n3', false)],
    ...(seriesSlot === undefined ? {} : { seriesSlot }),
  }
}

interface Standing {
  readonly id: string
  readonly start: Date
  readonly movedFrom?: Date
  readonly slot?: number
  readonly visibility?: string
  readonly location?: boolean
  readonly description?: boolean
  readonly details?: readonly DetailBlock[]
  readonly goes?: boolean
}

/** `standing` as the driver answers it, sharing all unless it says otherwise. */
function stand(...standing: readonly Standing[]): void {
  proxy.rows = standing.map((row) => [
    row.id,
    row.start.toISOString(),
    row.movedFrom?.toISOString() ?? null,
    row.slot ?? 0,
    row.visibility ?? 'public',
    row.location ?? true,
    row.description ?? true,
    row.details ?? [note('n1', true), note('n2', true)],
    row.goes ?? true,
  ])
}

interface Extra {
  readonly current?: Partial<SeriesRow>
  readonly bases?: ReadonlyMap<EventInsert, SharingLevel>
  readonly counted?: ReadonlyMap<string, SharingLevel>
  readonly pairing?: SessionPairing
}

function keep(rows: readonly EventInsert[], extra: Extra = {}): Promise<KeptPlan> {
  return keepUpcomingSharing({
    bases: new Map(),
    counted: new Map(),
    pairing: undefined,
    ...extra,
    current: { ...CURRENT, ...extra.current },
    planned: rows,
    removed: sql`goes`,
    removable: sql`could go`,
    now: NOW,
  })
}

const levels = (kept: KeptPlan): unknown[] => kept.rows.map(({ visibility }) => visibility)

beforeEach(() => {
  vi.resetAllMocks()
  proxy.calls = []
  proxy.rows = []
})

describe('keepUpcomingSharing', () => {
  it('reads the upcoming sessions of the user’s series, whatever their status', async () => {
    await keep([planned(3)])

    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]!.sql).toContain(
      'where ("events"."series_id" = $1 and "events"."user_id" = $2 and "events"."start_at" > $3)',
    )
    expect(proxy.calls[0]!.params).toEqual([SERIES, USER, NOW.toISOString()])
  })

  it('plans sessions that stand for none as they are, the same rows and bases', async () => {
    const row = planned(3)
    const base = { visibility: 'busy', sharedBlockIds: [] } as unknown as SharingLevel
    const kept = await keep([row], { bases: new Map([[row, base]]) })

    expect(kept.rows).toEqual([row])
    expect(kept.rows[0]).toBe(row)
    expect(kept.bases).toEqual(new Map([[row, base]]))
  })

  it('keeps every part of the session at the same start', async () => {
    stand({
      id: 'a',
      start: at(3),
      slot: 1,
      visibility: 'busy',
      location: false,
      description: false,
      details: [note('n1', false), note('n3', true)],
    })
    const { rows } = await keep([planned(3), planned(4)])

    expect(rows[0]).toEqual({
      ...planned(3),
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: false,
      details: [note('n1', false), note('n2', false), note('n3', false)],
    })
    expect(rows[1]).toEqual(planned(4))
  })

  it('plans nothing for a save that leaves no session, without asking the old rule', async () => {
    stand({ id: 'a', start: at(3), visibility: 'private' })
    // A weekday list that answers no question: every day the old rule is asked for throws.
    const weekdays = Object.assign([2], {
      includes: (): boolean => {
        throw new Error('the old rule was asked')
      },
    })
    const kept = await keep([], { current: { freq: 'weekly', weekdays } })

    expect(kept.rows).toEqual([])
    expect(kept.bases).toEqual(new Map())
  })

  it('never shares more than planned, and takes a row without blocks', async () => {
    stand({ id: 'a', start: at(3), visibility: 'public' })
    const row: EventInsert = {
      ...planned(3),
      visibility: 'private',
      locationVisible: false,
      details: undefined,
    }
    const { rows } = await keep([row])

    expect(rows[0]).toMatchObject({
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: true,
      details: [],
    })
  })

  it.each<readonly [string, Standing, EventInsert]>([
    ['the same time that day', { id: 'a', start: at(3) }, planned(3, 18)],
    ['the day it was moved from', { id: 'a', start: at(9), movedFrom: at(3) }, planned(3, 18)],
    [
      'that day, when it goes and none of its own is planned',
      { id: 'a', start: at(3), slot: 1 },
      planned(3, 18),
    ],
  ])('takes from the session of %s', async (_, session, row) => {
    stand({ ...session, visibility: 'private' })

    expect(levels(await keep([row]))).toEqual(['private'])
  })

  it('takes from the session it is paired with', async () => {
    stand({ id: 'a', start: at(4), visibility: 'private', goes: false })
    const session = { id: 'a' } as unknown as StoredSession
    const pairing = {
      byStart: new Map([[at(3, 18).getTime(), session]]),
      unpaired: [],
      blocking: undefined,
    }

    expect(levels(await keep([planned(3, 18)], { pairing }))).toEqual(['private'])
  })

  it('leaves a session that stays on another day out of it', async () => {
    stand({ id: 'a', start: at(4), visibility: 'private', goes: false })

    expect(levels(await keep([planned(3, 18)]))).toEqual(['public'])
  })

  it('hands a removed session’s sharing to the nearest planned one that stands for none', async () => {
    // The 3rd goes with no session planned that day; the 4th stands on its own.
    stand(
      { id: 'a', start: at(3), visibility: 'private' },
      { id: 'b', start: at(4), visibility: 'busy' },
    )
    const rows = [planned(2, 18), planned(4, 18), planned(12, 18)]
    const { rows: kept } = await keep(rows, { current: { freq: 'weekly', weekdays: [2, 3] } })

    // Nearest to the 3rd is the 2nd; the 12th is past every session there is.
    expect(kept.map(({ visibility }) => visibility)).toEqual(['private', 'busy', 'public'])
  })

  it('hands it on past the last session there is, and to both of two as near', async () => {
    stand({ id: 'a', start: at(5), visibility: 'private' })
    const weekly = { freq: 'weekly', weekdays: [4] } as const

    expect(levels(await keep([planned(8), planned(9)], { current: weekly }))).toEqual([
      'private',
      'public',
    ])
    expect(levels(await keep([planned(4), planned(6)], { current: weekly }))).toEqual([
      'private',
      'private',
    ])
  })

  it('counts a session the rule made before as new', async () => {
    stand({ id: 'a', start: at(3, 7), slot: 1, visibility: 'private' })
    const rows = [planned(6, 18), planned(7, 18)]

    // A daily series still owed the 6th and the 7th.
    expect(levels(await keep(rows))).toEqual(['public', 'public'])
    // One that has not made any yet, or did not repeat then, was owed none.
    expect(levels(await keep(rows, { current: { generatedThrough: null } }))).toEqual([
      'private',
      'public',
    ])
  })

  it('reads the days in UTC for a series without a zone', async () => {
    stand({ id: 'a', start: at(3, 23), visibility: 'private' })

    expect(levels(await keep([planned(3, 1)], { current: { timeZone: null } }))).toEqual([
      'private',
    ])
  })

  it('keeps what each shares without its choice as its base', async () => {
    stand({ id: 'a', start: at(3), visibility: 'private' }, { id: 'b', start: at(4) })
    const busy: SharingLevel = {
      visibility: 'busy',
      locationVisible: true,
      descriptionVisible: true,
      sharedBlockIds: ['n1', 'n2'],
    }
    const rows = [planned(3), planned(4)]
    const kept = await keep(rows, {
      counted: new Map([['a', busy]]),
      bases: new Map([[rows[1]!, { ...busy, visibility: 'friends' }]]),
    })

    expect(levels(kept)).toEqual(['private', 'public'])
    expect(kept.rows.map((row) => kept.bases.get(row)?.visibility)).toEqual(['busy', 'friends'])
  })

  it('fails the batch once a session it could remove is no longer as read', async () => {
    stand({ id: 'a', start: at(3), visibility: 'busy', details: [] })
    const kept = await keep([planned(3)])
    proxy.calls = []
    await (kept.held as unknown as PromiseLike<unknown>)

    const [call] = proxy.calls
    expect(call!.sql).toMatch(
      /^select 1 \/ \(count\(\*\) filter \(where "changed"\) = 0\)::int from/,
    )
    expect(call!.sql).toContain('is distinct from')
    expect(call!.sql).toMatch(/order by "events"\."id" asc for update\) "standing"$/)
    expect(call!.params).toContain(USER)
    expect(call!.params).toContain(
      JSON.stringify({
        a: {
          at: at(3).getTime(),
          visibility: 'busy',
          locationVisible: true,
          descriptionVisible: true,
          details: [],
        },
      }),
    )
  })
})

describe('heldOnUpcoming', () => {
  const text = (value: unknown): { sql: string; params: unknown[] } =>
    new PgDialect().sqlToQuery(value as SQL)

  it('holds each part it sets to the row’s own on an upcoming row alone', () => {
    const set = heldOnUpcoming({ title: 'Run', visibility: 'public', locationVisible: true }, NOW)

    expect(Object.keys(set).sort()).toEqual(['locationVisible', 'title', 'visibility'])
    expect(set.title).toBe('Run')
    expect(text(set.locationVisible)).toMatchObject({
      sql: 'case when "events"."start_at" > $1 then "events"."location_visible" and $2::boolean else $3::boolean end',
      params: [NOW.toISOString(), true, true],
    })
    expect(text(set.visibility).sql).toMatch(
      /^case when "events"\."start_at" > \$1 then [\s\S]*"events"\."visibility"[\s\S]* else \$\d+::text end$/,
    )
  })

  it.each([
    ['a list', [note('n1', true)], '::jsonb end'],
    ['a list in SQL', sql`stored list`, 'else stored list end'],
  ])('puts in the blocks a row does not share unshared, from %s', (_, details, last) => {
    const { sql: written } = text(heldOnUpcoming({ details } as never, NOW).details)

    expect(written).toContain(
      `"events"."details" @> jsonb_build_array(jsonb_build_object('id', block -> 'id', 'shared', true))`,
    )
    expect(written.endsWith(last)).toBe(true)
  })

  it('leaves out what it does not set', () => {
    expect(heldOnUpcoming({ title: 'Run' }, NOW)).toEqual({ title: 'Run' })
  })
})
