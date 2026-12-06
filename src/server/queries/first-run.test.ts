import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// cybond-specs#16: the pending first run, read for the SESSION user only, in
// one query (the marker plus whether any event exists).

const mockLimit = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  users: {
    id: 'users.id',
    name: 'users.name',
    username: 'users.username',
    image: 'users.image',
    bio: 'users.bio',
    lastUsernameChangeAt: 'users.lastUsernameChangeAt',
    firstRunDoneAt: 'users.firstRunDoneAt',
  },
  events: { userId: 'events.userId' },
}))
vi.mock('drizzle-orm', () => ({
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))

import { auth } from '@/auth'
import { eq } from 'drizzle-orm'
import { events, users } from '@/db/schema'
import { getPendingFirstRun } from './first-run'

const NOW = new Date('2026-12-06T12:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Maya Rivera',
    username: 'maya_4821',
    image: 'https://example.test/maya.png',
    bio: 'Runner',
    lastUsernameChangeAt: null,
    firstRunDoneAt: null,
    hasEvents: false,
    ...overrides,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  vi.mocked(auth).mockResolvedValue({ user: { id: 'user-123' } } as never)
  mockLimit.mockResolvedValue([row()])
  mockWhere.mockReturnValue({ limit: mockLimit })
  mockFrom.mockReturnValue({ where: mockWhere })
  mockSelect.mockReturnValue({ from: mockFrom })
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('getPendingFirstRun', () => {
  it('returns null with no session and reads nothing', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await getPendingFirstRun()).toBeNull()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('reads the session user only', async () => {
    await getPendingFirstRun()
    expect(mockFrom).toHaveBeenCalledWith(users)
    expect(eq).toHaveBeenCalledWith(users.id, 'user-123')
    expect(mockLimit).toHaveBeenCalledWith(1)
  })

  it('asks the database whether the user has any event, in the same query', async () => {
    await getPendingFirstRun()
    const columns = mockSelect.mock.calls[0]![0] as Record<string, { text?: string }>
    expect(columns.hasEvents?.text).toMatch(/^exists \(select 1 from/)
  })

  // Drizzle renders a column inside sql`` unqualified in a one-table select, so a
  // correlated `events.user_id = users.id` became `"user_id" = "id"`, which
  // Postgres bound to events.id (text = uuid, a 500 for every new user). The
  // session id is a bound parameter instead.
  it('binds the events check to the session user id, not a correlated column', async () => {
    await getPendingFirstRun()
    const columns = mockSelect.mock.calls[0]![0] as Record<string, { values?: unknown[] }>
    expect(columns.hasEvents?.values).toEqual([events, events.userId, 'user-123'])
  })

  it('returns the profile a new user starts from', async () => {
    expect(await getPendingFirstRun()).toEqual({
      name: 'Maya Rivera',
      username: 'maya_4821',
      image: 'https://example.test/maya.png',
      bio: 'Runner',
      canRename: true,
    })
  })

  it('returns null once the first run was finished or skipped', async () => {
    mockLimit.mockResolvedValueOnce([row({ firstRunDoneAt: new Date('2026-12-01') })])
    expect(await getPendingFirstRun()).toBeNull()
  })

  it('returns null for a returning user who has events', async () => {
    mockLimit.mockResolvedValueOnce([row({ hasEvents: true })])
    expect(await getPendingFirstRun()).toBeNull()
  })

  it('returns null when the user row is gone', async () => {
    mockLimit.mockResolvedValueOnce([])
    expect(await getPendingFirstRun()).toBeNull()
  })

  it('cannot rename while the 14-day window from the last change is open', async () => {
    mockLimit.mockResolvedValueOnce([
      row({ lastUsernameChangeAt: new Date(NOW.getTime() - DAY_MS) }),
    ])
    expect(await getPendingFirstRun()).toMatchObject({ canRename: false })
  })
})
