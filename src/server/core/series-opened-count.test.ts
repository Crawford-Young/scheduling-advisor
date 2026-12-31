// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// How many upcoming sessions a save that shares more would open, as the SQL it
// counts with. `respond` plays the database. Postgres proof:
// tests/integration/series-sharing-count.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  series: [] as unknown[][],
  event: [] as unknown[][],
  counted: [] as unknown[][],
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: vi.fn() }))
vi.mock('@/server/google-import/skip-slots', async () => {
  const { sql } = await import('drizzle-orm')
  return { notLinked: () => sql.raw('not linked'), linked: () => sql.raw('linked') }
})
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      proxy.calls.push({ sql: sql.replaceAll(/\$\d+/g, '?'), params })
      if (sql.startsWith('select count(*)')) return { rows: proxy.counted }
      return { rows: sql.includes('from "event_series"') ? proxy.series : proxy.event }
    }),
  }
})

import { getTableColumns } from 'drizzle-orm'
import { eventSeries } from '@/db/schema'
import { countOpenedSessionsFor } from './series-opened-count'

const USER = 'user-a'
const SERIES = 'aaaaaaaa-0000-4000-8000-000000000001'
const EVENT = 'bbbbbbbb-0000-4000-8000-000000000001'
const NOW = new Date('2026-03-02T06:00:00.000Z')

const note = (id: string, shared: boolean): object => ({ id, kind: 'note', text: 'Towel', shared })

const STORED: Record<string, unknown> = {
  id: SERIES,
  userId: USER,
  title: 'Gym',
  freq: 'daily',
  startMinutes: 540,
  durationMin: 60,
  visibility: 'friends',
  locationVisible: false,
  descriptionVisible: false,
  details: [note('n1', false), note('n2', true)],
  dayVariants: [],
  slots: [],
  createdAt: '2026-01-01 00:00:00+00',
  updatedAt: '2026-01-01 00:00:00+00',
}

/** The stored series as the driver answers it, a value per column. */
const seriesAnswer = (over: Record<string, unknown> = {}): unknown[][] => [
  Object.keys(getTableColumns(eventSeries)).map((name) => ({ ...STORED, ...over })[name] ?? null),
]

/** The condition of the one count there was. */
function countedWhere(): string {
  const counts = proxy.calls.filter(({ sql }) => sql.startsWith('select count(*)'))
  expect(counts).toHaveLength(1)
  return counts[0]!.sql.split(' from "events" where ')[1]!
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  proxy.calls = []
  proxy.series = seriesAnswer()
  proxy.event = [[EVENT]]
  proxy.counted = [['4']]
})

afterEach(() => {
  vi.useRealTimers()
})

describe('countOpenedSessionsFor', () => {
  it.each([
    [{}],
    [{ seriesId: 'not-an-id', visibility: 'public' }],
    [{ seriesId: SERIES, userId: 'someone-else' }],
    [{ seriesId: SERIES, locationVisible: false }],
  ])('refuses %j, and reads nothing', async (input) => {
    expect(await countOpenedSessionsFor(USER, input)).toHaveProperty('error')
    expect(proxy.calls).toEqual([])
  })

  it('counts none for a series the user does not have', async () => {
    proxy.series = []

    expect(await countOpenedSessionsFor(USER, { seriesId: SERIES, visibility: 'public' })).toEqual({
      data: { count: 0 },
    })
    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]!.params).toEqual([SERIES, USER, 1])
  })

  describe('for the series form', () => {
    it('counts the rows the save would open, part by part', async () => {
      const result = await countOpenedSessionsFor(USER, {
        seriesId: SERIES,
        visibility: 'public',
        locationVisible: true,
        descriptionVisible: true,
        sharedBlockIds: ['n1'],
      })

      expect(result).toEqual({ data: { count: 4 } })
      const where = countedWhere()
      expect(where).toContain(
        '("events"."series_id" = ? and "events"."user_id" = ? and "events"."status" = ? and "events"."start_at" > ?) and "events"."fixed" = ?',
      )
      expect(where).toContain(`("events"."visibility" <> 'private' or not linked)`)
      expect(where).toContain(
        '("events"."visibility" = ? or "events"."location_visible" = ? or "events"."description_visible" = ? or ',
      )
    })

    it('asks of one part alone when one alone is opened', async () => {
      await countOpenedSessionsFor(USER, { seriesId: SERIES, visibility: 'public' })

      expect(countedWhere()).toMatch(/ and "events"\."visibility" = \?\)$/)
    })

    it('asks of a share the rows whose own level shows it, and all where none does', async () => {
      await countOpenedSessionsFor(USER, { seriesId: SERIES, locationVisible: true })

      expect(countedWhere()).toMatch(
        / and "events"\."location_visible" = \?\) and "events"\."visibility" in \(\?, \?\)\)$/,
      )

      proxy.calls = []
      proxy.series = seriesAnswer({ visibility: 'busy' })
      await countOpenedSessionsFor(USER, { seriesId: SERIES, locationVisible: true })

      expect(countedWhere()).toMatch(/ and "events"\."location_visible" = \?\)$/)
    })

    it.each([
      ['a movable', false],
      ['a fixed', true],
    ])('asks of the rows a rule change makes again too, of %s series', async (_name, fixed) => {
      proxy.series = seriesAnswer({ fixed })

      await countOpenedSessionsFor(USER, {
        seriesId: SERIES,
        locationVisible: true,
        sharedBlockIds: ['n1'],
        changesRule: true,
      })

      const [carried, again, ...rest] = countedWhere().split(' or (("events"."series_id" = ')
      expect(rest).toEqual([])
      expect(carried).toContain('"events"."fixed" = ?')
      expect(again!.includes('"events"."fixed" = ?')).toBe(!fixed)
      expect(again).toContain('not linked and not exists')
    })

    it('counts none, and reads no session, when the series already shares that', async () => {
      expect(
        await countOpenedSessionsFor(USER, { seriesId: SERIES, visibility: 'friends' }),
      ).toEqual({ data: { count: 0 } })
      expect(await countOpenedSessionsFor(USER, { seriesId: SERIES })).toEqual({
        data: { count: 0 },
      })
      expect(proxy.calls).toHaveLength(2)
    })
  })

  describe('for "All in series" from an event', () => {
    const FROM = { seriesId: SERIES, eventId: EVENT }

    it('counts none for an event that is not one of the series’ own', async () => {
      proxy.event = []

      expect(await countOpenedSessionsFor(USER, { ...FROM, visibility: 'public' })).toEqual({
        data: { count: 0 },
      })
      expect(proxy.calls).toHaveLength(2)
      expect(proxy.calls[1]!.sql).toContain(
        'where ("events"."id" = ? and "events"."user_id" = ? and "events"."series_id" = ?)',
      )
      expect(proxy.calls[1]!.params).toEqual([EVENT, USER, SERIES, 1])
    })

    it('counts the pending rows, and the event itself, that share less than they would', async () => {
      const result = await countOpenedSessionsFor(USER, {
        ...FROM,
        visibility: 'public',
        locationVisible: true,
        descriptionVisible: true,
        sharedBlockIds: ['n1', 'n2'],
      })

      expect(result).toEqual({ data: { count: 4 } })
      const where = countedWhere()
      expect(where).toContain(
        '("events"."user_id" = ? and "events"."series_id" = ? and "events"."start_at" > ? and ("events"."id" = ? or ("events"."status" = ? and not coalesce("events"."sharing_by_hand", "events"."updated_at" is distinct from "events"."created_at"))) and (',
      )
      expect(where.split('is distinct from').length - 1).toBeGreaterThanOrEqual(4)
      // n1 is unshared in the series: any row that does not share it. n2 is
      // shared there: a row that has it unshared keeps it so, but for the event.
      const has = 'not "events"."details" @> ?::jsonb'
      expect(where).toContain(`${has} or (${has} and ("events"."id" = ? or ${has}))`)
    })

    it('asks of the row’s own level when the event’s is not written', async () => {
      await countOpenedSessionsFor(USER, { ...FROM, locationVisible: true })

      expect(countedWhere()).toContain(`("events"."visibility") in ('public', 'friends')`)
    })

    it('asks of one part alone when one alone is opened', async () => {
      await countOpenedSessionsFor(USER, { ...FROM, sharedBlockIds: ['n1'] })

      // But for the mark of a session set by hand.
      expect(countedWhere().split('is distinct from')).toHaveLength(2)
    })

    it('counts none, and no session, when nothing is opened', async () => {
      expect(await countOpenedSessionsFor(USER, FROM)).toEqual({ data: { count: 0 } })
      expect(proxy.calls).toHaveLength(2)
    })
  })
})
