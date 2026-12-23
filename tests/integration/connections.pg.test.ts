import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// `connections` (cybond-specs#63) on a real Postgres: its rules, the copy of a
// calendar connected before the table existed, and what a disconnect leaves.
// Every read, write and lock runs against Postgres; nothing is mocked but
// `server-only`.

vi.mock('server-only', () => ({}))

import { createCipheriv } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, connections, users } from '@/db/schema'
import { syncGoogleAccount } from '@/lib/google-account-sync'
import { decryptToken, encryptToken } from '@/lib/token-crypto'
import {
  deleteGoogleConnection,
  deleteOutlookConnection,
  getConnection,
  markReconnectNeeded,
  saveAccessToken,
  saveConnection,
  saveRotatedTokens,
  type NewConnection,
} from '@/server/connections/store'
import { getCalendarConnection } from '@/server/queries/google-calendar-connection'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '93000000-0000-4000-8000-000000000631'
const OTHER = '93000000-0000-4000-8000-000000000632'
const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const IDENTITY_SCOPE = 'openid email profile'
const CONNECTED_SCOPE = `${IDENTITY_SCOPE} ${OWNED}`
const ACCOUNT = 'google-631'
const EXPIRY = new Date('2030-03-17T17:46:40Z')
const GCM_IV_BYTES = 12

/** A valid ciphertext under another key: what a rotated TOKEN_ENC_KEY leaves behind. */
function encryptUnderOtherKey(plain: string): string {
  const iv = Buffer.alloc(GCM_IV_BYTES, 4)
  const cipher = createCipheriv('aes-256-gcm', Buffer.alloc(32, 9), iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag().toString('base64')
  return `v1:${iv.toString('base64')}:${tag}:${data.toString('base64')}`
}

async function signInRow(
  fields: Partial<typeof accounts.$inferInsert> = {},
  userId = OWNER,
): Promise<void> {
  await db.insert(accounts).values({
    userId,
    type: 'oidc',
    provider: 'google',
    providerAccountId: ACCOUNT,
    scope: CONNECTED_SCOPE,
    ...fields,
  })
}

const readSignIns = () => db.select().from(accounts).where(eq(accounts.userId, OWNER))
const readConnections = () => db.select().from(connections).where(eq(connections.userId, OWNER))

const grant: NewConnection = {
  userId: OWNER,
  provider: 'google',
  providerAccountId: ACCOUNT,
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresAt: EXPIRY,
  scopes: CONNECTED_SCOPE,
}

/**
 * Runs `locking` and `last` in one transaction that stays open for a second
 * between them, and answers once it is holding its locks.
 */
async function holding(
  locking: Batched,
  last: Batched,
): Promise<{ readonly committed: Promise<unknown> }> {
  const committed = db.batch([locking, db.execute(sql`SELECT pg_sleep(1)`), last])
  await expect
    .poll(async () => {
      const { rows } = await db.execute(
        sql`SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep'`,
      )
      return rows.length
    })
    .toBe(1)
  return { committed }
}
type Batched = Parameters<typeof db.batch>[0][number]

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-connections@example.test' },
    { id: OTHER, email: 'pg-connections-other@example.test' },
  ])
})

beforeEach(async () => {
  await db.delete(connections)
  await db.delete(accounts)
})

afterEach(() => {
  restoreFetch()
})

describe('the table', () => {
  const row = {
    userId: OWNER,
    provider: 'google',
    providerAccountId: ACCOUNT,
    refreshToken: 'v1:rt',
    scopes: CONNECTED_SCOPE,
  } as const
  const violating = (constraint: string) =>
    expect.objectContaining({ cause: expect.objectContaining({ constraint }) })

  it.each([
    ['an unknown provider', { provider: 'apple' }, 'connections_provider_valid'],
    ['a refresh token in the clear', { refreshToken: 'plain' }, 'connections_tokens_encrypted'],
    ['an access token in the clear', { accessToken: 'plain' }, 'connections_tokens_encrypted'],
    ['active without a refresh token', { refreshToken: null }, 'connections_status_matches_tokens'],
    [
      'reconnect_needed with a refresh token',
      { status: 'reconnect_needed' },
      'connections_status_matches_tokens',
    ],
    [
      'reconnect_needed with an access token',
      { status: 'reconnect_needed', refreshToken: null, accessToken: 'v1:at' },
      'connections_status_matches_tokens',
    ],
  ])('refuses %s', async (_label, change, constraint) => {
    const values = { ...row, ...change } as typeof connections.$inferInsert
    await expect(db.insert(connections).values(values)).rejects.toEqual(violating(constraint))
  })

  it('holds one connection per person per provider, and goes with its person', async () => {
    const gone = '93000000-0000-4000-8000-000000000633'
    await db.insert(users).values({ id: gone, email: 'pg-connections-gone@example.test' })
    await db.insert(connections).values([
      { ...row, userId: gone },
      { ...row, userId: gone, provider: 'outlook' },
    ])
    await expect(db.insert(connections).values({ ...row, userId: gone })).rejects.toEqual(
      violating('connections_user_provider_unq'),
    )
    await db.delete(users).where(eq(users.id, gone))
    expect(await db.select().from(connections)).toEqual([])
  })
})

describe('a calendar connected before the table existed', () => {
  it('is copied by the first read, re-encrypted, and leaves the sign-in as it was', async () => {
    await signInRow({ access_token: encryptToken('at'), refresh_token: encryptToken('rt') })
    const before = await readSignIns()
    const copied = await getConnection(OWNER, 'google')
    expect(copied).toMatchObject({
      providerAccountId: ACCOUNT,
      accessToken: null,
      expiresAt: null,
      scopes: CONNECTED_SCOPE,
      status: 'active',
    })
    expect(decryptToken(copied!.refreshToken!)).toBe('rt')
    expect(await readSignIns()).toEqual(before)
    expect((await getConnection(OWNER, 'google'))!.id).toBe(copied!.id)
    expect(await getCalendarConnection(OWNER)).toBe('connected')
  })

  it('encrypts a token saved before tokens were encrypted', async () => {
    await signInRow({ refresh_token: 'saved-in-the-clear' })
    const { refreshToken } = (await getConnection(OWNER, 'google'))!
    expect(refreshToken).toMatch(/^v1:/)
    expect(decryptToken(refreshToken!)).toBe('saved-in-the-clear')
  })

  it.each([
    ['cannot be read', encryptUnderOtherKey('rt')],
    ['is missing', null],
  ])('asks for a reconnect when its refresh token %s', async (_case, refreshToken) => {
    await signInRow({ access_token: encryptToken('at'), refresh_token: refreshToken })
    expect(await getConnection(OWNER, 'google')).toMatchObject({
      status: 'reconnect_needed',
      refreshToken: null,
    })
    expect(await getCalendarConnection(OWNER)).toBe('reconnect_needed')
  })

  it('takes the sign-in that still holds a refresh token when two have the scope', async () => {
    await signInRow({ providerAccountId: 'google-a' })
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('rt') })
    expect(await getConnection(OWNER, 'google')).toMatchObject({ providerAccountId: 'google-b' })
  })

  it('is no connection for a person who only signs in with Google, or for Outlook', async () => {
    await signInRow({ scope: IDENTITY_SCOPE, access_token: encryptToken('at') })
    expect(await getConnection(OWNER, 'google')).toBeNull()
    expect(await getCalendarConnection(OWNER)).toBe('not_connected')
    await db.update(accounts).set({ scope: CONNECTED_SCOPE })
    expect(await getConnection(OWNER, 'outlook')).toBeNull()
    expect(await readConnections()).toEqual([])
  })

  it('never reads another person’s sign-in', async () => {
    await signInRow({ refresh_token: encryptToken('rt') }, OTHER)
    expect(await getConnection(OWNER, 'google')).toBeNull()
  })

  it('is not copied back by a disconnect that lands just before the copy', async () => {
    await signInRow({ refresh_token: encryptToken('rt') })
    const ran = justBefore('INSERT INTO connections', () => deleteGoogleConnection(OWNER))
    expect(await getConnection(OWNER, 'google')).toBeNull()
    expect(ran()).toBe(true)
    expect(await readConnections()).toEqual([])
  })

  it('waits for a disconnect that is still running, then copies nothing', async () => {
    await signInRow({ refresh_token: encryptToken('rt') })
    const { committed } = await holding(
      db.update(accounts).set({ refresh_token: null, scope: IDENTITY_SCOPE }),
      db.delete(connections),
    )
    expect(await getConnection(OWNER, 'google')).toBeNull()
    await committed
    expect(await readConnections()).toEqual([])
  })

  it('is deleted by a disconnect that waits for a copy still running', async () => {
    await signInRow({ refresh_token: encryptToken('rt') })
    const { committed } = await holding(
      db.execute(sql`
        INSERT INTO connections
          (user_id, provider, provider_account_id, refresh_token, scopes, status)
        SELECT user_id, provider, provider_account_id, refresh_token, scope, 'active'
        FROM accounts FOR UPDATE`),
      db.execute(sql`SELECT 1`),
    )
    await deleteGoogleConnection(OWNER)
    await committed
    expect(await readConnections()).toEqual([])
  })

  it.each([
    ['scopes', { scope: IDENTITY_SCOPE }],
    ['refresh token', { refresh_token: 'v1:newer' }],
  ])('is not copied from a sign-in whose %s changed since the read', async (_what, change) => {
    await signInRow({ refresh_token: encryptToken('rt') })
    const ran = justBefore('INSERT INTO connections', () => db.update(accounts).set(change))
    expect(await getConnection(OWNER, 'google')).toBeNull()
    expect(ran()).toBe(true)
  })

  it('never overwrites a connect that lands just before the copy', async () => {
    await signInRow({ refresh_token: encryptToken('old') })
    const ran = justBefore('INSERT INTO connections', () =>
      saveConnection(grant, { replaceAccount: false }),
    )
    const connection = await getConnection(OWNER, 'google')
    expect(ran()).toBe(true)
    expect(decryptToken(connection!.refreshToken!)).toBe('refresh')
  })
})

describe('saveConnection', () => {
  it('stores a new grant encrypted', async () => {
    expect(await saveConnection(grant, { replaceAccount: false })).toBe(true)
    const [row] = await readConnections()
    expect(row).toMatchObject({ status: 'active', expiresAt: EXPIRY, scopes: CONNECTED_SCOPE })
    expect(decryptToken(row!.accessToken!)).toBe('access')
    expect(decryptToken(row!.refreshToken!)).toBe('refresh')
  })

  it('reconnects the same account in place', async () => {
    await saveConnection(grant, { replaceAccount: false })
    const [first] = await readConnections()
    await markReconnectNeeded({ id: first!.id, refreshToken: first!.refreshToken! })
    expect((await readConnections())[0]!.status).toBe('reconnect_needed')
    expect(await saveConnection(grant, { replaceAccount: false })).toBe(true)
    expect(await readConnections()).toMatchObject([{ id: first!.id, status: 'active' }])
  })

  it('refuses another account unless told to replace it', async () => {
    await saveConnection(grant, { replaceAccount: false })
    const before = await readConnections()
    const other = { ...grant, providerAccountId: 'google-other', refreshToken: 'other' }
    expect(await saveConnection(other, { replaceAccount: false })).toBe(false)
    expect(await readConnections()).toEqual(before)
    expect(await saveConnection(other, { replaceAccount: true })).toBe(true)
    expect(await readConnections()).toMatchObject([{ providerAccountId: 'google-other' }])
  })
})

describe('saveAccessToken', () => {
  it('stores a refreshed token only while the row holds the grant it came from', async () => {
    await saveConnection(grant, { replaceAccount: false })
    const [first] = await readConnections()
    const read = { id: first!.id, refreshToken: first!.refreshToken! }
    await saveAccessToken(read, 'refreshed', null)
    expect(decryptToken((await readConnections())[0]!.accessToken!)).toBe('refreshed')
    await saveConnection(grant, { replaceAccount: false })
    await saveAccessToken(read, 'from the old grant', null)
    expect(decryptToken((await readConnections())[0]!.accessToken!)).toBe('access')
  })
})

describe('saveRotatedTokens', () => {
  const rotated = { accessToken: 'access 2', refreshToken: 'refresh 2', expiresAt: null }

  it('stores both tokens once: the grant they came from is then gone', async () => {
    await saveConnection({ ...grant, provider: 'outlook' }, { replaceAccount: false })
    const [first] = await readConnections()
    const read = { id: first!.id, refreshToken: first!.refreshToken! }
    expect(await saveRotatedTokens(read, rotated)).toBe(true)
    expect(await saveRotatedTokens(read, { ...rotated, accessToken: 'late' })).toBe(false)
    const [row] = await readConnections()
    expect(decryptToken(row!.accessToken!)).toBe('access 2')
    expect(decryptToken(row!.refreshToken!)).toBe('refresh 2')
  })
})

describe('deleteOutlookConnection', () => {
  it('forgets one person’s Outlook and leaves everything else', async () => {
    await saveConnection(grant, { replaceAccount: false })
    await saveConnection({ ...grant, provider: 'outlook' }, { replaceAccount: false })
    await saveConnection(
      { ...grant, provider: 'outlook', userId: OTHER },
      { replaceAccount: false },
    )
    await deleteOutlookConnection(OWNER)
    expect(await getConnection(OWNER, 'outlook')).toBeNull()
    expect(await getConnection(OWNER, 'google')).toMatchObject({ provider: 'google' })
    expect(await getConnection(OTHER, 'outlook')).toMatchObject({ userId: OTHER })
  })
})

describe('deleteGoogleConnection', () => {
  it('forgets the calendar, keeps every sign-in, and leaves nothing to copy back', async () => {
    await signInRow({ access_token: encryptToken('at'), refresh_token: encryptToken('rt') })
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('b') })
    await signInRow({ providerAccountId: 'google-other', refresh_token: 'v1:keep' }, OTHER)
    await getConnection(OWNER, 'google')
    await saveConnection({ ...grant, provider: 'outlook' }, { replaceAccount: false })

    await deleteGoogleConnection(OWNER)

    const cleared = {
      access_token: null,
      refresh_token: null,
      expires_at: null,
      scope: IDENTITY_SCOPE,
    }
    const signIns = await readSignIns()
    expect(signIns).toHaveLength(2)
    for (const signIn of signIns) expect(signIn).toMatchObject(cleared)
    expect(await getConnection(OWNER, 'google')).toBeNull()
    expect(await readConnections()).toMatchObject([{ provider: 'outlook' }])
    const [other] = await db.select().from(accounts).where(eq(accounts.userId, OTHER))
    expect(other).toMatchObject({ refresh_token: 'v1:keep', scope: CONNECTED_SCOPE })
  })

  it('works for a person with no Google sign-in', async () => {
    await saveConnection(grant, { replaceAccount: false })
    expect((await deleteGoogleConnection(OWNER)).map(decryptToken)).toEqual(['refresh'])
    expect(await readConnections()).toEqual([])
  })

  it('hands back a grant to revoke for each Google account it forgot', async () => {
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('b') })
    await saveConnection(grant, { replaceAccount: false })
    const tokens = (await deleteGoogleConnection(OWNER)).map(decryptToken)
    expect(tokens.sort()).toEqual(['b', 'refresh'])
  })

  it('hands back nothing while another person has the same Google account connected', async () => {
    await saveConnection(grant, { replaceAccount: false })
    await saveConnection({ ...grant, userId: OTHER }, { replaceAccount: false })
    expect(await deleteGoogleConnection(OWNER)).toEqual([])
    expect(await getConnection(OTHER, 'google')).toMatchObject({ status: 'active' })
    expect((await deleteGoogleConnection(OTHER)).map(decryptToken)).toEqual(['refresh'])
  })

  it('hands back one grant between two people who disconnect at the same time', async () => {
    await saveConnection(grant, { replaceAccount: false })
    await saveConnection({ ...grant, userId: OTHER }, { replaceAccount: false })
    const tokens: string[] = []
    const ran = justBefore('delete from "connections"', async () => {
      tokens.push(...(await deleteGoogleConnection(OTHER)))
    })
    tokens.push(...(await deleteGoogleConnection(OWNER)))
    expect(ran()).toBe(true)
    expect(tokens.map(decryptToken)).toEqual(['refresh'])
  })

  it('hands back the grant of a reconnect that lands just before the delete', async () => {
    const ran = justBefore('delete from "connections"', () =>
      saveConnection({ ...grant, refreshToken: 'newer' }, { replaceAccount: false }),
    )
    expect((await deleteGoogleConnection(OWNER)).map(decryptToken)).toEqual(['newer'])
    expect(ran()).toBe(true)
  })

  it('counts neither a sign-in with no refresh token nor another provider', async () => {
    await signInRow({}, OTHER)
    await saveConnection(
      { ...grant, userId: OTHER, provider: 'outlook' },
      { replaceAccount: false },
    )
    await saveConnection(grant, { replaceAccount: false })
    expect((await deleteGoogleConnection(OWNER)).map(decryptToken)).toEqual(['refresh'])
  })

  it('counts a calendar not copied yet when its owner has only Outlook connected', async () => {
    await signInRow({ refresh_token: 'old' }, OTHER)
    await saveConnection(
      { ...grant, userId: OTHER, provider: 'outlook' },
      { replaceAccount: false },
    )
    await saveConnection(grant, { replaceAccount: false })
    expect(await deleteGoogleConnection(OWNER)).toEqual([])
  })

  it('counts another person’s calendar that is not copied yet, and no grant that stopped working', async () => {
    await signInRow({ refresh_token: encryptToken('theirs') }, OTHER)
    await saveConnection(grant, { replaceAccount: false })
    expect(await deleteGoogleConnection(OWNER)).toEqual([])

    const copied = (await getConnection(OTHER, 'google'))!
    await markReconnectNeeded({ id: copied.id, refreshToken: copied.refreshToken! })
    await saveConnection(grant, { replaceAccount: false })
    expect((await deleteGoogleConnection(OWNER)).map(decryptToken)).toEqual(['refresh'])
  })
})

describe('a Google sign-in while a connect is still a sign-in with more scopes', () => {
  const account = {
    provider: 'google',
    providerAccountId: ACCOUNT,
    type: 'oidc',
    access_token: 'new-at',
  } as const
  const signInOf = and(eq(accounts.provider, 'google'), eq(accounts.providerAccountId, ACCOUNT))

  it('becomes the connection when it granted the calendar', async () => {
    await signInRow({ scope: IDENTITY_SCOPE })
    await syncGoogleAccount({ ...account, refresh_token: 'new-rt', scope: CONNECTED_SCOPE })
    const [row] = await readConnections()
    expect(decryptToken(row!.refreshToken!)).toBe('new-rt')
  })

  it('never touches the connection when it is a plain sign-in', async () => {
    await signInRow({ refresh_token: encryptToken('rt') })
    await getConnection(OWNER, 'google')
    const before = await readConnections()
    await syncGoogleAccount({ ...account, scope: IDENTITY_SCOPE })
    expect(await readConnections()).toEqual(before)
    const [signIn] = await db.select().from(accounts).where(signInOf)
    expect(decryptToken(signIn!.access_token!)).toBe('new-at')
  })
})
