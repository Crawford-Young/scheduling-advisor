import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

// cybond-specs#15: generated default username, assigned at account creation
// and lazily for existing null-username users. It never stamps
// lastUsernameChangeAt, so the user's first setUsername change stays free.

const mockReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())
const mockFindFirst = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({
  db: { update: mockUpdate, query: { users: { findFirst: mockFindFirst } } },
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))

import { DrizzleQueryError } from 'drizzle-orm/errors'
import { NeonDbError } from '@neondatabase/serverless'
import { users } from '@/db/schema'
import { logger } from '@/lib/logger'
import { reportError, reportMessage } from '@/lib/report-error'
import { DEFAULT_USERNAME_SUFFIX_MAX, DEFAULT_USERNAME_SUFFIX_MIN } from '@/lib/default-username'
import {
  assignDefaultUsername,
  ensureDefaultUsername,
  randomUsernameSuffix,
} from '@/server/default-username'

const dialect = new PgDialect()

function uniqueViolation(): DrizzleQueryError {
  const neon = new NeonDbError('duplicate key value violates unique constraint')
  neon.code = '23505'
  return new DrizzleQueryError('update "users" ...', [], neon)
}

function sequence(...values: number[]): () => number {
  let i = 0
  return () => values[i++]!
}

beforeEach(() => {
  vi.clearAllMocks()
  mockReturning.mockReset()
  mockFindFirst.mockReset()
  mockUpdateWhere.mockReturnValue({ returning: mockReturning })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
})

describe('randomUsernameSuffix', () => {
  it('returns a 4-digit integer within the range', () => {
    for (let i = 0; i < 200; i++) {
      const n = randomUsernameSuffix()
      expect(Number.isInteger(n)).toBe(true)
      expect(n).toBeGreaterThanOrEqual(DEFAULT_USERNAME_SUFFIX_MIN)
      expect(n).toBeLessThanOrEqual(DEFAULT_USERNAME_SUFFIX_MAX)
    }
  })
})

describe('assignDefaultUsername', () => {
  it('writes name_1234 for the user and returns it', async () => {
    mockReturning.mockResolvedValueOnce([{ username: 'maya_4821' }])

    await expect(assignDefaultUsername('u1', 'Maya R.', sequence(4821))).resolves.toBe('maya_4821')
    expect(mockUpdate).toHaveBeenCalledWith(users)
    expect(logger.info).toHaveBeenCalledWith(
      { userId: 'u1', username: 'maya_4821' },
      'Default username assigned',
    )
  })

  it('sets ONLY the username: lastUsernameChangeAt stays null so the first change is free', async () => {
    mockReturning.mockResolvedValueOnce([{ username: 'maya_4821' }])

    await assignDefaultUsername('u1', 'Maya', sequence(4821))

    expect(mockUpdateSet).toHaveBeenCalledWith({ username: 'maya_4821' })
  })

  it('only writes a row for this user that still has no username', async () => {
    mockReturning.mockResolvedValueOnce([{ username: 'maya_4821' }])

    await assignDefaultUsername('u1', 'Maya', sequence(4821))

    const where = mockUpdateWhere.mock.calls[0]![0] as SQL
    const query = dialect.sqlToQuery(where)
    expect(query.sql).toBe('("users"."id" = $1 and "users"."username" is null)')
    expect(query.params).toEqual(['u1'])
  })

  it('returns null and writes nothing new when the user already has a username', async () => {
    mockReturning.mockResolvedValueOnce([])

    await expect(assignDefaultUsername('u1', 'Maya', sequence(4821))).resolves.toBeNull()
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(logger.info).not.toHaveBeenCalled()
  })

  it('retries with a new number when the name is taken', async () => {
    mockReturning
      .mockRejectedValueOnce(uniqueViolation())
      .mockResolvedValueOnce([{ username: 'maya_2002' }])

    await expect(assignDefaultUsername('u1', 'Maya', sequence(1001, 2002))).resolves.toBe(
      'maya_2002',
    )
    expect(mockUpdateSet).toHaveBeenNthCalledWith(1, { username: 'maya_1001' })
    expect(mockUpdateSet).toHaveBeenNthCalledWith(2, { username: 'maya_2002' })
    expect(reportError).not.toHaveBeenCalled()
  })

  it('gives up after 5 taken names, reports it and leaves the username null', async () => {
    mockReturning.mockRejectedValue(uniqueViolation())

    await expect(
      assignDefaultUsername('u1', 'Maya', sequence(1001, 1002, 1003, 1004, 1005, 1006)),
    ).resolves.toBeNull()
    expect(mockUpdate).toHaveBeenCalledTimes(5)
    expect(reportMessage).toHaveBeenCalledTimes(1)
  })

  it('reports any other database error and returns null, never throwing', async () => {
    const boom = new Error('db down')
    mockReturning.mockRejectedValueOnce(boom)

    await expect(assignDefaultUsername('u1', 'Maya', sequence(1001))).resolves.toBeNull()
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(boom)
  })

  it('falls back to user_NNNN when the name has nothing usable', async () => {
    mockReturning.mockResolvedValueOnce([{ username: 'user_5555' }])

    await assignDefaultUsername('u1', null, sequence(5555))

    expect(mockUpdateSet).toHaveBeenCalledWith({ username: 'user_5555' })
  })

  it('uses a random suffix by default', async () => {
    mockReturning.mockImplementationOnce(async () => [
      { username: (mockUpdateSet.mock.calls[0]![0] as { username: string }).username },
    ])

    const username = await assignDefaultUsername('u1', 'Maya')

    expect(username).toMatch(/^maya_\d{4}$/)
  })
})

describe('ensureDefaultUsername', () => {
  it('returns the stored username without writing', async () => {
    mockFindFirst.mockResolvedValueOnce({ username: 'chosen_name', name: 'Maya' })

    await expect(ensureDefaultUsername('u1')).resolves.toBe('chosen_name')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('assigns a default from the stored name when the username is null', async () => {
    mockFindFirst.mockResolvedValueOnce({ username: null, name: 'Maya R.' })
    mockReturning.mockImplementationOnce(async () => [
      { username: (mockUpdateSet.mock.calls[0]![0] as { username: string }).username },
    ])

    await expect(ensureDefaultUsername('u1')).resolves.toMatch(/^maya_\d{4}$/)
    expect(mockFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ columns: { username: true, name: true } }),
    )
  })

  it('returns null for a missing user without writing', async () => {
    mockFindFirst.mockResolvedValueOnce(undefined)

    await expect(ensureDefaultUsername('u1')).resolves.toBeNull()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})
