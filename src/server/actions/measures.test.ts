import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  measureRows: [] as unknown[],
  selectWhere: vi.fn(),
  values: vi.fn(),
  returning: vi.fn(),
  deleteWhere: vi.fn(),
  joinOn: vi.fn(),
  set: vi.fn(),
  updateWhere: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('@/server/goal-writes', () => ({ deleteUnusedMeasure: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    select: () => {
      const where = (clause: unknown): unknown => {
        m.selectWhere(clause)
        return { limit: () => Promise.resolve(m.measureRows) }
      }
      return {
        from: () => ({
          where,
          innerJoin: (_table: unknown, on: unknown) => {
            m.joinOn(on)
            return { where }
          },
        }),
      }
    },
    update: () => ({
      set: (values: unknown) => {
        m.set(values)
        return {
          where: (where: unknown) => {
            m.updateWhere(where)
            return { returning: m.returning }
          },
        }
      },
    }),
    insert: () => ({
      values: (values: unknown) => {
        m.values(values)
        return { returning: m.returning }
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
vi.mock('@/db/schema', () => ({
  measures: { id: 'measures.id', userId: 'measures.userId', dimension: 'measures.dimension' },
  measureEntries: {
    id: 'measureEntries.id',
    userId: 'measureEntries.userId',
    measureId: 'measureEntries.measureId',
    localDate: 'measureEntries.localDate',
    occurredAt: 'measureEntries.occurredAt',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  sql: (text: readonly string[], ...params: unknown[]) => ({ sql: text.join('?'), params }),
}))

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { db } from '@/db'
import { deleteUnusedMeasure } from '@/server/goal-writes'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { NOTHING_SAVED } from '@/lib/refusals'
import { BACKFILL_ERROR, FUTURE_ENTRY_ERROR } from '@/lib/schemas/goals'
import {
  deleteMeasure,
  deleteMeasureEntry,
  logMeasureEntry,
  saveMeasureEntryChanges,
} from './measures'

const USER = 'user-1'
// 03:00 UTC on Dec 8 is still Monday Dec 7 in New York.
const NOW = new Date('2026-12-08T03:00:00Z')
const TODAY = '2026-12-07'
const MEASURE_ID = '11111111-1111-4111-8111-111111111111'
const ENTRY_ID = '44444444-4444-4444-8444-444444444444'
const ENTRY = { measureId: MEASURE_ID, value: 165, unit: 'lb', date: TODAY }

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  vi.mocked(getViewerTimeZone).mockResolvedValue('America/New_York')
  m.measureRows = [{ dimension: 'mass' }]
  m.returning.mockResolvedValue([{ id: ENTRY_ID }])
  vi.mocked(deleteUnusedMeasure).mockResolvedValue('deleted')
})

afterEach(() => {
  vi.useRealTimers()
})

describe('logMeasureEntry', () => {
  it('refuses a signed-out caller and a rate-limited one before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await logMeasureEntry(ENTRY)).toEqual({ error: 'Unauthorized' })
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await logMeasureEntry(ENTRY)).toEqual({ error: 'Too many requests' })
    expect(m.selectWhere).not.toHaveBeenCalled()
  })

  it('stores today’s entry canonically for the session user, stamped now', async () => {
    expect(await logMeasureEntry(ENTRY)).toEqual({ data: { id: ENTRY_ID } })
    expect(m.selectWhere).toHaveBeenCalledWith({
      and: [{ eq: ['measures.id', MEASURE_ID] }, { eq: ['measures.userId', USER] }],
    })
    expect(m.values).toHaveBeenCalledWith({
      userId: USER,
      measureId: MEASURE_ID,
      value: 165 * 0.45359237,
      localDate: TODAY,
      occurredAt: NOW,
      source: 'manual',
      note: null,
      createdAt: NOW,
      updatedAt: NOW,
    })
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
  })

  it('stamps a backfilled day at 12:00 in the viewer zone, with its note and source', async () => {
    await logMeasureEntry({ ...ENTRY, date: '2026-12-01', note: 'after travel', source: 'cy' })
    expect(m.values).toHaveBeenCalledWith(
      expect.objectContaining({
        localDate: '2026-12-01',
        occurredAt: new Date('2026-12-01T17:00:00Z'),
        note: 'after travel',
        source: 'cy',
      }),
    )
  })

  it('refuses a future day and one past the backfill window, from the server’s today', async () => {
    expect(await logMeasureEntry({ ...ENTRY, date: '2026-12-08' })).toEqual({
      error: FUTURE_ENTRY_ERROR,
    })
    expect(await logMeasureEntry({ ...ENTRY, date: '2025-12-06' })).toEqual({
      error: BACKFILL_ERROR,
    })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('rejects a userId key and a measure that is not the caller’s', async () => {
    expect(await logMeasureEntry({ ...ENTRY, userId: 'someone' })).toHaveProperty('error')
    m.measureRows = []
    expect(await logMeasureEntry(ENTRY)).toEqual({ error: 'Measure not found' })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('treats a client-sent cy source as a label on the caller’s own entry only', async () => {
    const CY_ENTRY = { ...ENTRY, source: 'cy' }
    expect(await logMeasureEntry({ ...CY_ENTRY, userId: 'someone' })).toHaveProperty('error')
    expect(m.selectWhere).not.toHaveBeenCalled()

    expect(await logMeasureEntry(CY_ENTRY)).toEqual({ data: { id: ENTRY_ID } })
    expect(m.selectWhere).toHaveBeenCalledWith({
      and: [{ eq: ['measures.id', MEASURE_ID] }, { eq: ['measures.userId', USER] }],
    })
    expect(m.values).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER, measureId: MEASURE_ID, source: 'cy' }),
    )

    // Another user's measure: the owner-bound read finds nothing and nothing is written.
    vi.clearAllMocks()
    m.measureRows = []
    expect(await logMeasureEntry(CY_ENTRY)).toEqual({ error: 'Measure not found' })
    expect(m.selectWhere).toHaveBeenCalledWith({
      and: [{ eq: ['measures.id', MEASURE_ID] }, { eq: ['measures.userId', USER] }],
    })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('refuses a unit that does not fit the measure', async () => {
    m.measureRows = [{ dimension: 'duration' }]
    expect(await logMeasureEntry(ENTRY)).toEqual({ error: 'This measure takes no unit' })
    expect(m.values).not.toHaveBeenCalled()
  })

  it('logs a failed write', async () => {
    m.returning.mockRejectedValueOnce(new Error('db down'))
    expect(await logMeasureEntry(ENTRY)).toEqual({ error: 'Failed to save entry' })
    expect(logger.error).toHaveBeenCalled()
  })

  it('still answers success when revalidatePath throws after the row is written', async () => {
    vi.mocked(revalidatePath).mockImplementationOnce(() => {
      throw new Error('cache down')
    })
    expect(await logMeasureEntry(ENTRY)).toEqual({ data: { id: ENTRY_ID } })
    expect(logger.error).toHaveBeenCalled()
  })

  it.each([
    ['auth', () => vi.mocked(auth).mockRejectedValueOnce(new Error('auth down'))],
    [
      'the viewer zone',
      () => vi.mocked(getViewerTimeZone).mockRejectedValueOnce(new Error('zone')),
    ],
    [
      'the measure read',
      () =>
        m.selectWhere.mockImplementationOnce(() => {
          throw new Error('db down')
        }),
    ],
  ])('says nothing was saved when %s fails before the write', async (_name, arrange) => {
    arrange()
    expect(await logMeasureEntry(ENTRY)).toEqual({ error: NOTHING_SAVED })
    expect(logger.error).toHaveBeenCalled()
    expect(m.values).not.toHaveBeenCalled()
  })
})

describe('saveMeasureEntryChanges', () => {
  const EDIT = { id: ENTRY_ID, value: { amount: 165, unit: 'lb' } }
  const KG = 165 * 0.45359237
  /** The order within the day: kept while the entry is on `date`, else `at`. */
  const restamped = (date: string, at: string): unknown => ({
    sql: 'case when ? = ? then ? else ?::timestamptz end',
    params: ['measureEntries.localDate', date, 'measureEntries.occurredAt', at],
  })
  const OWNED = {
    and: [{ eq: ['measureEntries.id', ENTRY_ID] }, { eq: ['measureEntries.userId', USER] }],
  }

  beforeEach(() => {
    m.measureRows = [{ localDate: TODAY, dimension: 'mass' }]
  })

  it('refuses a signed-out caller and a rate-limited one before any read', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await saveMeasureEntryChanges(EDIT)).toEqual({ error: 'Unauthorized' })
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await saveMeasureEntryChanges(EDIT)).toEqual({ error: 'Too many requests' })
    expect(m.selectWhere).not.toHaveBeenCalled()
  })

  it('reads the entry with its measure by id AND user, then updates by id AND user', async () => {
    expect(await saveMeasureEntryChanges(EDIT)).toEqual({ data: { id: ENTRY_ID } })
    expect(m.joinOn).toHaveBeenCalledWith({ eq: ['measures.id', 'measureEntries.measureId'] })
    expect(m.selectWhere).toHaveBeenCalledWith(OWNED)
    expect(m.updateWhere).toHaveBeenCalledWith({ and: [OWNED, undefined] })
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
  })

  it.each([
    ['the value', { value: { amount: 165, unit: 'lb' } }, { value: KG }],
    ['the note', { note: ' new scale ' }, { note: 'new scale' }],
    ['a note taken off', { note: '' }, { note: null }],
    [
      'the day',
      { date: '2026-12-01' },
      { localDate: '2026-12-01', occurredAt: restamped('2026-12-01', '2026-12-01T17:00:00.000Z') },
    ],
    [
      'today',
      { date: TODAY },
      { localDate: TODAY, occurredAt: restamped(TODAY, NOW.toISOString()) },
    ],
  ])('writes %s and names no other field', async (_name, change, written) => {
    await saveMeasureEntryChanges({ id: ENTRY_ID, ...change })
    const set = m.set.mock.calls[0]![0] as Record<string, unknown>
    // Drizzle writes no key that is undefined.
    const named = Object.fromEntries(Object.entries(set).filter(([, value]) => value !== undefined))
    expect(named).toEqual({ ...written, updatedAt: NOW })
  })

  it('writes nothing when nothing was changed', async () => {
    expect(await saveMeasureEntryChanges({ id: ENTRY_ID })).toEqual({ data: { id: ENTRY_ID } })
    expect(m.set).not.toHaveBeenCalled()
  })

  it('refuses a future day and one past the backfill window, from the server’s today', async () => {
    expect(await saveMeasureEntryChanges({ id: ENTRY_ID, date: '2026-12-08' })).toEqual({
      error: FUTURE_ENTRY_ERROR,
    })
    expect(await saveMeasureEntryChanges({ id: ENTRY_ID, date: '2025-12-06' })).toEqual({
      error: BACKFILL_ERROR,
    })
    expect(m.set).not.toHaveBeenCalled()
  })

  it('judges a day past the window by the day stored as it is written', async () => {
    const OLD_DAY = '2025-11-01'
    m.measureRows = [{ localDate: OLD_DAY, dimension: 'mass' }]
    const back = { id: ENTRY_ID, date: OLD_DAY }
    expect(await saveMeasureEntryChanges(back)).toEqual({ data: { id: ENTRY_ID } })
    expect(m.updateWhere).toHaveBeenCalledWith({
      and: [OWNED, { eq: ['measureEntries.localDate', OLD_DAY] }],
    })
    // Moved to another day between the read and the write.
    m.returning.mockResolvedValueOnce([])
    expect(await saveMeasureEntryChanges(back)).toEqual({ error: BACKFILL_ERROR })
  })

  it('refuses a userId key, an older page’s whole entry and one that is not the caller’s', async () => {
    expect(await saveMeasureEntryChanges({ ...EDIT, userId: 'someone' })).toHaveProperty('error')
    expect(
      await saveMeasureEntryChanges({ id: ENTRY_ID, ...ENTRY, note: 'as it was' }),
    ).toHaveProperty('error')
    expect(m.selectWhere).not.toHaveBeenCalled()
    m.measureRows = []
    expect(await saveMeasureEntryChanges(EDIT)).toEqual({ error: 'Entry not found' })
    expect(m.set).not.toHaveBeenCalled()
  })

  it('refuses a unit that does not fit the entry’s measure', async () => {
    m.measureRows = [{ localDate: TODAY, dimension: 'count' }]
    expect(await saveMeasureEntryChanges(EDIT)).toEqual({ error: 'This measure takes no unit' })
    expect(m.set).not.toHaveBeenCalled()
  })

  it('still answers success when revalidatePath throws after the row is updated', async () => {
    vi.mocked(revalidatePath).mockImplementationOnce(() => {
      throw new Error('cache down')
    })
    expect(await saveMeasureEntryChanges(EDIT)).toEqual({ data: { id: ENTRY_ID } })
    expect(logger.error).toHaveBeenCalled()
  })

  it('reports an entry gone before the write, and logs a failed write', async () => {
    m.returning.mockResolvedValueOnce([])
    expect(await saveMeasureEntryChanges(EDIT)).toEqual({ error: 'Entry not found' })
    m.returning.mockRejectedValueOnce(new Error('db down'))
    expect(await saveMeasureEntryChanges(EDIT)).toEqual({ error: 'Failed to save entry' })
    expect(logger.error).toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each([
    ['auth', () => vi.mocked(auth).mockRejectedValueOnce(new Error('auth down'))],
    [
      'the viewer zone',
      () => vi.mocked(getViewerTimeZone).mockRejectedValueOnce(new Error('zone')),
    ],
    [
      'the entry read',
      () =>
        m.selectWhere.mockImplementationOnce(() => {
          throw new Error('db down')
        }),
    ],
  ])('says nothing was saved when %s fails before the write', async (_name, arrange) => {
    arrange()
    expect(await saveMeasureEntryChanges(EDIT)).toEqual({ error: NOTHING_SAVED })
    expect(logger.error).toHaveBeenCalled()
    expect(m.set).not.toHaveBeenCalled()
  })
})

describe('deleteMeasureEntry', () => {
  it('says nothing was saved when auth fails before the delete', async () => {
    vi.mocked(auth).mockRejectedValueOnce(new Error('auth down'))
    expect(await deleteMeasureEntry({ id: ENTRY_ID })).toEqual({ error: NOTHING_SAVED })
    expect(logger.error).toHaveBeenCalled()
    expect(m.deleteWhere).not.toHaveBeenCalled()
  })

  it('deletes by id AND user', async () => {
    expect(await deleteMeasureEntry({ id: ENTRY_ID })).toEqual({ data: { id: ENTRY_ID } })
    expect(m.deleteWhere).toHaveBeenCalledWith({
      and: [{ eq: ['measureEntries.id', ENTRY_ID] }, { eq: ['measureEntries.userId', USER] }],
    })
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
  })

  it('still answers success when revalidatePath throws after the row is deleted', async () => {
    vi.mocked(revalidatePath).mockImplementationOnce(() => {
      throw new Error('cache down')
    })
    expect(await deleteMeasureEntry({ id: ENTRY_ID })).toEqual({ data: { id: ENTRY_ID } })
    expect(logger.error).toHaveBeenCalled()
  })

  it('refuses bad input, an unknown entry, a signed-out caller and a failed write', async () => {
    expect(await deleteMeasureEntry({ id: ENTRY_ID, userId: USER })).toHaveProperty('error')
    m.returning.mockResolvedValueOnce([])
    expect(await deleteMeasureEntry({ id: ENTRY_ID })).toEqual({ error: 'Entry not found' })
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await deleteMeasureEntry({ id: ENTRY_ID })).toEqual({ error: 'Unauthorized' })
    m.returning.mockRejectedValueOnce(new Error('db down'))
    expect(await deleteMeasureEntry({ id: ENTRY_ID })).toEqual({ error: 'Failed to delete entry' })
  })
})

describe('deleteMeasure', () => {
  const FAILED = { error: 'Failed to delete measure' }

  it('deletes an unused measure as the signed-in user, then refreshes the goals pages', async () => {
    expect(await deleteMeasure({ id: MEASURE_ID })).toEqual({ data: { id: MEASURE_ID } })
    expect(deleteUnusedMeasure).toHaveBeenCalledWith(db, { userId: USER, measureId: MEASURE_ID })
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
  })

  it('refuses a measure in use, and one that is not the caller’s', async () => {
    vi.mocked(deleteUnusedMeasure).mockResolvedValueOnce('in-use')
    expect(await deleteMeasure({ id: MEASURE_ID })).toEqual({
      error: 'This measure has entries or a goal uses it, so it cannot be deleted.',
    })
    vi.mocked(deleteUnusedMeasure).mockResolvedValueOnce('not-found')
    expect(await deleteMeasure({ id: MEASURE_ID })).toEqual({ error: 'Measure not found' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses bad input, a user id, a signed-out and a rate-limited caller before any write', async () => {
    expect(await deleteMeasure({ id: 'nope' })).toHaveProperty('error')
    expect(await deleteMeasure({ id: MEASURE_ID, userId: 'user-2' })).toHaveProperty('error')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await deleteMeasure({ id: MEASURE_ID })).toEqual({ error: 'Unauthorized' })
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await deleteMeasure({ id: MEASURE_ID })).toEqual({ error: 'Too many requests' })
    expect(deleteUnusedMeasure).not.toHaveBeenCalled()
  })

  it('answers an error instead of throwing when auth or the write fails', async () => {
    vi.mocked(auth).mockRejectedValueOnce(new Error('auth down'))
    expect(await deleteMeasure({ id: MEASURE_ID })).toEqual(FAILED)
    expect(deleteUnusedMeasure).not.toHaveBeenCalled()
    vi.mocked(deleteUnusedMeasure).mockRejectedValueOnce(new Error('db down'))
    expect(await deleteMeasure({ id: MEASURE_ID })).toEqual(FAILED)
    expect(logger.error).toHaveBeenCalledTimes(2)
  })

  it('still answers success when revalidatePath throws after the row is deleted', async () => {
    vi.mocked(revalidatePath).mockImplementationOnce(() => {
      throw new Error('cache down')
    })
    expect(await deleteMeasure({ id: MEASURE_ID })).toEqual({ data: { id: MEASURE_ID } })
    expect(logger.error).toHaveBeenCalled()
  })
})

describe('module boundary', () => {
  it("is a 'use server' file exporting only async functions", async () => {
    const source = readFileSync(join(__dirname, 'measures.ts'), 'utf8')
    expect(source.startsWith("'use server'")).toBe(true)
    const mod = await import('./measures')
    for (const value of Object.values(mod)) {
      expect(value).toBeTypeOf('function')
      expect((value as () => unknown).constructor.name).toBe('AsyncFunction')
    }
  })
})
