import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

// What the store sends for each case. tests/integration/connections.pg.test.ts
// proves the same store on a real Postgres, races included.

vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
const db = vi.hoisted(() => ({
  query: { connections: { findFirst: vi.fn() }, accounts: { findMany: vi.fn() } },
  execute: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  select: vi.fn(),
  delete: vi.fn(),
  batch: vi.fn(),
}))
vi.mock('@/db', () => ({ db }))

import { env } from '@/env'
import { accounts, connections } from '@/db/schema'
import { logger } from '@/lib/logger'
import { decryptToken, encryptToken } from '@/lib/token-crypto'
import {
  deleteGoogleConnection,
  deleteOutlookConnection,
  getConnection,
  markReconnectNeeded,
  saveAccessToken,
  saveConnection,
  saveRotatedTokens,
} from './store'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const CONNECTED_SCOPE = `openid email profile ${OWNED}`
const stored = { id: 'connection-1', status: 'active' }
const signIn = {
  providerAccountId: 'google-1',
  scope: CONNECTED_SCOPE,
  refresh_token: null as string | null,
}
const dialect = new PgDialect()
const set = vi.fn()
const where = vi.fn()

/** The answers of the two reads of Google accounts still in use: `accounts`, then `connections`. */
function inUse(uncopied: readonly object[], connected: readonly object[]): void {
  const answers = [uncopied, connected]
  // The subquery is built between them and is never awaited, so only an awaited read takes an answer.
  const read = { then: (resolve: (rows: unknown) => void) => resolve(answers.shift()) }
  db.select.mockReturnValue({ from: () => ({ where: () => read }) })
}

/** The copy's status and refresh token, as bound. */
function copied(): { status: unknown; refreshToken: unknown } {
  const { params } = dialect.sqlToQuery(db.execute.mock.lastCall![0] as SQL)
  return { refreshToken: params[0], status: params[1] }
}

beforeEach(() => {
  vi.resetAllMocks()
  set.mockReturnValue({ where })
  where.mockReturnValue('statement')
  db.update.mockReturnValue({ set })
  db.delete.mockReturnValue({ where })
})

describe('getConnection', () => {
  it('answers the stored row without looking at the sign-ins', async () => {
    db.query.connections.findFirst.mockResolvedValue(stored)
    expect(await getConnection('user-1', 'google')).toBe(stored)
    expect(db.query.accounts.findMany).not.toHaveBeenCalled()
  })

  it('never looks for Outlook among the sign-ins', async () => {
    expect(await getConnection('user-1', 'outlook')).toBeNull()
    expect(db.query.accounts.findMany).not.toHaveBeenCalled()
  })

  it.each([
    ['no Google sign-in', []],
    ['a sign-in without the calendar', [{ ...signIn, scope: 'openid' }]],
  ])('is null and copies nothing for %s', async (_case, rows) => {
    db.query.accounts.findMany.mockResolvedValue(rows)
    expect(await getConnection('user-1', 'google')).toBeNull()
    expect(db.execute).not.toHaveBeenCalled()
  })

  it('copies the sign-in that holds a refresh token, encrypted, then reads the row', async () => {
    db.query.connections.findFirst.mockResolvedValueOnce(undefined).mockResolvedValueOnce(stored)
    db.query.accounts.findMany.mockResolvedValue([signIn, { ...signIn, refresh_token: 'plain' }])
    expect(await getConnection('user-1', 'google')).toBe(stored)
    const { refreshToken, status } = copied()
    expect(status).toBe('active')
    expect(refreshToken).not.toBe('plain')
    expect(decryptToken(refreshToken as string)).toBe('plain')
  })

  it.each([
    ['is missing', null],
    ['cannot be read', 'v1:AAAA:AAAA:AAAA'],
  ])('copies a grant whose refresh token %s as reconnect_needed', async (_case, token) => {
    db.query.accounts.findMany.mockResolvedValue([{ ...signIn, refresh_token: token }])
    await getConnection('user-1', 'google')
    expect(copied()).toEqual({ status: 'reconnect_needed', refreshToken: null })
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('AAAA')
  })

  it('copies nothing and throws when TOKEN_ENC_KEY is misconfigured', async () => {
    const mutableEnv = env as { TOKEN_ENC_KEY: string }
    const good = mutableEnv.TOKEN_ENC_KEY
    db.query.accounts.findMany.mockResolvedValue([{ ...signIn, refresh_token: encryptToken('rt') }])
    mutableEnv.TOKEN_ENC_KEY = Buffer.alloc(16, 7).toString('base64')
    try {
      await expect(getConnection('user-1', 'google')).rejects.toThrow('TOKEN_ENC_KEY must decode')
    } finally {
      mutableEnv.TOKEN_ENC_KEY = good
    }
    expect(db.execute).not.toHaveBeenCalled()
  })
})

describe('saveConnection', () => {
  const grant = {
    userId: 'user-1',
    provider: 'google',
    providerAccountId: 'google-1',
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAt: null,
    scopes: CONNECTED_SCOPE,
  } as const
  const values = vi.fn()
  const onConflictDoUpdate = vi.fn()

  beforeEach(() => {
    db.insert.mockReturnValue({ values })
    values.mockReturnValue({ onConflictDoUpdate })
  })

  it('encrypts both tokens and refuses another account in its WHERE', async () => {
    onConflictDoUpdate.mockReturnValue({ returning: () => Promise.resolve([]) })
    expect(await saveConnection(grant, { replaceAccount: false })).toBe(false)
    const row = values.mock.lastCall![0] as Record<string, string>
    expect([row.accessToken, row.refreshToken].map((token) => decryptToken(token!))).toEqual([
      'at',
      'rt',
    ])
    const { setWhere } = onConflictDoUpdate.mock.lastCall![0] as { setWhere: SQL }
    expect(dialect.sqlToQuery(setWhere).params).toEqual(['google-1'])
  })

  it('takes over another account when told to', async () => {
    onConflictDoUpdate.mockReturnValue({ returning: () => Promise.resolve([{ id: 'c' }]) })
    expect(await saveConnection(grant, { replaceAccount: true })).toBe(true)
    expect(onConflictDoUpdate.mock.lastCall![0]).not.toHaveProperty('setWhere')
  })
})

describe('writes after a read', () => {
  const read = { id: 'connection-1', refreshToken: 'v1:as-read' }
  const guard = (): unknown[] => dialect.sqlToQuery(where.mock.lastCall![0] as SQL).params

  it('markReconnectNeeded drops the tokens only while the row holds the one read', async () => {
    await markReconnectNeeded(read)
    expect(set).toHaveBeenCalledWith({
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      status: 'reconnect_needed',
      updatedAt: expect.any(Date),
    })
    expect(guard()).toEqual(['connection-1', 'v1:as-read'])
  })

  it('saveAccessToken encrypts, under the same guard', async () => {
    const expiresAt = new Date('2027-01-04T13:00:00Z')
    await saveAccessToken(read, 'refreshed', expiresAt)
    const change = set.mock.lastCall![0] as { accessToken: string; expiresAt: Date }
    expect(decryptToken(change.accessToken)).toBe('refreshed')
    expect(change.expiresAt).toBe(expiresAt)
    expect(guard()).toEqual(['connection-1', 'v1:as-read'])
  })

  it.each([
    [true, [{ id: 'connection-1' }]],
    [false, []],
  ])('saveRotatedTokens encrypts both, under the same guard, and says %s', async (saved, rows) => {
    where.mockReturnValue({ returning: () => Promise.resolve(rows) })
    const expiresAt = new Date('2027-01-04T13:00:00Z')
    const tokens = { accessToken: 'new access', refreshToken: 'new refresh', expiresAt }
    expect(await saveRotatedTokens(read, tokens)).toBe(saved)
    const change = set.mock.lastCall![0] as Record<'accessToken' | 'refreshToken', string>
    expect(decryptToken(change.accessToken)).toBe('new access')
    expect(decryptToken(change.refreshToken)).toBe('new refresh')
    expect(change).toMatchObject({ expiresAt, updatedAt: expect.any(Date) })
    expect(guard()).toEqual(['connection-1', 'v1:as-read'])
  })
})

describe('deleteOutlookConnection', () => {
  it('deletes that person’s Outlook connection and touches no sign-in', async () => {
    await deleteOutlookConnection('user-1')
    expect(db.delete).toHaveBeenCalledExactlyOnceWith(connections)
    expect(dialect.sqlToQuery(where.mock.lastCall![0] as SQL).params).toEqual(['user-1', 'outlook'])
    expect(db.batch).not.toHaveBeenCalled()
    expect(db.update).not.toHaveBeenCalled()
  })
})

describe('deleteGoogleConnection', () => {
  const forget = vi.fn()
  /** The connection as the delete answers it: alone, or last in a batch. */
  function connected(rows = [{ account: 'google-1', token: 'v1:connection' as string | null }]) {
    forget.mockResolvedValue(rows)
    db.batch.mockResolvedValue([undefined, rows])
  }

  beforeEach(() => {
    db.delete.mockReturnValue({ where: () => ({ returning: forget }) })
    connected([])
    db.query.accounts.findMany.mockResolvedValue([])
    inUse([], [])
  })

  it('clears every Google sign-in, then the connection, in one transaction', async () => {
    db.query.accounts.findMany.mockResolvedValue([signIn, signIn])
    where.mockReturnValueOnce('clear 1').mockReturnValueOnce('clear 2')
    const statement = Promise.resolve([])
    forget.mockReturnValue(statement)
    expect(await deleteGoogleConnection('user-1')).toEqual([])
    expect(db.batch).toHaveBeenCalledWith(['clear 1', 'clear 2', statement])
    expect(db.update.mock.calls).toEqual([[accounts], [accounts]])
    expect(db.delete).toHaveBeenCalledWith(connections)
    expect(db.select).not.toHaveBeenCalled()
    expect(set).toHaveBeenCalledWith({
      access_token: null,
      refresh_token: null,
      expires_at: null,
      scope: 'openid email profile',
    })
  })

  it('deletes the connection alone when there is no Google sign-in', async () => {
    connected()
    expect(await deleteGoogleConnection('user-1')).toEqual(['v1:connection'])
    expect(db.batch).not.toHaveBeenCalled()
    expect(db.delete).toHaveBeenCalledWith(connections)
  })

  it('answers one token per Google account, the connection’s before its sign-in’s', async () => {
    connected()
    db.query.accounts.findMany.mockResolvedValue([
      { ...signIn, refresh_token: 'v1:sign-in' },
      { ...signIn, providerAccountId: 'google-2', refresh_token: 'v1:second' },
    ])
    expect(await deleteGoogleConnection('user-1')).toEqual(['v1:connection', 'v1:second'])
  })

  it('hands back nothing for a connection that had stopped working', async () => {
    connected([{ account: 'google-1', token: null }])
    expect(await deleteGoogleConnection('user-1')).toEqual([])
    expect(db.select).not.toHaveBeenCalled()
  })

  it('logs, and hands back nothing, when who else is connected cannot be read', async () => {
    connected()
    const err = new Error('db down')
    db.select.mockImplementation(() => {
      throw err
    })
    expect(await deleteGoogleConnection('user-1')).toEqual([])
    expect(logger.error).toHaveBeenCalledWith({ err, userId: 'user-1' }, expect.any(String))
  })

  it.each([
    ['connected', [], [{ id: 'google-1' }], []],
    ['connected and not copied yet', [{ id: 'google-1', scope: CONNECTED_SCOPE }], [], []],
    ['only a sign-in', [{ id: 'google-1', scope: 'openid' }], [], ['v1:connection']],
  ])('for an account that is elsewhere %s', async (_case, uncopied, others, revoked) => {
    connected()
    inUse(uncopied, others)
    expect(await deleteGoogleConnection('user-1')).toEqual(revoked)
  })
})
