import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A recording drizzle stand-in: each select resolves to the rows queued for its
// FROM table, and every predicate (joins included) is kept so the owner
// binding can be asserted.
const m = vi.hoisted(() => ({
  rows: new Map<string, unknown[][]>(),
  chains: [] as { table: string; where: unknown; joins: unknown[] }[],
  values: vi.fn(),
  conflict: vi.fn(),
  returning: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    select: () => ({
      from: (table: { _: string }) => {
        const chain = { table: table._, where: undefined as unknown, joins: [] as unknown[] }
        m.chains.push(chain)
        const rows = m.rows.get(table._)?.shift() ?? []
        const builder = {
          innerJoin: (joined: { _: string }, on: unknown) => (
            chain.joins.push({ table: joined._, on }),
            builder
          ),
          where: (where: unknown) => ((chain.where = where), builder),
          limit: () => builder,
          then: (resolve: (x: unknown) => unknown) => resolve(rows),
        }
        return builder
      },
    }),
    insert: () => ({
      values: (values: unknown) => {
        m.values(values)
        return {
          onConflictDoUpdate: (config: unknown) => {
            m.conflict(config)
            return { returning: m.returning }
          },
        }
      },
    }),
  },
}))
vi.mock('@/db/schema', () => {
  const table = (name: string, cols: string[]): Record<string, unknown> =>
    Object.fromEntries([['_', name], ...cols.map((c) => [c, `${name}.${c}`])])
  return {
    checkIns: table('checkIns', ['id', 'userId', 'eventId', 'occurredAt']),
    events: table('events', ['id', 'userId', 'seriesId']),
    goals: table('goals', ['id', 'userId', 'archivedAt']),
    measures: table('measures', ['id', 'userId', 'name', 'dimension']),
    goalSeriesLinks: table('goalSeriesLinks', ['goalId', 'userId', 'seriesId', 'promptMeasureId']),
    measureEntries: table('measureEntries', ['id', 'userId', 'measureId', 'checkInId']),
  }
})
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  isNull: (col: unknown) => ({ isNull: col }),
  isNotNull: (col: unknown) => ({ isNotNull: col }),
  sql: (strings: TemplateStringsArray) => ({ sql: strings.join('') }),
}))

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { KM_PER_MILE } from '@/lib/units'
import { logCheckInMeasures } from './check-in-measures'

const USER = 'user-1'
const EVENT_ID = '55555555-5555-4555-8555-555555555555'
const CHECK_IN_ID = '66666666-6666-4666-8666-666666666666'
const SERIES_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '11111111-1111-4111-8111-111111111111'
const PAGES_ID = '22222222-2222-4222-8222-222222222222'
// Mon Feb 15 2027, 06:30 UTC: still Sunday Feb 14 in Los Angeles.
const STARTED = new Date('2027-02-15T06:30:00Z')
const NOW = new Date('2027-02-18T10:00:00Z')

const RUN = { measureId: RUN_ID, value: 8, unit: 'km' }
const RUN_MEASURE = { id: RUN_ID, name: 'Run distance', dimension: 'distance' }
const INPUT = { eventId: EVENT_ID, entries: [RUN] }

function queue(table: string, ...results: unknown[][]): void {
  m.rows.set(table, results)
}

/** The caller's check-in on a series-linked event, and the measures its active goals ask for. */
function checkedIn(asked: unknown[] = [RUN_MEASURE]): void {
  queue('checkIns', [{ id: CHECK_IN_ID, occurredAt: STARTED, seriesId: SERIES_ID }])
  queue('goalSeriesLinks', asked)
}

beforeEach(() => {
  vi.clearAllMocks()
  m.rows.clear()
  m.chains.length = 0
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  vi.mocked(getViewerTimeZone).mockResolvedValue('UTC')
  m.returning.mockResolvedValue([{ id: 'entry-1' }])
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})

describe('logCheckInMeasures', () => {
  it('refuses a signed-out caller before any read or write', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await logCheckInMeasures(INPUT)).toEqual({ error: 'Unauthorized' })
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(m.chains).toEqual([])
    expect(m.values).not.toHaveBeenCalled()
  })

  it('refuses when rate limited', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await logCheckInMeasures(INPUT)).toEqual({ error: 'Too many requests' })
    expect(m.chains).toEqual([])
  })

  it('rejects a userId key (strict) without reading', async () => {
    const result = await logCheckInMeasures({ ...INPUT, userId: 'someone-else' })
    expect(result).toHaveProperty('error')
    expect(m.chains).toEqual([])
    expect(m.values).not.toHaveBeenCalled()
  })

  it('refuses when the event has no check-in of the caller’s, reading both by user', async () => {
    queue('checkIns', [])
    expect(await logCheckInMeasures(INPUT)).toEqual({ error: 'Save the check-in first' })
    const [chain] = m.chains
    expect(chain?.table).toBe('checkIns')
    const where = JSON.stringify(chain?.where)
    expect(where).toContain(EVENT_ID)
    expect(where).toContain(`"eq":["checkIns.userId","${USER}"]`)
    expect(JSON.stringify(chain?.joins)).toContain(`"eq":["events.userId","${USER}"]`)
    expect(m.values).not.toHaveBeenCalled()
  })

  it('upserts each value on (check-in, measure), canonical, stamped from the session', async () => {
    checkedIn([RUN_MEASURE, { id: PAGES_ID, name: 'Pages read', dimension: 'free' }])
    m.returning.mockResolvedValueOnce([{ id: 'entry-1' }, { id: 'entry-2' }])
    const result = await logCheckInMeasures({
      eventId: EVENT_ID,
      entries: [
        { measureId: RUN_ID, value: 5, unit: 'mi' },
        { measureId: PAGES_ID, value: 30 },
      ],
    })
    expect(result).toEqual({ data: { saved: 2 } })
    const stamp = {
      userId: USER,
      localDate: '2027-02-15',
      occurredAt: STARTED,
      source: 'check_in',
      checkInId: CHECK_IN_ID,
      createdAt: NOW,
      updatedAt: NOW,
    }
    expect(m.values).toHaveBeenCalledWith([
      { ...stamp, measureId: RUN_ID, value: 5 * KM_PER_MILE },
      { ...stamp, measureId: PAGES_ID, value: 30 },
    ])
    const config = m.conflict.mock.calls[0]?.[0] as Record<string, unknown>
    expect(config.target).toEqual(['measureEntries.checkInId', 'measureEntries.measureId'])
    expect(config.targetWhere).toEqual({ isNotNull: 'measureEntries.checkInId' })
    expect(config.set).toEqual({
      value: { sql: 'excluded.value' },
      localDate: '2027-02-15',
      occurredAt: STARTED,
      updatedAt: NOW,
    })
    expect(config.setWhere).toEqual({ eq: ['measureEntries.userId', USER] })
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
  })

  it('asks only the active goals linked to the event’s series, every join owner-bound', async () => {
    checkedIn()
    await logCheckInMeasures(INPUT)
    const links = m.chains.find((c) => c.table === 'goalSeriesLinks')
    const where = JSON.stringify(links?.where)
    expect(where).toContain(`"eq":["goalSeriesLinks.userId","${USER}"]`)
    expect(where).toContain(`"eq":["goalSeriesLinks.seriesId","${SERIES_ID}"]`)
    const joins = JSON.stringify(links?.joins)
    expect(joins).toContain(`"eq":["goals.userId","${USER}"]`)
    expect(joins).toContain('"isNull":"goals.archivedAt"')
    expect(joins).toContain(`"eq":["measures.userId","${USER}"]`)
    expect(joins).toContain('"eq":["measures.id","goalSeriesLinks.promptMeasureId"]')
  })

  it('dates the entry by the session’s start in the viewer’s zone', async () => {
    vi.mocked(getViewerTimeZone).mockResolvedValue('America/Los_Angeles')
    checkedIn()
    await logCheckInMeasures(INPUT)
    expect(m.values).toHaveBeenCalledWith([
      expect.objectContaining({ localDate: '2027-02-14', occurredAt: STARTED }),
    ])
  })

  it('refuses a measure no linked active goal asks this check-in for', async () => {
    checkedIn()
    const result = await logCheckInMeasures({
      eventId: EVENT_ID,
      entries: [RUN, { measureId: PAGES_ID, value: 30 }],
    })
    expect(result).toEqual({ error: 'This check-in does not ask for that measure' })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('asks for nothing on an event outside a series, without reading links', async () => {
    queue('checkIns', [{ id: CHECK_IN_ID, occurredAt: STARTED, seriesId: null }])
    const result = await logCheckInMeasures(INPUT)
    expect(result).toEqual({ error: 'This check-in does not ask for that measure' })
    expect(m.chains.map((c) => c.table)).toEqual(['checkIns'])
  })

  it('counts a measure asked by two goals once', async () => {
    checkedIn([RUN_MEASURE, RUN_MEASURE])
    expect(await logCheckInMeasures(INPUT)).toEqual({ data: { saved: 1 } })
  })

  it('refuses a value in the wrong unit for its measure', async () => {
    checkedIn()
    const result = await logCheckInMeasures({
      eventId: EVENT_ID,
      entries: [{ ...RUN, unit: 'kg' }],
    })
    expect(result).toEqual({ error: 'Name a distance unit for Run distance', measureId: RUN_ID })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('names the measure at fault in a value refusal, so the client can mark its field', async () => {
    checkedIn([RUN_MEASURE, { id: PAGES_ID, name: 'Push-ups', dimension: 'count' }])
    expect(
      await logCheckInMeasures({
        eventId: EVENT_ID,
        entries: [RUN, { measureId: PAGES_ID, value: 2.5 }],
      }),
    ).toEqual({ error: 'Enter a whole number for Push-ups', measureId: PAGES_ID })
    checkedIn()
    // 700,000 miles is under the input cap but over it once converted to km.
    expect(
      await logCheckInMeasures({
        eventId: EVENT_ID,
        entries: [{ ...RUN, value: 700_000, unit: 'mi' }],
      }),
    ).toEqual({ error: 'Value out of range for Run distance', measureId: RUN_ID })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('refuses a session in the future or beyond the backfill window', async () => {
    queue('checkIns', [
      { id: CHECK_IN_ID, occurredAt: new Date('2027-02-19T09:00:00Z'), seriesId: SERIES_ID },
    ])
    expect(await logCheckInMeasures(INPUT)).toEqual({
      error: 'You can only log today or an earlier day',
    })
    queue('checkIns', [
      { id: CHECK_IN_ID, occurredAt: new Date('2025-01-01T09:00:00Z'), seriesId: SERIES_ID },
    ])
    expect(await logCheckInMeasures(INPUT)).toEqual({ error: 'You can only log the last 365 days' })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('reports a short write and a database failure as a failed save', async () => {
    checkedIn()
    m.returning.mockResolvedValueOnce([])
    expect(await logCheckInMeasures(INPUT)).toEqual({ error: 'Failed to save measures' })
    checkedIn()
    m.returning.mockRejectedValueOnce(new TypeError('boom'))
    expect(await logCheckInMeasures(INPUT)).toEqual({ error: 'Failed to save measures' })
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { userId: 'user-1', errorName: 'TypeError' },
      'logCheckInMeasures failed',
    )
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('is a use-server module whose exports are all async functions', async () => {
    const source = readFileSync(join(__dirname, 'check-in-measures.ts'), 'utf8')
    expect(source.startsWith("'use server'")).toBe(true)
    const mod = await import('./check-in-measures')
    for (const value of Object.values(mod)) {
      expect(value).toBeTypeOf('function')
      expect((value as () => unknown).constructor.name).toBe('AsyncFunction')
    }
  })
})
