import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Insert: db.insert(userGear).select(build).onConflictDoNothing(target).returning(fields)
const mockInsertReturning = vi.hoisted(() => vi.fn())
const mockOnConflict = vi.hoisted(() => vi.fn().mockReturnValue({ returning: mockInsertReturning }))
const mockInsertSelect = vi.hoisted(() =>
  vi.fn().mockReturnValue({ onConflictDoNothing: mockOnConflict }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ select: mockInsertSelect }))
// Reads: db.select(fields).from(table).where(predicate), or .from(table).leftJoin(t, on).where(p)
const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockJoinedWhere = vi.hoisted(() => vi.fn())
const mockLeftJoin = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockJoinedWhere }))
const mockSelectFrom = vi.hoisted(() =>
  vi.fn().mockReturnValue({ where: mockSelectWhere, leftJoin: mockLeftJoin }),
)
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))
const mockDeleteWhere = vi.hoisted(() => vi.fn())
const mockDelete = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockDeleteWhere }))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: { insert: mockInsert, select: mockSelect, delete: mockDelete },
}))
vi.mock('@/db/schema', () => ({
  userGear: {
    id: 'userGear.id',
    userId: 'userGear.userId',
    name: 'userGear.name',
    nameKey: 'userGear.nameKey',
    activityGroup: 'userGear.activityGroup',
    seriesId: 'userGear.seriesId',
    createdAt: 'userGear.createdAt',
  },
  users: { id: 'users.id' },
  eventSeries: {
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
    title: 'eventSeries.title',
    usesGear: 'eventSeries.usesGear',
  },
}))
vi.mock('drizzle-orm', () => {
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
    as: (alias: string) => ({ op: 'sql', text: strings.join('?'), values, alias }),
  })
  return {
    and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
    eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
    count: vi.fn(() => ({ op: 'count' })),
    exists: vi.fn((query: unknown) => ({ op: 'exists', query })),
    sql,
  }
})

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/report-error'
import { revalidatePath } from 'next/cache'
import { eventSeries, userGear, users } from '@/db/schema'
import { GEAR_CAP_ERROR, GEAR_SERIES_UNAVAILABLE_ERROR, MAX_GEAR_ITEMS } from '@/lib/gear'
import { addGear, removeGear } from './gear'

const USER_ID = 'user-1'
const GEAR_ID = '5b0c1f0e-7a55-4b57-9d63-0d3c2a6f1e11'
const SERIES_ID = '0d9a3e52-4c1b-4f7e-9a51-6f2b8c3d4e5f'
const STORED = { id: GEAR_ID, name: 'Pull-Up Bar', seriesId: null }
const STORED_IN_SERIES = { ...STORED, seriesId: SERIES_ID }

/** The caller's own series of this id, marked as using gear: the only home an add may name. */
const SERIES_TAKING_GEAR = {
  op: 'and',
  args: [
    { op: 'eq', col: eventSeries.id, val: SERIES_ID },
    { op: 'eq', col: eventSeries.userId, val: USER_ID },
    { op: 'eq', col: eventSeries.usesGear, val: true },
  ],
}

function signIn(id: string | null = USER_ID): void {
  vi.mocked(auth).mockResolvedValue((id === null ? null : { user: { id } }) as never)
}

interface SqlCall {
  readonly op: string
  readonly text: string
  readonly values: readonly unknown[]
  readonly alias?: string
}

/**
 * Runs the builder `addGear` handed to `insert().select()` against a recording
 * query builder, and returns what the one statement selects, from where, and
 * under which predicate.
 */
function insertedSelect(): {
  readonly fields: Record<string, unknown>
  readonly from: unknown
  readonly where: { readonly op: string; readonly args: readonly unknown[] }
  readonly countFrom: unknown
  readonly countWhere: unknown
  readonly seriesFrom: unknown
  readonly seriesWhere: unknown
} {
  const build = mockInsertSelect.mock.calls[0]?.[0] as (qb: unknown) => unknown
  const record: Record<string, unknown> = {}
  const qb = {
    select: (fields: Record<string, unknown>) => {
      record.fields = fields
      return {
        from: (table: unknown) => {
          record.from = table
          return {
            where: (predicate: unknown) => {
              record.where = predicate
              return 'built'
            },
          }
        },
      }
    },
  }
  expect(build(qb)).toBe('built')
  // The count subquery was built with db.select(...).from(...).where(...).
  record.countFrom = mockSelectFrom.mock.calls[0]?.[0]
  record.countWhere = mockSelectWhere.mock.calls[0]?.[0]
  // The series guard, when a series is named, is the second subquery.
  record.seriesFrom = mockSelectFrom.mock.calls[1]?.[0]
  record.seriesWhere = mockSelectWhere.mock.calls[1]?.[0]
  return record as ReturnType<typeof insertedSelect>
}

beforeEach(() => {
  vi.clearAllMocks()
  signIn()
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  mockInsertReturning.mockResolvedValue([STORED])
  mockSelectWhere.mockResolvedValue([])
  mockJoinedWhere.mockResolvedValue([])
  mockDeleteWhere.mockResolvedValue(undefined)
})

describe('the module', () => {
  const source = readFileSync(join(__dirname, 'gear.ts'), 'utf8')

  it("is a 'use server' file whose only exports are async functions", () => {
    expect(source.startsWith("'use server'")).toBe(true)
    const exported = source.match(/^export\s+.*$/gm) ?? []
    expect(exported.length).toBe(2)
    for (const line of exported) expect(line).toMatch(/^export async function /)
  })

  it('no export takes a user id: each takes one unknown input', () => {
    expect(source).toMatch(/export async function addGear\(input: unknown\)/)
    expect(source).toMatch(/export async function removeGear\(input: unknown\)/)
    expect(addGear).toHaveLength(1)
    expect(removeGear).toHaveLength(1)
  })
})

describe('addGear', () => {
  it('refuses a signed-out caller before the limiter or any write', async () => {
    signIn(null)
    expect(await addGear({ name: 'bench' })).toEqual({
      error: 'Unauthorized',
      code: 'unauthorized',
    })
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses a caller over the rate limit before any write', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValue({ success: false } as never)
    expect(await addGear({ name: 'bench' })).toEqual({
      error: 'Too many requests',
      code: 'rate_limited',
    })
    expect(ratelimit.limit).toHaveBeenCalledWith(USER_ID)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('still saves when the limiter is down (fails open), and reports the outage', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValue(new Error('upstash down'))
    expect(await addGear({ name: 'bench' })).toEqual({ data: STORED })
    expect(reportError).toHaveBeenCalled()
    expect(mockInsert).toHaveBeenCalledWith(userGear)
  })

  it.each([
    ['a 41-character name', { name: 'a'.repeat(41) }],
    ['an empty name', { name: '' }],
    ['a name of spaces', { name: '   ' }],
    ['a name with a line break', { name: 'pull-up\nbar' }],
    ['a name with <', { name: '<bench' }],
    ['a series id that is not a uuid', { name: 'bench', seriesId: 'workout' }],
    ['a group, which is no longer sent', { name: 'bench', group: 'workout' }],
    ['a user id in the input', { name: 'bench', userId: 'user-2' }],
    ['no input', undefined],
  ])('refuses %s before any read or write', async (_label, input) => {
    const result = await addGear(input)
    expect(result).toEqual({ error: expect.any(String), code: 'invalid' })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockSelect).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('stores the cleaned name and its key under Other in one capped statement', async () => {
    expect(await addGear({ name: '  Pull-Up   Bar ' })).toEqual({ data: STORED })

    expect(mockInsert).toHaveBeenCalledTimes(1)
    expect(mockInsert).toHaveBeenCalledWith(userGear)
    const built = insertedSelect()
    // Every column, in the table's order; the owner is the session user's own row.
    expect(Object.keys(built.fields)).toEqual([
      'id',
      'userId',
      'name',
      'nameKey',
      'activityGroup',
      'seriesId',
      'createdAt',
    ])
    expect(built.fields.userId).toBe(users.id)
    expect((built.fields.name as SqlCall).values).toEqual(['Pull-Up Bar'])
    expect((built.fields.nameKey as SqlCall).values).toEqual(['pull-up bar'])
    // The old group is no longer where an item is shown: every new row says other.
    expect((built.fields.activityGroup as SqlCall).values).toEqual(['other'])
    expect((built.fields.seriesId as SqlCall).text).toBe('?::uuid')
    expect((built.fields.seriesId as SqlCall).values).toEqual([null])
    expect(built.from).toBe(users)

    // WHERE users.id = <session user> AND (count of that user's gear) < 50, and nothing else.
    expect(built.where.op).toBe('and')
    expect(built.where.args).toHaveLength(2)
    expect(built.where.args[0]).toEqual({ op: 'eq', col: users.id, val: USER_ID })
    const cap = built.where.args[1] as SqlCall
    expect(cap.text).toBe('(?) < ?')
    expect(cap.values[1]).toBe(MAX_GEAR_ITEMS)
    expect(built.countFrom).toBe(userGear)
    expect(built.countWhere).toEqual({ op: 'eq', col: userGear.userId, val: USER_ID })
    expect(built.seriesFrom).toBeUndefined()

    expect(mockOnConflict).toHaveBeenCalledWith({ target: [userGear.userId, userGear.nameKey] })
    expect(mockInsertReturning).toHaveBeenCalledWith({
      id: userGear.id,
      name: userGear.name,
      seriesId: userGear.seriesId,
    })
    expect(revalidatePath).toHaveBeenCalledWith('/me')
  })

  it('takes null as Other, the same as no series', async () => {
    expect(await addGear({ name: 'Pull-Up Bar', seriesId: null })).toEqual({ data: STORED })
    const built = insertedSelect()
    expect((built.fields.seriesId as SqlCall).values).toEqual([null])
    expect(built.where.args).toHaveLength(2)
  })

  it("files an item under a series only when the caller's own row of it is marked, in SQL", async () => {
    mockInsertReturning.mockResolvedValue([STORED_IN_SERIES])
    expect(await addGear({ name: 'Pull-Up Bar', seriesId: SERIES_ID })).toEqual({
      data: STORED_IN_SERIES,
    })

    const built = insertedSelect()
    expect((built.fields.seriesId as SqlCall).values).toEqual([SERIES_ID])
    expect((built.fields.activityGroup as SqlCall).values).toEqual(['other'])
    // The same statement: AND EXISTS (the caller's series of that id, with uses_gear).
    expect(built.where.args).toHaveLength(3)
    expect(built.where.args[2]).toEqual({ op: 'exists', query: expect.anything() })
    expect(built.seriesFrom).toBe(eventSeries)
    expect(built.seriesWhere).toEqual(SERIES_TAKING_GEAR)
    expect(revalidatePath).toHaveBeenCalledWith('/me')
  })

  it('refuses a name already listed, pointing at the marked series it is filed under', async () => {
    mockInsertReturning.mockResolvedValue([])
    mockJoinedWhere.mockResolvedValue([{ series: { id: SERIES_ID, title: 'Morning lift' } }])
    // The message names no section: the view words it with the name it shows that series by
    // (twins are numbered there), so the answer carries the series' id and plain title.
    expect(await addGear({ name: 'pull-up bar', seriesId: SERIES_ID })).toEqual({
      error: 'Already in your gear',
      code: 'duplicate',
      series: { id: SERIES_ID, title: 'Morning lift' },
    })
    // The re-read is bound to the session user and the key; the series only counts when it is
    // the caller's own and marked.
    expect(mockSelect).toHaveBeenLastCalledWith({
      series: { id: eventSeries.id, title: eventSeries.title },
    })
    expect(mockSelectFrom).toHaveBeenLastCalledWith(userGear)
    expect(mockLeftJoin).toHaveBeenCalledWith(eventSeries, {
      op: 'and',
      args: [
        { op: 'eq', col: eventSeries.id, val: userGear.seriesId },
        { op: 'eq', col: eventSeries.userId, val: USER_ID },
        { op: 'eq', col: eventSeries.usesGear, val: true },
      ],
    })
    expect(mockJoinedWhere).toHaveBeenLastCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: userGear.userId, val: USER_ID },
        { op: 'eq', col: userGear.nameKey, val: 'pull-up bar' },
      ],
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('points at no series for a name already listed under no marked series (Other)', async () => {
    mockInsertReturning.mockResolvedValue([])
    // drizzle reads a left join's nested object as null when the join found no row.
    mockJoinedWhere.mockResolvedValue([{ series: null }])
    expect(await addGear({ name: 'pull-up bar' })).toEqual({
      error: 'Already in your gear',
      code: 'duplicate',
      series: null,
    })
  })

  it('refuses a series that is not the caller’s or not marked, the same way for each', async () => {
    mockInsertReturning.mockResolvedValue([])
    mockSelectWhere.mockResolvedValue([])
    expect(await addGear({ name: 'rope', seriesId: SERIES_ID })).toEqual({
      error: GEAR_SERIES_UNAVAILABLE_ERROR,
      code: 'not_found',
    })
    expect(mockSelectFrom).toHaveBeenLastCalledWith(eventSeries)
    expect(mockSelectWhere).toHaveBeenLastCalledWith(SERIES_TAKING_GEAR)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses the 51st item with the cap message', async () => {
    mockInsertReturning.mockResolvedValue([])
    expect(await addGear({ name: 'rope' })).toEqual({ error: GEAR_CAP_ERROR, code: 'cap' })
    expect(GEAR_CAP_ERROR).toBe('You can list up to 50 items')
    // No series named, so none is looked up.
    expect(mockSelectFrom).not.toHaveBeenCalledWith(eventSeries)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses the 51st item with the cap message when its series does take gear', async () => {
    mockInsertReturning.mockResolvedValue([])
    mockSelectWhere.mockResolvedValue([{ id: SERIES_ID }])
    expect(await addGear({ name: 'rope', seriesId: SERIES_ID })).toEqual({
      error: GEAR_CAP_ERROR,
      code: 'cap',
    })
  })

  it('returns a plain failure, logged without the name, when the insert throws', async () => {
    mockInsertReturning.mockRejectedValue(new Error('db down'))
    expect(await addGear({ name: 'secret rope' })).toEqual({
      error: 'Failed to save gear',
      code: 'failed',
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls[0])).not.toContain('secret rope')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('returns a plain failure when the duplicate re-read throws', async () => {
    mockInsertReturning.mockResolvedValue([])
    mockJoinedWhere.mockRejectedValue(new Error('db down'))
    expect(await addGear({ name: 'rope' })).toEqual({
      error: 'Failed to save gear',
      code: 'failed',
    })
  })

  it('returns a plain failure when the series re-read throws', async () => {
    mockInsertReturning.mockResolvedValue([])
    mockSelectWhere.mockRejectedValue(new Error('db down'))
    expect(await addGear({ name: 'rope', seriesId: SERIES_ID })).toEqual({
      error: 'Failed to save gear',
      code: 'failed',
    })
  })
})

describe('removeGear', () => {
  it('refuses a signed-out caller before the limiter or any write', async () => {
    signIn(null)
    expect(await removeGear({ id: GEAR_ID })).toEqual({
      error: 'Unauthorized',
      code: 'unauthorized',
    })
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('refuses a caller over the rate limit before any write', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValue({ success: false } as never)
    expect(await removeGear({ id: GEAR_ID })).toEqual({
      error: 'Too many requests',
      code: 'rate_limited',
    })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('still removes when the limiter is down (fails open)', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValue(new Error('upstash down'))
    expect(await removeGear({ id: GEAR_ID })).toEqual({ data: { id: GEAR_ID } })
    expect(mockDelete).toHaveBeenCalledWith(userGear)
  })

  it.each([
    ['an id that is not a uuid', { id: 'bench' }],
    ['a user id in the input', { id: GEAR_ID, userId: 'user-2' }],
    ['no input', undefined],
  ])('refuses %s before any write', async (_label, input) => {
    expect(await removeGear(input)).toEqual({ error: expect.any(String), code: 'invalid' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('deletes only where the id AND the session user match', async () => {
    expect(await removeGear({ id: GEAR_ID })).toEqual({ data: { id: GEAR_ID } })
    expect(mockDelete).toHaveBeenCalledWith(userGear)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: userGear.id, val: GEAR_ID },
        { op: 'eq', col: userGear.userId, val: USER_ID },
      ],
    })
    expect(revalidatePath).toHaveBeenCalledWith('/me')
  })

  it('another user’s row id is bound to the caller, so it matches nothing: a quiet success', async () => {
    signIn('user-2')
    expect(await removeGear({ id: GEAR_ID })).toEqual({ data: { id: GEAR_ID } })
    const predicate = mockDeleteWhere.mock.calls[0]?.[0] as { args: readonly unknown[] }
    expect(predicate.args[1]).toEqual({ op: 'eq', col: userGear.userId, val: 'user-2' })
  })

  it('returns a plain failure when the delete throws', async () => {
    mockDeleteWhere.mockRejectedValue(new Error('db down'))
    expect(await removeGear({ id: GEAR_ID })).toEqual({
      error: 'Failed to remove gear',
      code: 'failed',
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
