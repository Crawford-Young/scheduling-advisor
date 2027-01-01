import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockLimit = vi.hoisted(() => vi.fn())
const mockOrderBy = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockLimit }))
// `as` names the events subquery: its columns stand for themselves.
const mockAs = vi.hoisted(() =>
  vi.fn().mockReturnValue({ startAt: 'matches.startAt', place: 'matches.place' }),
)
const mockSqlAs = vi.hoisted(() => vi.fn().mockReturnValue('place'))
const mockWhere = vi.hoisted(() => vi.fn().mockReturnValue({ orderBy: mockOrderBy, as: mockAs }))
const mockFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))
const mockSearchUsers = vi.hoisted(() => vi.fn())
const mockAuth = vi.hoisted(() => vi.fn())
const mockRateLimit = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockRateLimit } }))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    title: 'events.title',
    description: 'events.description',
    location: 'events.location',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    allDay: 'events.allDay',
    seriesId: 'events.seriesId',
  },
  eventSeries: {
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
    title: 'eventSeries.title',
    description: 'eventSeries.description',
    tracked: 'eventSeries.tracked',
    mergedIntoId: 'eventSeries.mergedIntoId',
  },
  messages: { conversationId: 'messages.conversationId' },
  conversations: {
    id: 'conversations.id',
    userId: 'conversations.userId',
    title: 'conversations.title',
    deletedAt: 'conversations.deletedAt',
    expiresAt: 'conversations.expiresAt',
    updatedAt: 'conversations.updatedAt',
  },
}))
vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  ilike: vi.fn((col: unknown, val: unknown) => ({ op: 'ilike', col, val })),
  isNull: vi.fn((col: unknown) => ({ op: 'isNull', col })),
  isNotNull: vi.fn((col: unknown) => ({ op: 'isNotNull', col })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  not: vi.fn((condition: unknown) => ({ op: 'not', condition })),
  desc: vi.fn((col: unknown) => ({ op: 'desc', col })),
  sql: vi.fn((strings: TemplateStringsArray, ...vals: unknown[]) => ({
    op: 'sql',
    strings,
    vals,
    as: mockSqlAs,
  })),
}))
vi.mock('@/server/queries/profile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/queries/profile')>()),
  searchUsers: mockSearchUsers,
}))

import { globalSearch, searchUsersGlobal } from '@/server/actions/search'
import { isUnusedWalk } from '@/server/queries/walk-chats'
import { eq, ilike, isNull, isNotNull, gt, not } from 'drizzle-orm'

const EVENT_ROWS = [
  {
    id: 'ev-1',
    title: 'Dinner',
    startAt: new Date('2026-07-25T00:00:00Z'),
    endAt: new Date('2026-07-25T01:00:00Z'),
    allDay: false,
    location: null,
  },
]
const HABIT_ROWS = [{ id: 'ser-1', title: 'Dinner prep' }]
const REFLECTION_ROWS = [{ id: 'conv-1', title: 'Weekly review' }]

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: 'user-123' } })
  mockRateLimit.mockResolvedValue({ success: true })
  mockLimit
    .mockResolvedValueOnce(EVENT_ROWS)
    .mockResolvedValueOnce(HABIT_ROWS)
    .mockResolvedValueOnce(REFLECTION_ROWS)
  mockSearchUsers.mockResolvedValue([{ username: 'sam', name: 'Sam', image: null }])
})

describe('globalSearch', () => {
  it('returns Unauthorized when there is no session', async () => {
    mockAuth.mockResolvedValueOnce(null as never)
    expect(await globalSearch({ query: 'dinner' })).toEqual({ error: 'Unauthorized' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate limited', async () => {
    mockRateLimit.mockResolvedValueOnce({ success: false })
    expect(await globalSearch({ query: 'dinner' })).toEqual({ error: 'Too many requests' })
  })

  it('fails OPEN when the rate limiter is unreachable: reports it and still searches', async () => {
    mockRateLimit.mockRejectedValueOnce(new Error('upstash down'))
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const result = await globalSearch({ query: 'dinner' })
    expect(result).toHaveProperty('data')
    expect(mockSelect).toHaveBeenCalled()
    expect(reported).toHaveBeenCalledTimes(1)
    reported.mockRestore()
  })

  it('rejects a too-short query without querying the db', async () => {
    const result = await globalSearch({ query: 'a' })
    expect('error' in result).toBe(true)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('scopes all three queries to the session user and returns all three groups', async () => {
    const result = await globalSearch({ query: 'dinner' })
    expect(result).toEqual({
      data: { events: EVENT_ROWS, habits: HABIT_ROWS, reflections: REFLECTION_ROWS },
    })
    expect(vi.mocked(eq)).toHaveBeenCalledWith('events.userId', 'user-123')
    expect(vi.mocked(eq)).toHaveBeenCalledWith('eventSeries.userId', 'user-123')
    expect(vi.mocked(eq)).toHaveBeenCalledWith('conversations.userId', 'user-123')
    expect(mockLimit).toHaveBeenCalledTimes(3)
    expect(mockLimit).toHaveBeenCalledWith(8)
  })

  it('reads what an all-day event needs to be shown on its own day', async () => {
    await globalSearch({ query: 'dinner' })
    expect(mockSelect.mock.calls.flat()[0]).toMatchObject({
      startAt: 'events.startAt',
      endAt: 'events.endAt',
      allDay: 'events.allDay',
    })
  })

  it('searches only tracked series (habits) by title or description', async () => {
    await globalSearch({ query: 'dinner' })
    expect(vi.mocked(eq)).toHaveBeenCalledWith('eventSeries.tracked', true)
    expect(vi.mocked(ilike)).toHaveBeenCalledWith('eventSeries.title', '%dinner%')
    expect(vi.mocked(ilike)).toHaveBeenCalledWith('eventSeries.description', '%dinner%')
  })

  it('never finds a series merged into another (cybond-specs#57)', async () => {
    await globalSearch({ query: 'dinner' })
    expect(vi.mocked(isNull)).toHaveBeenCalledWith('eventSeries.mergedIntoId')
  })

  it('escapes LIKE metacharacters in the pattern', async () => {
    await globalSearch({ query: '50%_off' })
    expect(vi.mocked(ilike)).toHaveBeenCalledWith('events.title', '%50\\%\\_off%')
  })

  it('scopes the reflections query to live, non-deleted conversations and escapes the pattern', async () => {
    await globalSearch({ query: '50%_off' })
    expect(vi.mocked(isNull)).toHaveBeenCalledWith('conversations.deletedAt')
    expect(vi.mocked(gt)).toHaveBeenCalledWith('conversations.expiresAt', expect.any(Date))
    expect(vi.mocked(isNotNull)).toHaveBeenCalledWith('conversations.title')
    expect(vi.mocked(ilike)).toHaveBeenCalledWith('conversations.title', '%50\\%\\_off%')
  })

  // cybond-specs#5; which chats that is, on Postgres: tests/integration/session-walk.pg.test.ts.
  it('leaves out a walk-through nobody wrote in', async () => {
    await globalSearch({ query: 'walk' })
    expect(vi.mocked(not)).toHaveBeenCalledExactlyOnceWith(isUnusedWalk())
  })
})

describe('searchUsersGlobal', () => {
  it('returns Unauthorized when there is no session', async () => {
    mockAuth.mockResolvedValueOnce(null as never)
    expect(await searchUsersGlobal({ query: 'sam' })).toEqual({ error: 'Unauthorized' })
    expect(mockSearchUsers).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate limited', async () => {
    mockRateLimit.mockResolvedValueOnce({ success: false })
    expect(await searchUsersGlobal({ query: 'sam' })).toEqual({ error: 'Too many requests' })
  })

  it('rejects a too-short query', async () => {
    const result = await searchUsersGlobal({ query: 's' })
    expect('error' in result).toBe(true)
    expect(mockSearchUsers).not.toHaveBeenCalled()
  })

  it('delegates to searchUsers with the session user as viewer, no self-exclusion by default', async () => {
    const result = await searchUsersGlobal({ query: ' sam ' })
    expect(mockSearchUsers).toHaveBeenCalledWith('user-123', 'sam', { excludeSelf: false })
    expect(result).toEqual({ data: [{ username: 'sam', name: 'Sam', image: null }] })
  })

  it('passes excludeSelf through to searchUsers', async () => {
    await searchUsersGlobal({ query: 'sam', excludeSelf: true })
    expect(mockSearchUsers).toHaveBeenCalledWith('user-123', 'sam', { excludeSelf: true })
  })
})
