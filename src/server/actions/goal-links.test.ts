import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A recording drizzle stand-in: each select resolves to the rows queued for its
// table, and every predicate is kept so the owner binding can be asserted.
const m = vi.hoisted(() => ({
  rows: new Map<string, unknown[][]>(),
  wheres: [] as { table: string; where: unknown }[],
  values: vi.fn(),
  conflict: vi.fn(),
  returning: vi.fn(),
  deleteWhere: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    select: () => ({
      from: (table: { _: string }) => ({
        where: (where: unknown) => {
          m.wheres.push({ table: table._, where })
          const rows = m.rows.get(table._)?.shift() ?? []
          return {
            limit: () => Promise.resolve(rows),
            then: (r: (x: unknown) => unknown) => r(rows),
          }
        },
      }),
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
    delete: () => ({
      where: (where: unknown) => {
        m.deleteWhere(where)
        return { returning: m.returning }
      },
    }),
  },
}))
vi.mock('@/db/schema', () => {
  const table = (name: string, cols: string[]): Record<string, unknown> =>
    Object.fromEntries([['_', name], ...cols.map((c) => [c, `${name}.${c}`])])
  return {
    goals: table('goals', ['id', 'userId', 'archivedAt']),
    eventSeries: table('eventSeries', ['id', 'userId', 'mergedIntoId']),
    measures: table('measures', ['id', 'userId']),
    goalSeriesLinks: table('goalSeriesLinks', ['goalId', 'userId', 'seriesId', 'promptMeasureId']),
  }
})
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  inArray: (col: unknown, vals: unknown) => ({ inArray: [col, vals] }),
  isNotNull: (col: unknown) => ({ isNotNull: col }),
}))

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { MAX_LINKS_PER_GOAL } from '@/lib/schemas/goals'
import { linkSeries, unlinkSeries } from './goal-links'

const USER = 'user-1'
const GOAL_ID = '33333333-3333-4333-8333-333333333333'
const SERIES_ID = '44444444-4444-4444-8444-444444444444'
const MEASURE_ID = '11111111-1111-4111-8111-111111111111'
const SOURCE_ID = '55555555-5555-4555-8555-555555555555'
const DEEPER_ID = '66666666-6666-4666-8666-666666666666'
const ELSEWHERE_ID = '77777777-7777-4777-8777-777777777777'
const UNRELATED_ID = '88888888-8888-4888-8888-888888888888'
const LINK = { goalId: GOAL_ID, seriesId: SERIES_ID }

function queue(table: string, ...results: unknown[][]): void {
  m.rows.set(table, results)
}

/** A goal, series and (when named) measure the caller owns, and the goal's links. */
function owned(links: unknown[] = []): void {
  queue('goals', [{ archivedAt: null }])
  queue('eventSeries', [{ id: SERIES_ID }])
  queue('measures', [{ id: MEASURE_ID }])
  queue('goalSeriesLinks', links)
}

beforeEach(() => {
  vi.clearAllMocks()
  m.rows.clear()
  m.wheres.length = 0
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  m.returning.mockResolvedValue([{ goalId: GOAL_ID }])
})

describe('linkSeries', () => {
  it('refuses a signed-out caller before any read or write', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await linkSeries(LINK)).toEqual({ error: 'Unauthorized' })
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(m.wheres).toEqual([])
    expect(m.values).not.toHaveBeenCalled()
  })

  it('refuses when rate limited', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await linkSeries(LINK)).toEqual({ error: 'Too many requests' })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('rejects a userId key (strict) without reading', async () => {
    const result = await linkSeries({ ...LINK, userId: 'someone-else' })
    expect(result).toHaveProperty('error')
    expect(m.wheres).toEqual([])
  })

  it('links an owned series to an owned goal, upserting on the pair', async () => {
    owned()
    expect(await linkSeries({ ...LINK, promptMeasureId: MEASURE_ID })).toEqual({
      data: { ...LINK, promptMeasureId: MEASURE_ID },
    })
    expect(m.values).toHaveBeenCalledWith({
      ...LINK,
      userId: USER,
      promptMeasureId: MEASURE_ID,
    })
    expect(m.conflict).toHaveBeenCalledWith({
      target: ['goalSeriesLinks.goalId', 'goalSeriesLinks.seriesId'],
      set: { promptMeasureId: MEASURE_ID },
      setWhere: { eq: ['goalSeriesLinks.userId', USER] },
    })
    // Every read binds the session user.
    expect(m.wheres.map((w) => w.table)).toEqual([
      'goals',
      'eventSeries',
      'measures',
      'goalSeriesLinks',
    ])
    for (const { where } of m.wheres) expect(JSON.stringify(where)).toContain(`"${USER}"`)
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('links without a prompt measure, reading no measure and clearing one on relink', async () => {
    owned()
    expect(await linkSeries(LINK)).toEqual({ data: { ...LINK, promptMeasureId: null } })
    expect(m.wheres.map((w) => w.table)).not.toContain('measures')
    expect(m.values).toHaveBeenCalledWith({ ...LINK, userId: USER, promptMeasureId: null })
    expect(m.conflict.mock.lastCall?.[0]).toMatchObject({ set: { promptMeasureId: null } })
  })

  it('refuses a goal the caller does not own', async () => {
    owned()
    queue('goals', [])
    expect(await linkSeries(LINK)).toEqual({ error: 'Goal not found' })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('refuses an archived goal', async () => {
    owned()
    queue('goals', [{ archivedAt: new Date('2027-01-01T00:00:00Z') }])
    expect(await linkSeries(LINK)).toEqual({ error: 'Restore this goal to link habits' })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('refuses a series the caller does not own', async () => {
    owned()
    queue('eventSeries', [])
    expect(await linkSeries(LINK)).toEqual({ error: 'Habit not found' })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('refuses a prompt measure the caller does not own', async () => {
    owned()
    queue('measures', [])
    expect(await linkSeries({ ...LINK, promptMeasureId: MEASURE_ID })).toEqual({
      error: 'Measure not found',
    })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('refuses a new link past the per-goal cap', async () => {
    const full = Array.from({ length: MAX_LINKS_PER_GOAL }, (_, i) => ({ seriesId: `s-${i}` }))
    owned(full)
    expect(await linkSeries(LINK)).toEqual({
      error: `A goal can have ${MAX_LINKS_PER_GOAL} linked habits`,
    })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('still updates an existing link when the goal is at the cap', async () => {
    const full = Array.from({ length: MAX_LINKS_PER_GOAL - 1 }, (_, i) => ({ seriesId: `s-${i}` }))
    owned([...full, { seriesId: SERIES_ID }])
    expect(await linkSeries(LINK)).toHaveProperty('data')
    expect(m.values).toHaveBeenCalled()
  })

  it('reads a skipped upsert (another owner) as not found', async () => {
    owned()
    m.returning.mockResolvedValueOnce([])
    expect(await linkSeries(LINK)).toEqual({ error: 'Goal not found' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('logs and reports a failed write', async () => {
    owned()
    m.returning.mockRejectedValueOnce(new Error('db down'))
    expect(await linkSeries(LINK)).toEqual({ error: 'Failed to link habit' })
    expect(logger.error).toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('unlinkSeries', () => {
  it('refuses a signed-out caller', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await unlinkSeries(LINK)).toEqual({ error: 'Unauthorized' })
    expect(m.deleteWhere).not.toHaveBeenCalled()
  })

  it('rejects a userId key (strict)', async () => {
    expect(await unlinkSeries({ ...LINK, userId: USER })).toHaveProperty('error')
    expect(m.deleteWhere).not.toHaveBeenCalled()
  })

  it('deletes the caller own link only', async () => {
    expect(await unlinkSeries(LINK)).toEqual({ data: LINK })
    expect(m.deleteWhere).toHaveBeenCalledWith({
      and: [
        { eq: ['goalSeriesLinks.goalId', GOAL_ID] },
        { inArray: ['goalSeriesLinks.seriesId', [SERIES_ID]] },
        { eq: ['goalSeriesLinks.userId', USER] },
      ],
    })
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('also unlinks the series merged into it, at any depth, reading only the caller’s', async () => {
    queue('eventSeries', [
      { id: SOURCE_ID, mergedIntoId: SERIES_ID },
      { id: DEEPER_ID, mergedIntoId: SOURCE_ID },
      { id: ELSEWHERE_ID, mergedIntoId: UNRELATED_ID },
    ])

    expect(await unlinkSeries(LINK)).toEqual({ data: LINK })

    expect(m.wheres).toEqual([
      {
        table: 'eventSeries',
        where: {
          and: [{ eq: ['eventSeries.userId', USER] }, { isNotNull: 'eventSeries.mergedIntoId' }],
        },
      },
    ])
    expect(m.deleteWhere).toHaveBeenCalledWith({
      and: [
        { eq: ['goalSeriesLinks.goalId', GOAL_ID] },
        { inArray: ['goalSeriesLinks.seriesId', [SERIES_ID, SOURCE_ID, DEEPER_ID]] },
        { eq: ['goalSeriesLinks.userId', USER] },
      ],
    })
  })

  it('unlinks only a merged-away series itself, never the series it went into', async () => {
    queue('eventSeries', [{ id: SERIES_ID, mergedIntoId: UNRELATED_ID }])

    expect(await unlinkSeries(LINK)).toEqual({ data: LINK })

    expect(m.deleteWhere).toHaveBeenCalledWith({
      and: [
        { eq: ['goalSeriesLinks.goalId', GOAL_ID] },
        { inArray: ['goalSeriesLinks.seriesId', [SERIES_ID]] },
        { eq: ['goalSeriesLinks.userId', USER] },
      ],
    })
  })

  it('reports a missing link', async () => {
    m.returning.mockResolvedValueOnce([])
    expect(await unlinkSeries(LINK)).toEqual({ error: 'Link not found' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('logs a failed delete', async () => {
    m.returning.mockRejectedValueOnce(new Error('db down'))
    expect(await unlinkSeries(LINK)).toEqual({ error: 'Failed to unlink habit' })
    expect(logger.error).toHaveBeenCalled()
  })

  it('refuses a signed-out caller before reading any series', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await unlinkSeries(LINK)
    expect(m.wheres).toEqual([])
  })
})

describe('module shape', () => {
  it('is a server-action module exporting only async functions', async () => {
    const source = readFileSync(join(__dirname, 'goal-links.ts'), 'utf8')
    expect(source.startsWith("'use server'")).toBe(true)
    const mod = await import('./goal-links')
    for (const value of Object.values(mod)) {
      expect(value).toBeTypeOf('function')
      expect((value as () => unknown).constructor.name).toBe('AsyncFunction')
    }
  })
})
