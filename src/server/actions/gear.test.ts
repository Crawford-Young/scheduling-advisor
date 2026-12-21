import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Insert: one db.execute(sql`insert into ... select ...`), answered as neon-http answers: { rows }
const mockExecute = vi.hoisted(() => vi.fn())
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
  db: { execute: mockExecute, select: mockSelect, delete: mockDelete },
}))
vi.mock('@/db/schema', () => ({
  userGear: {
    id: { name: 'id' },
    userId: { name: 'user_id' },
    name: { name: 'name' },
    nameKey: { name: 'name_key' },
    activityGroup: { name: 'activity_group' },
    seriesId: { name: 'series_id' },
    createdAt: { name: 'created_at' },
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
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({
      op: 'sql',
      text: strings.join('?'),
      values,
    }),
    {
      identifier: (name: string) => ({ op: 'identifier', name }),
      join: (chunks: readonly unknown[]) => ({ op: 'join', chunks }),
    },
  )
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
/** The rows the insert hands back, under Postgres' own column names. */
const INSERTED = { rows: [{ id: GEAR_ID, name: 'Pull-Up Bar', series_id: null }] }
const INSERTED_IN_SERIES = { rows: [{ id: GEAR_ID, name: 'Pull-Up Bar', series_id: SERIES_ID }] }
const NOTHING_INSERTED = { rows: [] }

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
}

/** The skeleton of the insert: the table, its four columns, the caller's row, guards, conflict. */
const INSERT_TEXT =
  'insert into ? (?) select ?, ?::text, ?::text, ?::uuid from ? where ? ' +
  'on conflict (?) do nothing returning ?'
// Where the statement's values hold the series id and the guards.
const SERIES_AT = 5
const GUARDS_AT = 7

/** A column named bare, as the insert's column lists name them. */
function column(name: string): { readonly op: string; readonly name: string } {
  return { op: 'identifier', name }
}

function columns(...names: readonly string[]): { readonly op: string; readonly chunks: unknown } {
  return { op: 'join', chunks: names.map(column) }
}

/**
 * The one insert statement `addGear` sent: its text with every value a `?`
 * (whitespace folded), and its values in order.
 */
function insertStatement(): {
  readonly text: string
  readonly values: readonly unknown[]
  readonly countFrom: unknown
  readonly countWhere: unknown
  readonly seriesFrom: unknown
  readonly seriesWhere: unknown
} {
  expect(mockExecute).toHaveBeenCalledTimes(1)
  const statement = mockExecute.mock.calls[0]?.[0] as SqlCall
  return {
    text: statement.text.replace(/\s+/g, ' ').trim(),
    values: statement.values,
    // The count subquery was built with db.select(...).from(...).where(...).
    countFrom: mockSelectFrom.mock.calls[0]?.[0],
    countWhere: mockSelectWhere.mock.calls[0]?.[0],
    // The series guard, when a series is named, is the second subquery.
    seriesFrom: mockSelectFrom.mock.calls[1]?.[0],
    seriesWhere: mockSelectWhere.mock.calls[1]?.[0],
  }
}

/** The statement's WHERE: the guards, joined by and(). */
function guardsOf(values: readonly unknown[]): { readonly op: string; readonly args: unknown[] } {
  return values[GUARDS_AT] as { readonly op: string; readonly args: unknown[] }
}

beforeEach(() => {
  vi.clearAllMocks()
  signIn()
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  mockExecute.mockResolvedValue(INSERTED)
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
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('refuses a caller over the rate limit before any write', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValue({ success: false } as never)
    expect(await addGear({ name: 'bench' })).toEqual({
      error: 'Too many requests',
      code: 'rate_limited',
    })
    expect(ratelimit.limit).toHaveBeenCalledWith(USER_ID)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('still saves when the limiter is down (fails open), and reports the outage', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValue(new Error('upstash down'))
    expect(await addGear({ name: 'bench' })).toEqual({ data: STORED })
    expect(reportError).toHaveBeenCalled()
    expect(insertStatement().values[0]).toBe(userGear)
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
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockSelect).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('stores the cleaned name and its key under Other in one capped statement', async () => {
    expect(await addGear({ name: '  Pull-Up   Bar ' })).toEqual({ data: STORED })

    const statement = insertStatement()
    expect(statement.text).toBe(INSERT_TEXT)
    // Four columns named; never the old group column, which takes its default (#786).
    // The owner is the session user's own row; the name, key and series are bound values.
    const [table, named, owner, name, nameKey, seriesId, from] = statement.values
    expect(table).toBe(userGear)
    expect(named).toEqual(columns('user_id', 'name', 'name_key', 'series_id'))
    expect(owner).toBe(users.id)
    expect([name, nameKey, seriesId]).toEqual(['Pull-Up Bar', 'pull-up bar', null])
    expect(from).toBe(users)
    // Past the table itself, nothing in the statement names the old column.
    expect(JSON.stringify(statement.values.slice(1))).not.toContain('activity_group')

    // WHERE users.id = <session user> AND (count of that user's gear) < 50, and nothing else.
    const guards = guardsOf(statement.values)
    expect(guards.op).toBe('and')
    expect(guards.args).toHaveLength(2)
    expect(guards.args[0]).toEqual({ op: 'eq', col: users.id, val: USER_ID })
    const cap = guards.args[1] as SqlCall
    expect(cap.text).toBe('(?) < ?')
    expect(cap.values[1]).toBe(MAX_GEAR_ITEMS)
    expect(statement.countFrom).toBe(userGear)
    expect(statement.countWhere).toEqual({ op: 'eq', col: userGear.userId, val: USER_ID })
    expect(statement.seriesFrom).toBeUndefined()

    // ON CONFLICT (user_id, name_key) DO NOTHING RETURNING id, name, series_id.
    expect(statement.values.slice(GUARDS_AT + 1)).toEqual([
      columns('user_id', 'name_key'),
      columns('id', 'name', 'series_id'),
    ])
    expect(revalidatePath).toHaveBeenCalledWith('/me')
  })

  it('takes null as Other, the same as no series', async () => {
    expect(await addGear({ name: 'Pull-Up Bar', seriesId: null })).toEqual({ data: STORED })
    const statement = insertStatement()
    expect(statement.values[SERIES_AT]).toBeNull()
    expect(guardsOf(statement.values).args).toHaveLength(2)
  })

  it("files an item under a series only when the caller's own row of it is marked, in SQL", async () => {
    mockExecute.mockResolvedValue(INSERTED_IN_SERIES)
    expect(await addGear({ name: 'Pull-Up Bar', seriesId: SERIES_ID })).toEqual({
      data: STORED_IN_SERIES,
    })

    const statement = insertStatement()
    expect(statement.values[SERIES_AT]).toBe(SERIES_ID)
    // The same statement: AND EXISTS (the caller's series of that id, with uses_gear).
    const guards = guardsOf(statement.values)
    expect(guards.args).toHaveLength(3)
    expect(guards.args[2]).toEqual({ op: 'exists', query: expect.anything() })
    expect(statement.seriesFrom).toBe(eventSeries)
    expect(statement.seriesWhere).toEqual(SERIES_TAKING_GEAR)
    expect(revalidatePath).toHaveBeenCalledWith('/me')
  })

  it('refuses a name already listed, pointing at the marked series it is filed under', async () => {
    mockExecute.mockResolvedValue(NOTHING_INSERTED)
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
    mockExecute.mockResolvedValue(NOTHING_INSERTED)
    // drizzle reads a left join's nested object as null when the join found no row.
    mockJoinedWhere.mockResolvedValue([{ series: null }])
    expect(await addGear({ name: 'pull-up bar' })).toEqual({
      error: 'Already in your gear',
      code: 'duplicate',
      series: null,
    })
  })

  it('refuses a series that is not the caller’s or not marked, the same way for each', async () => {
    mockExecute.mockResolvedValue(NOTHING_INSERTED)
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
    mockExecute.mockResolvedValue(NOTHING_INSERTED)
    expect(await addGear({ name: 'rope' })).toEqual({ error: GEAR_CAP_ERROR, code: 'cap' })
    expect(GEAR_CAP_ERROR).toBe('You can list up to 50 items')
    // No series named, so none is looked up.
    expect(mockSelectFrom).not.toHaveBeenCalledWith(eventSeries)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses the 51st item with the cap message when its series does take gear', async () => {
    mockExecute.mockResolvedValue(NOTHING_INSERTED)
    mockSelectWhere.mockResolvedValue([{ id: SERIES_ID }])
    expect(await addGear({ name: 'rope', seriesId: SERIES_ID })).toEqual({
      error: GEAR_CAP_ERROR,
      code: 'cap',
    })
  })

  it('returns a plain failure, logged without the name, when the insert throws', async () => {
    mockExecute.mockRejectedValue(new Error('db down'))
    expect(await addGear({ name: 'secret rope' })).toEqual({
      error: 'Failed to save gear',
      code: 'failed',
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls[0])).not.toContain('secret rope')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('returns a plain failure when the duplicate re-read throws', async () => {
    mockExecute.mockResolvedValue(NOTHING_INSERTED)
    mockJoinedWhere.mockRejectedValue(new Error('db down'))
    expect(await addGear({ name: 'rope' })).toEqual({
      error: 'Failed to save gear',
      code: 'failed',
    })
  })

  it('returns a plain failure when the series re-read throws', async () => {
    mockExecute.mockResolvedValue(NOTHING_INSERTED)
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
