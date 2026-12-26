import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

// What the store sends for each case. tests/integration/connections.pg.test.ts
// proves the same store on a real Postgres, races included.

vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
const db = vi.hoisted(() => ({
  query: {
    connections: { findFirst: vi.fn() },
    accounts: { findFirst: vi.fn(), findMany: vi.fn() },
  },
  insert: vi.fn(),
  update: vi.fn(),
  select: vi.fn(),
  delete: vi.fn(),
  $with: vi.fn(),
  with: vi.fn(),
  batch: vi.fn(),
}))
vi.mock('@/db', () => ({ db }))
const stop = vi.hoisted(() => ({ deselectAll: vi.fn(), detachAll: vi.fn() }))
vi.mock('@/server/google-import/stop', () => stop)
vi.mock('@/server/person-lock', () => ({ lockPerson: (userId: string) => `lock ${userId}` }))

import { env } from '@/env'
import { accounts, connections } from '@/db/schema'
import { logger } from '@/lib/logger'
import { decryptToken, encryptToken } from '@/lib/token-crypto'
import {
  ConnectionStoreError,
  deleteOutlookConnection,
  dropGoogleGrants,
  forgetGoogleConnection,
  getConnection,
  isGoogleAccountHeld,
  isGoogleCalendarInUse,
  markGoogleAccountEnded,
  markReconnectNeeded,
  markRefreshRefused,
  readGoogleGrants,
  saveAccessToken,
  saveConnection,
  saveRotatedTokens,
  takeSignInCalendar,
} from './store'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const CONNECTED_SCOPE = `openid email profile ${OWNED}`
const UNREADABLE = 'v1:AAAA:AAAA:AAAA'
const signIn = {
  userId: 'user-1',
  provider: 'google',
  providerAccountId: 'google-1',
  scope: CONNECTED_SCOPE as string | null,
  access_token: null as string | null,
  refresh_token: null as string | null,
  expires_at: null as number | null,
}
const fingerprint = (token: string): string => createHash('sha256').update(token).digest('hex')
/** The first statement of every batch: the person whose rows it writes. */
const LOCK = 'lock user-1'
const dialect = new PgDialect()
const set = vi.fn()
const where = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  set.mockReturnValue({ where })
  where.mockReturnValue('statement')
  db.update.mockReturnValue({ set })
  db.delete.mockReturnValue({ where })
  stop.deselectAll.mockReturnValue('deselect')
  stop.detachAll.mockReturnValue(['detach'])
})

describe('getConnection', () => {
  const stored = {
    id: 'connection-1',
    userId: 'user-1',
    provider: 'google',
    providerAccountId: 'google-1',
    accessToken: null as string | null,
    refreshToken: null as string | null,
    expiresAt: null as Date | null,
    scopes: CONNECTED_SCOPE,
    status: 'active',
  }
  const gone = { accessToken: null, refreshToken: null, expiresAt: null }
  const readable = encryptToken('rt')
  const EXPIRY_SECONDS = 1_800_000_000
  const expiresAt = new Date('2027-01-15T08:00:00.000Z')

  it('answers a connection that works without looking at the sign-ins', async () => {
    const row = { ...stored, accessToken: encryptToken('at'), refreshToken: readable, expiresAt }
    db.query.connections.findFirst.mockResolvedValue(row)
    expect(await getConnection('user-1', 'google')).toEqual(row)
    expect(db.query.accounts.findMany).not.toHaveBeenCalled()
  })

  it('drops an access token it cannot read, so the next call refreshes it', async () => {
    const row = { ...stored, accessToken: UNREADABLE, refreshToken: readable, expiresAt }
    db.query.connections.findFirst.mockResolvedValue(row)
    expect(await getConnection('user-1', 'google')).toEqual({
      ...row,
      accessToken: null,
      expiresAt: null,
    })
  })

  it('never looks for Outlook among the sign-ins', async () => {
    expect(await getConnection('user-1', 'outlook')).toBeNull()
    expect(db.query.accounts.findMany).not.toHaveBeenCalled()
  })

  it.each([
    ['no Google sign-in', []],
    ['a sign-in without the calendar', [{ ...signIn, scope: 'openid', refresh_token: 'rt' }]],
    ['a sign-in with no scopes', [{ ...signIn, scope: null, refresh_token: 'rt' }]],
    ['a sign-in with an empty token', [{ ...signIn, refresh_token: '' }]],
  ])('is null for %s', async (_case, rows) => {
    db.query.accounts.findMany.mockResolvedValue(rows)
    expect(await getConnection('user-1', 'google')).toBeNull()
  })

  it('reads a calendar a sign-in connected where it is, and writes nothing', async () => {
    db.query.accounts.findMany.mockResolvedValue([
      { ...signIn, access_token: 'at', refresh_token: readable, expires_at: EXPIRY_SECONDS },
    ])
    expect(await getConnection('user-1', 'google')).toEqual({
      ...stored,
      id: null,
      accessToken: 'at',
      refreshToken: readable,
      expiresAt,
    })
    expect(db.insert).not.toHaveBeenCalled()
    expect(db.update).not.toHaveBeenCalled()
  })

  it.each([
    ['is missing', null, 0],
    ['cannot be read', UNREADABLE, 1],
  ])('asks for a reconnect when the refresh token %s', async (_case, token, warnings) => {
    db.query.accounts.findMany.mockResolvedValue([
      { ...signIn, access_token: 'at', refresh_token: token, expires_at: EXPIRY_SECONDS },
    ])
    expect(await getConnection('user-1', 'google')).toEqual({
      ...stored,
      ...gone,
      id: null,
      status: 'reconnect_needed',
    })
    expect(db.update).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledTimes(warnings)
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('AAAA')
  })

  it.each([
    ['one with no token', null],
    ['one that cannot be read', UNREADABLE],
  ])('prefers the sign-in that works to %s, in either order', async (_case, token) => {
    const broken = { ...signIn, refresh_token: token }
    const works = { ...signIn, providerAccountId: 'google-2', refresh_token: readable }
    for (const rows of [
      [broken, works],
      [works, broken],
    ]) {
      db.query.accounts.findMany.mockResolvedValue(rows)
      expect(await getConnection('user-1', 'google')).toMatchObject({
        providerAccountId: 'google-2',
        status: 'active',
      })
    }
  })

  it('answers the same one of two sign-ins that work, in either order', async () => {
    const first = { ...signIn, refresh_token: readable }
    const second = { ...first, providerAccountId: 'google-2' }
    for (const rows of [
      [first, second],
      [second, first],
    ]) {
      db.query.accounts.findMany.mockResolvedValue(rows)
      expect((await getConnection('user-1', 'google'))?.providerAccountId).toBe('google-1')
    }
  })

  it('answers the connection, working or not, over a sign-in that works', async () => {
    db.query.connections.findFirst.mockResolvedValue({ ...stored, status: 'reconnect_needed' })
    db.query.accounts.findMany.mockResolvedValue([{ ...signIn, refresh_token: readable }])
    expect(await getConnection('user-1', 'google')).toMatchObject({
      id: 'connection-1',
      status: 'reconnect_needed',
    })
    expect(db.query.accounts.findMany).not.toHaveBeenCalled()
  })

  it('throws when TOKEN_ENC_KEY is misconfigured', async () => {
    const mutableEnv = env as { TOKEN_ENC_KEY: string }
    const good = mutableEnv.TOKEN_ENC_KEY
    db.query.accounts.findMany.mockResolvedValue([{ ...signIn, refresh_token: readable }])
    mutableEnv.TOKEN_ENC_KEY = Buffer.alloc(16, 7).toString('base64')
    try {
      await expect(getConnection('user-1', 'google')).rejects.toThrow('TOKEN_ENC_KEY must decode')
    } finally {
      mutableEnv.TOKEN_ENC_KEY = good
    }
  })
})

describe('a query that fails', () => {
  const SECRET = 'refresh-token-in-the-clear'
  const quoting = (cause: unknown): Error =>
    new Error(`Failed query: insert … params: ${SECRET}`, { cause })
  const endless = new Error(SECRET)
  endless.cause = endless

  it.each([
    ['its SQLSTATE', quoting(Object.assign(new Error(SECRET), { code: '23514' })), '23514'],
    ['no SQLSTATE', quoting(Object.assign(new Error(SECRET), { code: SECRET })), null],
    ['no cause', new Error(SECRET), null],
    ['a cause that never ends', endless, null],
    ['nothing at all', null, null],
  ])('leaves here with %s and none of its values', async (_case, thrown, code) => {
    db.query.connections.findFirst.mockRejectedValue(thrown)
    const error: unknown = await getConnection('user-1', 'google').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ConnectionStoreError)
    expect(error).toMatchObject({ code })
    expect((error as Error).cause).toBeUndefined()
    expect(`${String(error)} ${(error as Error).stack} ${JSON.stringify(error)}`).not.toContain(
      SECRET,
    )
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
    onConflictDoUpdate.mockReturnValue({ returning: () => 'save' })
    db.select.mockReturnValue({ from: () => ({ where: () => sql`select 1` }) })
    db.batch.mockResolvedValue([[], [{ id: 'connection-1' }]])
    db.query.accounts.findMany.mockResolvedValue([])
  })

  it.each([
    ['stored', [{ id: 'connection-1' }], true],
    ['refused by its WHERE, for another account connected since the read', [], false],
  ])('encrypts both tokens, and says when it was %s', async (_case, rows, saved) => {
    db.batch.mockResolvedValue([[], rows])
    expect(await saveConnection(grant)).toBe(saved)
    // Nothing on record, and not an account they sign in with: picks were another's.
    expect(db.batch).toHaveBeenCalledExactlyOnceWith([LOCK, 'save', 'deselect', 'detach'])
    const row = values.mock.lastCall![0] as Record<string, string>
    expect([row.accessToken, row.refreshToken].map((token) => decryptToken(token!))).toEqual([
      'at',
      'rt',
    ])
    const { setWhere } = onConflictDoUpdate.mock.lastCall![0] as { setWhere: SQL }
    expect(dialect.sqlToQuery(setWhere).params).toEqual(['google-1'])
  })

  it('takes the calendar off the sign-in of the same account, only once it is stored', async () => {
    db.query.accounts.findMany.mockResolvedValue([signIn])
    where.mockReturnValueOnce('strip')
    expect(await saveConnection(grant)).toBe(true)
    expect(db.batch).toHaveBeenCalledExactlyOnceWith([LOCK, 'save', 'strip'])
    expect(set).toHaveBeenCalledExactlyOnceWith({
      access_token: null,
      refresh_token: null,
      expires_at: null,
      scope: 'openid email profile',
    })
    expect(dialect.sqlToQuery(where.mock.lastCall![0] as SQL).sql).toContain('exists')
  })

  it.each([
    ['takes the place of', 'reconnect_needed', 1, true],
    ['is refused over', 'active', 0, false],
  ] as const)(
    'the account the person signs in with %s another whose status is %s',
    async (_case, status, inserts, saved) => {
      db.query.accounts.findMany.mockResolvedValue([{ ...signIn, scope: 'openid' }])
      db.query.connections.findFirst.mockResolvedValue({
        id: 'connection-1',
        userId: 'user-1',
        provider: 'google',
        providerAccountId: 'google-2',
        accessToken: null,
        refreshToken: status === 'active' ? encryptToken('rt') : null,
        status,
      })
      expect(await saveConnection(grant)).toBe(saved)
      expect(db.insert).toHaveBeenCalledTimes(inserts)
      // The import from the account that was replaced stops with it.
      expect(db.batch.mock.calls).toEqual(saved ? [[[LOCK, 'save', 'deselect', 'detach']]] : [])
    },
  )

  it('refuses another account a sign-in has connected, and writes nothing', async () => {
    db.query.accounts.findMany.mockResolvedValue([{ ...signIn, providerAccountId: 'google-2' }])
    expect(await saveConnection(grant)).toBe(false)
    expect(db.insert).not.toHaveBeenCalled()
  })
})

describe('writes after a read', () => {
  const read = {
    id: 'connection-1',
    userId: 'user-1',
    providerAccountId: 'google-1',
    refreshToken: 'as-read',
  }
  const fromSignIn = { ...read, id: null }
  const guard = (): unknown[] => dialect.sqlToQuery(where.mock.lastCall![0] as SQL).params
  const CONNECTION_GUARD = ['connection-1', fingerprint('as-read')]
  const SIGN_IN_GUARD = ['user-1', 'google', 'google-1', fingerprint('as-read')]
  const expiresAt = new Date('2027-01-04T13:00:00.900Z')

  it('markReconnectNeeded drops a connection’s tokens while it holds the one read', async () => {
    await markReconnectNeeded(read)
    expect(db.update).toHaveBeenCalledExactlyOnceWith(connections)
    expect(set).toHaveBeenCalledWith({
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      status: 'reconnect_needed',
      updatedAt: expect.any(Date),
    })
    expect(guard()).toEqual(CONNECTION_GUARD)
  })

  it('markReconnectNeeded drops a sign-in’s tokens and keeps its scopes', async () => {
    await markReconnectNeeded(fromSignIn)
    expect(db.update).toHaveBeenCalledExactlyOnceWith(accounts)
    expect(set).toHaveBeenCalledWith({ access_token: null, refresh_token: null, expires_at: null })
    expect(guard()).toEqual(SIGN_IN_GUARD)
  })

  it('saveAccessToken encrypts, under the same guard', async () => {
    await saveAccessToken(read, 'refreshed', expiresAt)
    const change = set.mock.lastCall![0] as { accessToken: string; expiresAt: Date }
    expect(decryptToken(change.accessToken)).toBe('refreshed')
    expect(change.expiresAt).toBe(expiresAt)
    expect(guard()).toEqual(CONNECTION_GUARD)
  })

  it.each([
    ['in whole seconds', expiresAt, 1_799_067_600],
    ['not known', null, null],
  ])('saveAccessToken on a sign-in, with an expiry %s', async (_case, expiry, seconds) => {
    await saveAccessToken(fromSignIn, 'refreshed', expiry)
    const change = set.mock.lastCall![0] as { access_token: string; expires_at: number }
    expect(decryptToken(change.access_token)).toBe('refreshed')
    expect(change.expires_at).toBe(seconds)
    expect(guard()).toEqual(SIGN_IN_GUARD)
  })

  /** A connection whose refresh token is good once, as it was read. */
  const rotating = { ...read, updatedAt: new Date('2027-01-04T12:00:00.123Z') }

  // The time stays, for `saveRotatedTokens`: it says which grant was dropped.
  it('markRefreshRefused drops the tokens, under the same guard, and leaves the time', async () => {
    await markRefreshRefused(rotating)
    expect(db.update).toHaveBeenCalledExactlyOnceWith(connections)
    expect(set).toHaveBeenCalledWith({
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      status: 'reconnect_needed',
    })
    expect(guard()).toEqual(CONNECTION_GUARD)
  })

  it.each([
    [true, [{ id: 'connection-1' }]],
    [false, []],
  ])('saveRotatedTokens encrypts both, for the grant it read, and says %s', async (saved, rows) => {
    where.mockReturnValue({ returning: () => Promise.resolve(rows) })
    const expiresAt = new Date('2027-01-04T13:00:00Z')
    const tokens = { accessToken: 'new access', refreshToken: 'new refresh', expiresAt }
    expect(await saveRotatedTokens(rotating, tokens)).toBe(saved)
    const change = set.mock.lastCall![0] as Record<'accessToken' | 'refreshToken', string>
    expect(decryptToken(change.accessToken)).toBe('new access')
    expect(decryptToken(change.refreshToken)).toBe('new refresh')
    expect(change).toMatchObject({ expiresAt, status: 'active', updatedAt: expect.any(Date) })
    expect(guard()).toEqual([
      'connection-1',
      fingerprint('as-read'),
      // Or the row its refusal left.
      'connection-1',
      'reconnect_needed',
      '2027-01-04T12:00:00.123Z',
    ])
  })
})

describe('deleteOutlookConnection', () => {
  it('deletes that person’s Outlook connection and touches no sign-in', async () => {
    await deleteOutlookConnection('user-1')
    expect(db.delete).toHaveBeenCalledExactlyOnceWith(connections)
    expect(dialect.sqlToQuery(where.mock.lastCall![0] as SQL).params).toEqual(['user-1', 'outlook'])
    // The person's lock comes first, as in every batch over these rows.
    expect(db.batch.mock.lastCall![0][0]).toBe('lock user-1')
    expect(db.update).not.toHaveBeenCalled()
  })
})

describe('takeSignInCalendar', () => {
  const returning = vi.fn()
  const updates = { scope: 'brought' }
  const connection = { status: 'reconnect_needed', refreshToken: null }

  beforeEach(() => {
    db.query.accounts.findMany.mockResolvedValue([signIn])
    db.delete.mockReturnValue({ where: () => ({ returning }) })
    returning.mockReturnValue('forget')
    db.select.mockReturnValue({ from: () => ({ where: () => sql`select another` }) })
    db.batch.mockResolvedValue([[], undefined, undefined, []])
    db.query.connections.findFirst.mockResolvedValue(undefined)
  })

  it('drops the connection and the calendar of every other sign-in, tokens kept', async () => {
    db.query.accounts.findMany.mockResolvedValue([
      signIn,
      { ...signIn, providerAccountId: 'google-2' },
      { ...signIn, providerAccountId: 'google-3', scope: 'openid' },
    ])
    db.query.connections.findFirst.mockResolvedValue({
      ...connection,
      providerAccountId: 'google-2',
    })
    where.mockReturnValueOnce('store google-1').mockReturnValueOnce('strip google-2')
    expect(await takeSignInCalendar('user-1', 'google-1', updates)).toBeNull()
    expect(db.batch).toHaveBeenCalledExactlyOnceWith([
      LOCK,
      'deselect',
      'detach',
      'forget',
      'store google-1',
      'strip google-2',
    ])
    // The calendars picked so far came from the one in use before.
    expect(stop.deselectAll).toHaveBeenCalledWith('user-1', expect.any(Date), 'google', undefined)
    expect(set.mock.calls).toEqual([[updates], [{ scope: 'openid email profile' }]])
    expect(dialect.sqlToQuery(where.mock.lastCall![0] as SQL).params).toEqual([
      'user-1',
      'google',
      'google-2',
    ])
  })

  it.each([
    [
      'another account’s, to end at Google',
      null,
      'google-2',
      'v1:rt',
      { providerAccountId: 'google-2' },
    ],
    ['nothing for the same account, whose grant is in use', 'google-1', 'google-1', 'v1:rt', null],
    ['nothing for one that had stopped working', null, 'google-2', null, null],
  ])('answers %s', async (_case, inUse, providerAccountId, token, grant) => {
    db.query.accounts.findMany.mockResolvedValue([
      signIn,
      { ...signIn, providerAccountId: 'google-2', refresh_token: null },
    ])
    // None in use: the first read of the sign-ins is the one that looks for it.
    if (inUse === null) db.query.accounts.findMany.mockResolvedValueOnce([])
    db.query.connections.findFirst.mockResolvedValue(
      inUse ? { ...connection, providerAccountId: inUse } : undefined,
    )
    db.batch.mockResolvedValue([[], undefined, undefined, [{ providerAccountId, token }]])
    expect(await takeSignInCalendar('user-1', 'google-1', updates)).toEqual(
      grant && { ...grant, tokens: [{ token }] },
    )
    // The import stops only where the dropped connection was another account's,
    // whatever other sign-ins still have the calendar's scopes.
    const when = stop.deselectAll.mock.lastCall![3] as SQL
    expect(dialect.sqlToQuery(when).sql).toContain('select another')
    expect(stop.detachAll).toHaveBeenCalledWith(
      'user-1',
      expect.any(Date),
      { provider: 'google' },
      when,
    )
  })
})

describe('isGoogleAccountHeld', () => {
  it.each([
    ['nobody', undefined, undefined, false],
    ['a sign-in', { userId: 'user-2' }, undefined, true],
    ['a connection', undefined, { id: 'connection-2' }, true],
  ])('is right when it is held by %s', async (_case, account, connection, held) => {
    db.query.accounts.findFirst.mockResolvedValue(account)
    db.query.connections.findFirst.mockResolvedValue(connection)
    expect(await isGoogleAccountHeld('google-1')).toBe(held)
  })
})

describe('isGoogleCalendarInUse', () => {
  it.each([
    ['nobody', [], [], false],
    ['a connection', [], [{ id: 'connection-2' }], true],
    ['a sign-in that connected it', [{ scope: 'openid' }, { scope: CONNECTED_SCOPE }], [], true],
    ['a plain sign-in alone', [{ scope: 'openid' }], [], false],
  ])('is right when it is used by %s', async (_case, signIns, connected, inUse) => {
    const limit = () => Promise.resolve(connected)
    const read = Object.assign(Promise.resolve(signIns), { limit })
    db.select.mockReturnValue({ from: () => ({ where: () => read }) })
    expect(await isGoogleCalendarInUse('google-1')).toBe(inUse)
  })
})

describe('markGoogleAccountEnded', () => {
  it('takes the grant from the connections, then the sign-ins, in no one transaction', async () => {
    await markGoogleAccountEnded('google-1')
    expect(db.batch).not.toHaveBeenCalled()
    expect(db.update.mock.calls).toEqual([[connections], [accounts]])
    expect(set).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ status: 'reconnect_needed', refreshToken: null }),
    )
    expect(set).toHaveBeenNthCalledWith(2, expect.objectContaining({ refresh_token: null }))
    for (const [condition] of where.mock.calls as [SQL][]) {
      expect(dialect.sqlToQuery(condition).params).toContain('google-1')
    }
  })
})

describe('readGoogleGrants', () => {
  const connection = { providerAccountId: 'google-1', refreshToken: 'v1-connection' }

  const ACCESS = { token: 'at', isAccessToken: true }

  it.each([
    ['nothing', [], undefined],
    ['a connection that needs a reconnect', [], { ...connection, refreshToken: null }],
  ])('is empty for %s', async (_case, signIns, connected) => {
    db.query.accounts.findMany.mockResolvedValue(signIns)
    db.query.connections.findFirst.mockResolvedValue(connected)
    expect(await readGoogleGrants('user-1')).toEqual([])
  })

  it.each([
    ['both tokens', { refresh_token: 'rt', access_token: 'at' }, [{ token: 'rt' }, ACCESS]],
    ['the access token when there is no other', { access_token: 'at' }, [ACCESS]],
    ['the access token beside an emptied one', { refresh_token: '', access_token: 'at' }, [ACCESS]],
  ])('answers %s of a sign-in, as stored, and changes nothing', async (_case, tokens, held) => {
    db.query.accounts.findMany.mockResolvedValue([{ ...signIn, ...tokens }])
    expect(await readGoogleGrants('user-1')).toEqual([
      { providerAccountId: 'google-1', tokens: held },
    ])
    expect(db.update).not.toHaveBeenCalled()
    expect(db.batch).not.toHaveBeenCalled()
  })

  it('answers a sign-in with no token too, as one there is nothing to end with', async () => {
    db.query.accounts.findMany.mockResolvedValue([
      { ...signIn, access_token: 'at' },
      { ...signIn, providerAccountId: 'google-2', refresh_token: '' },
    ])
    expect(await readGoogleGrants('user-1')).toEqual([
      { providerAccountId: 'google-1', tokens: [ACCESS] },
      { providerAccountId: 'google-2', tokens: [] },
    ])
  })

  it('answers one per Google account, with the connection’s token first', async () => {
    db.query.accounts.findMany.mockResolvedValue([
      { ...signIn, refresh_token: 'rt', access_token: 'at' },
      { ...signIn, providerAccountId: 'google-2', scope: 'openid', access_token: 'at-2' },
    ])
    db.query.connections.findFirst.mockResolvedValue({ ...connection, refreshToken: UNREADABLE })
    expect(await readGoogleGrants('user-1')).toEqual([
      { providerAccountId: 'google-1', tokens: [{ token: UNREADABLE }, { token: 'rt' }, ACCESS] },
      { providerAccountId: 'google-2', tokens: [{ token: 'at-2', isAccessToken: true }] },
    ])
  })
})

describe('dropGoogleGrants', () => {
  const DROPPED = { providerAccountId: 'google-1', token: 'rt-connection' }
  const returning = vi.fn()
  const joined = vi.fn()
  /** What the statements after the lock answer: the connection, the calendars, the sign-ins left. */
  const answers = (
    connection: readonly unknown[],
    calendars: readonly unknown[] = [],
    left: readonly unknown[] = [],
  ) => db.batch.mockResolvedValue([[], connection, calendars, left])

  beforeEach(() => {
    const locked = { for: () => ({ as: () => ({ id: sql`before.id`, token: sql`before.token` }) }) }
    db.select.mockReturnValue({ from: () => ({ where: vi.fn(() => locked) }) })
    db.$with.mockReturnValue({ as: () => accounts })
    db.with.mockReturnValue({ update: db.update })
    set.mockReturnValue({ from: () => ({ where: joined }) })
    joined.mockReturnValue({ returning })
    returning.mockReturnValueOnce('drop').mockReturnValueOnce('clear')
    answers([])
  })

  it('clears the tokens alone, the connection’s and its sign-ins’, at once', async () => {
    expect(await dropGoogleGrants('user-1')).toEqual([])
    expect(db.batch).toHaveBeenCalledExactlyOnceWith([LOCK, 'drop', 'clear', expect.anything()])
    expect(set.mock.calls.map(([values]) => values)).toEqual([
      {
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        status: 'reconnect_needed',
        updatedAt: expect.any(Date),
      },
      { access_token: null, refresh_token: null, expires_at: null },
    ])
  })

  it('asks the write which sign-ins have a calendar: one with its scope, or a refresh token', async () => {
    await dropGoogleGrants('user-1')
    const { sql: text, params } = dialect.sqlToQuery(joined.mock.calls[1]![0] as SQL)
    expect(text).toContain(
      `("accounts"."refresh_token" <> $3 or $4 = any(string_to_array("accounts"."scope", ' ')))`,
    )
    expect(params).toEqual(['user-1', 'google', '', OWNED])
  })

  it('answers one grant per Google account, the connection’s token before its sign-in’s', async () => {
    answers(
      [DROPPED],
      [
        { ...signIn, refresh_token: 'rt-sign-in' },
        { ...signIn, providerAccountId: 'google-2', refresh_token: 'rt-second' },
        { ...signIn, providerAccountId: 'google-3', access_token: 'at-only' },
      ],
    )
    expect(await dropGoogleGrants('user-1')).toEqual([
      {
        providerAccountId: 'google-1',
        tokens: [{ token: 'rt-connection' }, { token: 'rt-sign-in' }],
      },
      { providerAccountId: 'google-2', tokens: [{ token: 'rt-second' }] },
      { providerAccountId: 'google-3', tokens: [{ token: 'at-only', isAccessToken: true }] },
    ])
  })

  it('adds the access token of a plain sign-in only to a grant it ends', async () => {
    answers(
      [DROPPED],
      [],
      [
        { ...signIn, access_token: 'at-sign-in' },
        { ...signIn, providerAccountId: 'google-2', access_token: 'at-plain' },
      ],
    )
    expect(await dropGoogleGrants('user-1')).toEqual([
      {
        providerAccountId: 'google-1',
        tokens: [{ token: 'rt-connection' }, { token: 'at-sign-in', isAccessToken: true }],
      },
    ])
  })

  it('answers nothing for an empty token, or a connection that had stopped working', async () => {
    answers(
      [{ ...DROPPED, token: null }],
      [{ ...signIn, providerAccountId: 'google-2', refresh_token: '' }],
      [{ ...signIn, access_token: 'at-plain' }],
    )
    expect(await dropGoogleGrants('user-1')).toEqual([])
  })
})

describe('forgetGoogleConnection', () => {
  it('removes the connection and the calendar scopes, only where no grant is held', async () => {
    db.query.accounts.findMany.mockResolvedValue([
      signIn,
      { ...signIn, providerAccountId: 'google-2', scope: 'openid' },
    ])
    where.mockReturnValueOnce('forget').mockReturnValueOnce('strip')
    await forgetGoogleConnection('user-1')
    expect(db.batch).toHaveBeenCalledExactlyOnceWith([LOCK, 'forget', 'strip'])
    expect(db.delete).toHaveBeenCalledExactlyOnceWith(connections)
    expect(set).toHaveBeenCalledExactlyOnceWith({ scope: 'openid email profile' })
    const [forgotten, stripped] = where.mock.calls.map(
      ([condition]) => dialect.sqlToQuery(condition as SQL).sql,
    )
    expect(forgotten).toContain('"connections"."refresh_token" is null')
    expect(stripped).toContain('"accounts"."refresh_token" is null')
  })
})
