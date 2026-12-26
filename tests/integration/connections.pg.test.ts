import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// `connections` (cybond-specs#63) on a real Postgres: its rules, a calendar
// that a sign-in connected, and what a disconnect leaves.
// Every read and write runs against Postgres; a disconnect and a connect of one
// Google account are in google-account-lock.pg.test.ts.

vi.mock('server-only', () => ({}))
vi.mock('@/lib/redis', () => ({ redis: { set: async () => 'OK', eval: async () => 1 } }))

import { createCipheriv } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  accounts,
  connections,
  googleEventLinks,
  googleImportCalendars,
  sessions,
  users,
} from '@/db/schema'
import { env } from '@/env'
import { syncGoogleAccount } from '@/lib/google-account-sync'
import { decryptToken, encryptToken } from '@/lib/token-crypto'
import { deleteAccountRows } from '@/server/account-delete/rows'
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
  saveAccessToken,
  saveConnection,
  saveRotatedTokens,
  type Connection,
  type NewConnection,
  type ReadConnection,
  type RotatingRead,
} from '@/server/connections/store'
import { getCalendarConnection } from '@/server/queries/google-calendar-connection'
import { resetDatabase } from '../e2e/support/database'
import { holdAfter, justBefore, recordSql, restoreFetch } from './support/race'
import { sideBySide, untilHeld } from './support/side-by-side'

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

/** A connection with a grant, as the write that follows its read names it. */
function asRead(connection: Connection | null): ReadConnection {
  const { id, userId, providerAccountId, refreshToken } = connection!
  return { id, userId, providerAccountId, refreshToken: refreshToken! }
}

/** A disconnect with no import to stop: the tokens it hands back to revoke, in the clear. */
async function forget(userId: string): Promise<string[]> {
  const grants = await dropGoogleGrants(userId)
  await forgetGoogleConnection(userId)
  return grants.flatMap(({ tokens }) => tokens.map(({ token }) => decryptToken(token)))
}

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

describe('a calendar that a sign-in connected', () => {
  const WRITES = /^\s*(?:insert|update|delete)/i

  it.each([
    ['encrypted', encryptToken('rt')],
    ['saved before tokens were encrypted', 'saved-in-the-clear'],
  ])('is read where it is, and written nowhere: a token %s', async (_case, refreshToken) => {
    const accessToken = encryptToken('at')
    const expires_at = EXPIRY.getTime() / 1000
    await signInRow({ access_token: accessToken, refresh_token: refreshToken, expires_at })
    const statements = recordSql()
    expect(await getConnection(OWNER, 'google')).toEqual({
      id: null,
      userId: OWNER,
      provider: 'google',
      providerAccountId: ACCOUNT,
      accessToken,
      refreshToken,
      expiresAt: EXPIRY,
      scopes: CONNECTED_SCOPE,
      status: 'active',
    })
    expect(await getCalendarConnection(OWNER)).toBe('connected')
    expect(statements.length).toBeGreaterThan(0)
    expect(statements.filter((statement) => WRITES.test(statement))).toEqual([])
    expect(await readConnections()).toEqual([])
  })

  it('asks for a reconnect while its token cannot be read, and works once it can', async () => {
    const mutableEnv = env as { TOKEN_ENC_KEY: string }
    const right = mutableEnv.TOKEN_ENC_KEY
    await signInRow({ access_token: encryptToken('at'), refresh_token: encryptToken('rt') })
    const before = await readSignIns()
    mutableEnv.TOKEN_ENC_KEY = Buffer.alloc(32, 9).toString('base64')
    try {
      expect(await getConnection(OWNER, 'google')).toMatchObject({
        status: 'reconnect_needed',
        accessToken: null,
        refreshToken: null,
      })
      expect(await getCalendarConnection(OWNER)).toBe('reconnect_needed')
    } finally {
      mutableEnv.TOKEN_ENC_KEY = right
    }
    expect(await readSignIns()).toEqual(before)
    expect(await getCalendarConnection(OWNER)).toBe('connected')
  })

  it('works again after a readable grant replaces the unreadable one', async () => {
    await signInRow({ refresh_token: encryptUnderOtherKey('rt') })
    expect(await getCalendarConnection(OWNER)).toBe('reconnect_needed')
    await db.update(accounts).set({ refresh_token: encryptToken('newer') })
    expect(await getCalendarConnection(OWNER)).toBe('connected')
  })

  it.each([
    ['a missing refresh token', null, 'reconnect_needed'],
    ['an empty one', '', 'not_connected'],
  ])('with %s', async (_case, refresh_token, status) => {
    await signInRow({ refresh_token })
    expect(await getCalendarConnection(OWNER)).toBe(status)
  })

  it.each([
    ['has no token', null],
    ['cannot be read', encryptUnderOtherKey('rt')],
  ])('is the one that works when another sign-in %s', async (_case, broken) => {
    await signInRow({ providerAccountId: 'google-a', refresh_token: broken })
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('rt') })
    await signInRow({ providerAccountId: 'google-c', refresh_token: broken })
    await signInRow({
      providerAccountId: 'google-d',
      refresh_token: encryptToken('no calendar'),
      scope: IDENTITY_SCOPE,
    })
    expect(await getConnection(OWNER, 'google')).toMatchObject({ providerAccountId: 'google-b' })
  })

  it('is no connection for a person who only signs in with Google, or for Outlook', async () => {
    await signInRow({ scope: IDENTITY_SCOPE, access_token: encryptToken('at') })
    expect(await getConnection(OWNER, 'google')).toBeNull()
    expect(await getCalendarConnection(OWNER)).toBe('not_connected')
    await db.update(accounts).set({ scope: CONNECTED_SCOPE })
    expect(await getConnection(OWNER, 'outlook')).toBeNull()
  })

  it('never reads another person’s sign-in', async () => {
    await signInRow({ refresh_token: encryptToken('rt') }, OTHER)
    expect(await getConnection(OWNER, 'google')).toBeNull()
  })

  it('stays disconnected after a disconnect made by the build before this one', async () => {
    await signInRow({ access_token: encryptToken('at'), refresh_token: encryptToken('rt') })
    expect(await getCalendarConnection(OWNER)).toBe('connected')
    // That build knows only this table, and writes this whether its revoke worked or not.
    await db
      .update(accounts)
      .set({ access_token: null, refresh_token: null, expires_at: null, scope: IDENTITY_SCOPE })
      .where(eq(accounts.userId, OWNER))
    expect(await getCalendarConnection(OWNER)).toBe('not_connected')
    expect(await getConnection(OWNER, 'google')).toBeNull()
    expect(await forget(OWNER)).toEqual([])
  })

  it('keeps a refreshed access token, and asks for a reconnect when Google ends the grant', async () => {
    await signInRow({ access_token: encryptToken('at'), refresh_token: 'saved-in-the-clear' })
    const read = asRead(await getConnection(OWNER, 'google'))
    await saveAccessToken(read, 'refreshed', EXPIRY)
    const refreshed = await getConnection(OWNER, 'google')
    expect(decryptToken(refreshed!.accessToken!)).toBe('refreshed')
    expect(refreshed!.expiresAt).toEqual(EXPIRY)

    await markReconnectNeeded(read)
    expect(await getCalendarConnection(OWNER)).toBe('reconnect_needed')
    expect(await readSignIns()).toMatchObject([
      { access_token: null, refresh_token: null, expires_at: null, scope: CONNECTED_SCOPE },
    ])
  })

  it('leaves a grant that changed since the read alone', async () => {
    await signInRow({ access_token: encryptToken('at'), refresh_token: encryptToken('old') })
    const read = asRead(await getConnection(OWNER, 'google'))
    await db.update(accounts).set({ refresh_token: encryptToken('newer') })
    const before = await readSignIns()
    await saveAccessToken(read, 'from the old grant', EXPIRY)
    await markReconnectNeeded(read)
    expect(await readSignIns()).toEqual(before)
  })
})

describe('saveConnection', () => {
  it('stores a new grant encrypted', async () => {
    expect(await saveConnection(grant)).toBe(true)
    const [row] = await readConnections()
    expect(row).toMatchObject({ status: 'active', expiresAt: EXPIRY, scopes: CONNECTED_SCOPE })
    expect(decryptToken(row!.accessToken!)).toBe('access')
    expect(decryptToken(row!.refreshToken!)).toBe('refresh')
  })

  it('reconnects the same account in place', async () => {
    await saveConnection(grant)
    const [first] = await readConnections()
    await markReconnectNeeded(asRead(await getConnection(OWNER, 'google')))
    expect((await readConnections())[0]!.status).toBe('reconnect_needed')
    expect(await saveConnection(grant)).toBe(true)
    expect(await readConnections()).toMatchObject([{ id: first!.id, status: 'active' }])
  })

  it('refuses another account than the one connected, here or by a sign-in', async () => {
    const other = { ...grant, providerAccountId: 'google-other', refreshToken: 'other' }
    await signInRow({ refresh_token: encryptToken('rt') })
    expect(await saveConnection(other)).toBe(false)
    expect(await readConnections()).toEqual([])

    expect(await saveConnection(grant)).toBe(true)
    const before = await readConnections()
    expect(await saveConnection(other)).toBe(false)
    expect(await readConnections()).toEqual(before)
  })

  it('refuses another account when the first connect lands just before the write', async () => {
    const other = { ...grant, providerAccountId: 'google-other', refreshToken: 'other' }
    const ran = justBefore('insert into "connections"', () => saveConnection(grant))
    expect(await saveConnection(other)).toBe(false)
    expect(ran()).toBe(true)
    expect(await readConnections()).toMatchObject([{ providerAccountId: ACCOUNT }])
  })

  // A disconnect by code that knows only `accounts` must find no second copy to leave behind.
  it('takes the calendar off the sign-in of the same account, whose other fields stay', async () => {
    await signInRow({
      access_token: encryptToken('at'),
      refresh_token: encryptToken('sign-in'),
      id_token: 'kept',
    })
    await signInRow({ providerAccountId: 'google-b', refresh_token: 'v1:b' })
    expect(await saveConnection(grant)).toBe(true)
    const signIns = await readSignIns()
    expect(signIns.find((row) => row.providerAccountId === ACCOUNT)).toMatchObject({
      access_token: null,
      refresh_token: null,
      scope: IDENTITY_SCOPE,
      id_token: 'kept',
    })
    expect(signIns.find((row) => row.providerAccountId === 'google-b')).toMatchObject({
      refresh_token: 'v1:b',
      scope: CONNECTED_SCOPE,
    })
    const connection = await getConnection(OWNER, 'google')
    expect(connection!.id).not.toBeNull()
    expect(decryptToken(connection!.refreshToken!)).toBe('refresh')
  })

  it('leaves the sign-in’s calendar alone when another account connects just before', async () => {
    await signInRow({ refresh_token: encryptToken('sign-in') })
    const before = await readSignIns()
    const ran = justBefore('insert into "connections"', () =>
      db.insert(connections).values({
        userId: OWNER,
        provider: 'google',
        providerAccountId: 'google-first',
        refreshToken: encryptToken('first'),
        scopes: CONNECTED_SCOPE,
      }),
    )
    expect(await saveConnection(grant)).toBe(false)
    expect(ran()).toBe(true)
    expect(await readSignIns()).toEqual(before)
  })

  it('lets a Google account they sign in with replace another that needs a reconnect', async () => {
    const other = { ...grant, providerAccountId: 'google-other' }
    await saveConnection(other)
    await signInRow({ scope: IDENTITY_SCOPE })
    expect(await saveConnection(grant)).toBe(false)

    await markReconnectNeeded(asRead(await getConnection(OWNER, 'google')))
    expect(await saveConnection({ ...grant, providerAccountId: 'google-third' })).toBe(false)
    expect(await saveConnection(grant)).toBe(true)
    expect(await readConnections()).toMatchObject([
      { providerAccountId: ACCOUNT, status: 'active' },
    ])
  })

  describe('the calendars picked for import', () => {
    const other = { ...grant, providerAccountId: 'google-other' }
    const DAY = new Date('2030-03-17T00:00:00Z')

    /** One picked calendar that a sync is reading, with one imported item, per person. */
    async function pickCalendars(): Promise<void> {
      await db.delete(googleImportCalendars)
      const rows = [OWNER, OTHER].map((userId) => ({ userId, calendarId: 'team@example.test' }))
      await db.insert(googleImportCalendars).values(
        rows.map((row) => ({
          ...row,
          summary: 'Team',
          accessRole: 'owner' as const,
          selected: true,
          syncToken: 'from-here',
          syncLockedUntil: EXPIRY,
        })),
      )
      await db.insert(googleEventLinks).values(
        rows.map((row) => ({
          ...row,
          googleEventId: 'master',
          kind: 'fallback' as const,
          state: 'active' as const,
          etag: '"1"',
          expandedThrough: DAY,
        })),
      )
    }

    /** The person signs in with ACCOUNT and gives it the calendar. */
    const signInConnects = () =>
      syncGoogleAccount({
        provider: 'google',
        providerAccountId: ACCOUNT,
        type: 'oidc',
        access_token: 'new-at',
        refresh_token: 'new-rt',
        scope: CONNECTED_SCOPE,
      })

    const picked = { selected: true, syncToken: 'from-here', syncLockedUntil: EXPIRY }
    const stopped = { selected: false, syncToken: null, syncLockedUntil: null }

    async function expectImport(userId: string, state: 'going' | 'stopped'): Promise<void> {
      const calendars = await db.query.googleImportCalendars.findMany({
        where: eq(googleImportCalendars.userId, userId),
      })
      expect(calendars).toMatchObject([state === 'going' ? picked : stopped])
      const links = await db.query.googleEventLinks.findMany({
        where: eq(googleEventLinks.userId, userId),
      })
      expect(links).toMatchObject([
        state === 'going'
          ? { state: 'active', expandedThrough: DAY }
          : { state: 'detached', expandedThrough: null },
      ])
    }

    beforeEach(async () => {
      await pickCalendars()
    })

    it.each([
      [
        'a connection',
        async () => {
          await saveConnection(other)
          await pickCalendars()
          await signInRow({ scope: IDENTITY_SCOPE })
          await markReconnectNeeded(asRead(await getConnection(OWNER, 'google')))
        },
      ],
      [
        'a sign-in',
        async () => {
          await signInRow({ providerAccountId: 'google-other' })
          await signInRow({ scope: IDENTITY_SCOPE })
        },
      ],
      [
        'a sign-in, with a calendar on the new one too',
        async () => {
          await signInRow({ providerAccountId: 'google-1' })
          await signInRow()
        },
      ],
    ])('stop with the account they came from, held by %s', async (_case, given) => {
      await given()
      expect((await getConnection(OWNER, 'google'))?.status).toBe('reconnect_needed')
      expect(await saveConnection(grant)).toBe(true)
      expect((await getConnection(OWNER, 'google'))?.providerAccountId).toBe(ACCOUNT)
      await expectImport(OWNER, 'stopped')
      await expectImport(OTHER, 'going')
    })

    it.each([
      ['a connection', () => saveConnection(other)],
      ['a sign-in', () => signInRow({ providerAccountId: 'google-other' })],
    ])('stop on a second try, when the first failed part-way, after %s', async (_case, given) => {
      await given()
      await pickCalendars()
      await signInRow({ scope: IDENTITY_SCOPE })
      const before = await getConnection(OWNER, 'google')
      justBefore('update "google_import_calendars"', () => Promise.reject(new Error('unreachable')))
      await expect(signInConnects()).rejects.toThrow()
      expect(await getConnection(OWNER, 'google')).toEqual(before)
      await expectImport(OWNER, 'going')

      await signInConnects()
      expect((await getConnection(OWNER, 'google'))?.providerAccountId).toBe(ACCOUNT)
      await expectImport(OWNER, 'stopped')
      await expectImport(OTHER, 'going')
    })

    it('go on when the same account connects again', async () => {
      await saveConnection(grant)
      await pickCalendars()
      await signInRow({ scope: IDENTITY_SCOPE })
      await markReconnectNeeded(asRead(await getConnection(OWNER, 'google')))
      expect(await saveConnection(grant)).toBe(true)
      await expectImport(OWNER, 'going')
    })

    // What a disconnect leaves when its import step fails: the grants are gone, the picks are not.
    describe('left behind by a disconnect', () => {
      it.each([
        ['a connection', () => saveConnection(other)],
        [
          'a sign-in',
          () => signInRow({ providerAccountId: 'google-other', refresh_token: 'v1:x' }),
        ],
      ])('stop once a sign-in brings another account, after %s', async (_case, given) => {
        await given()
        await pickCalendars()
        await signInRow({ scope: IDENTITY_SCOPE })
        await dropGoogleGrants(OWNER)
        await signInConnects()
        await expectImport(OWNER, 'stopped')
        await expectImport(OTHER, 'going')
      })

      it('stop when another account is connected in its place', async () => {
        await saveConnection(other)
        await pickCalendars()
        await signInRow({ scope: IDENTITY_SCOPE })
        await dropGoogleGrants(OWNER)
        expect(await saveConnection(grant)).toBe(true)
        await expectImport(OWNER, 'stopped')
        await expectImport(OTHER, 'going')
      })

      it('go on when the same account connects again', async () => {
        await saveConnection(grant)
        await pickCalendars()
        await dropGoogleGrants(OWNER)
        expect(await saveConnection(grant)).toBe(true)
        await expectImport(OWNER, 'going')
      })
    })

    // An older build removed the calendar permission when a sign-in's grant ended.
    describe('with no connection on record', () => {
      it('stop for an account the person does not sign in with', async () => {
        await signInRow({ providerAccountId: 'google-other', scope: IDENTITY_SCOPE })
        expect(await saveConnection(grant)).toBe(true)
        await expectImport(OWNER, 'stopped')
        await expectImport(OTHER, 'going')
      })

      it.each([
        ['a connect of its own', () => saveConnection(grant)],
        ['a sign-in', () => signInConnects()],
      ])('go on for the account they sign in with, through %s', async (_case, connect) => {
        await signInRow({ scope: IDENTITY_SCOPE })
        await connect()
        expect((await getConnection(OWNER, 'google'))?.status).toBe('active')
        await expectImport(OWNER, 'going')
      })
    })

    it('go on when a sign-in renews the calendar in use', async () => {
      await saveConnection(grant)
      await pickCalendars()
      await signInRow({ scope: IDENTITY_SCOPE })
      await signInConnects()
      await expectImport(OWNER, 'going')
    })

    // Someone who signs in with two: the other one's grant has ended, its scopes are still there.
    describe('beside a second sign-in that no longer works', () => {
      const dead = { providerAccountId: 'google-1', refresh_token: null, access_token: null }

      it.each([
        ['the one in use', signInRow],
        ['the one in use, once it stopped working', () => signInRow({ refresh_token: 'v1:x' })],
      ])('go on when the person reconnects %s', async (_case, given) => {
        await signInRow({ ...dead, providerAccountId: 'google-other' })
        await given()
        expect((await getConnection(OWNER, 'google'))?.providerAccountId).toBe(ACCOUNT)
        await signInConnects()
        await expectImport(OWNER, 'going')
        expect((await getConnection(OWNER, 'google'))?.status).toBe('active')
      })

      it('stop when the person reconnects the one that was not in use', async () => {
        await signInRow({ ...dead, providerAccountId: ACCOUNT })
        await signInRow({ providerAccountId: 'google-other', refresh_token: encryptToken('rt') })
        expect((await getConnection(OWNER, 'google'))?.providerAccountId).toBe('google-other')
        await signInConnects()
        await expectImport(OWNER, 'stopped')
        await expectImport(OTHER, 'going')
      })
    })

    it('are left alone by an Outlook connection', async () => {
      await saveConnection({ ...other, provider: 'outlook' })
      await expectImport(OWNER, 'going')
    })

    it('go on when their account works again just before the other one is stored', async () => {
      await saveConnection(other)
      await pickCalendars()
      await signInRow({ scope: IDENTITY_SCOPE })
      await markReconnectNeeded(asRead(await getConnection(OWNER, 'google')))
      const ran = justBefore('insert into "connections"', () => saveConnection(other))
      expect(await saveConnection(grant)).toBe(false)
      expect(ran()).toBe(true)
      await expectImport(OWNER, 'going')
    })
  })
})

describe('saveAccessToken', () => {
  it('stores a refreshed token only while the row holds the grant it came from', async () => {
    await saveConnection(grant)
    const read = asRead(await getConnection(OWNER, 'google'))
    await saveAccessToken(read, 'refreshed', null)
    expect(decryptToken((await readConnections())[0]!.accessToken!)).toBe('refreshed')
    await saveConnection(grant)
    await saveAccessToken(read, 'from the old grant', null)
    expect(decryptToken((await readConnections())[0]!.accessToken!)).toBe('access')
  })
})

describe('a refresh token that is good once', () => {
  const outlook = { ...grant, provider: 'outlook' } as const
  const rotated = { accessToken: 'access 2', refreshToken: 'refresh 2', expiresAt: EXPIRY }

  /** The grant as a run about to refresh it reads it. */
  async function readOutlook(): Promise<RotatingRead> {
    const connection = await getConnection(OWNER, 'outlook')
    return { ...asRead(connection), id: connection!.id!, updatedAt: connection!.updatedAt! }
  }

  async function expectHeld(accessToken: string, refreshToken: string): Promise<void> {
    const rows = await readConnections()
    expect(rows).toMatchObject([{ status: 'active' }])
    expect(decryptToken(rows[0]!.accessToken!)).toBe(accessToken)
    expect(decryptToken(rows[0]!.refreshToken!)).toBe(refreshToken)
  }

  async function expectReconnect(): Promise<void> {
    expect(await readConnections()).toMatchObject([
      { status: 'reconnect_needed', accessToken: null, refreshToken: null, expiresAt: null },
    ])
  }

  it('is replaced once: the grant it belonged to is then gone', async () => {
    await saveConnection(outlook)
    const read = await readOutlook()
    expect(await saveRotatedTokens(read, rotated)).toBe(true)
    expect(await saveRotatedTokens(read, { ...rotated, accessToken: 'late' })).toBe(false)
    await expectHeld('access 2', 'refresh 2')
  })

  // Two runs refresh with the same token: one is answered, the other refused.
  it('keeps the new tokens when the refusal is recorded after them', async () => {
    await saveConnection(outlook)
    const read = await readOutlook()
    expect(await saveRotatedTokens(read, rotated)).toBe(true)
    await markRefreshRefused(read)
    await expectHeld('access 2', 'refresh 2')
  })

  it('keeps the new tokens when the refusal is recorded before them', async () => {
    await saveConnection(outlook)
    const read = await readOutlook()
    await markRefreshRefused(read)
    await expectReconnect()
    expect(await saveRotatedTokens(read, rotated)).toBe(true)
    await expectHeld('access 2', 'refresh 2')
    // And a second refusal, of a third run.
    await markRefreshRefused(read)
    await expectHeld('access 2', 'refresh 2')
  })

  it('keeps the new tokens in either order after a rotation too', async () => {
    await saveConnection(outlook)
    await saveRotatedTokens(await readOutlook(), rotated)
    const read = await readOutlook()
    await markRefreshRefused(read)
    expect(await saveRotatedTokens(read, { ...rotated, refreshToken: 'refresh 3' })).toBe(true)
    await expectHeld('access 2', 'refresh 3')
  })

  it('asks for a reconnect, and keeps asking, when no run was answered', async () => {
    await saveConnection(outlook)
    const read = await readOutlook()
    await markRefreshRefused(read)
    await markRefreshRefused(read)
    await expectReconnect()
  })

  describe('answered late, after the refusal was recorded', () => {
    it('does not bring back a connection the person disconnected', async () => {
      await saveConnection(outlook)
      const read = await readOutlook()
      await markRefreshRefused(read)
      await deleteOutlookConnection(OWNER)
      expect(await saveRotatedTokens(read, rotated)).toBe(false)
      expect(await readConnections()).toEqual([])
    })

    it.each(['active', 'reconnect_needed'])(
      'leaves another account connected since alone, while it is %s',
      async (status) => {
        await saveConnection(outlook)
        const read = await readOutlook()
        await markRefreshRefused(read)
        await deleteOutlookConnection(OWNER)
        await saveConnection({ ...outlook, providerAccountId: 'account-b' })
        if (status === 'reconnect_needed') await markRefreshRefused(await readOutlook())
        const before = await readConnections()
        expect(before).toMatchObject([{ providerAccountId: 'account-b', status }])
        expect(await saveRotatedTokens(read, rotated)).toBe(false)
        expect(await readConnections()).toEqual(before)
      },
    )

    it('leaves the tokens of a reconnect since alone', async () => {
      await saveConnection(outlook)
      const read = await readOutlook()
      await markRefreshRefused(read)
      await saveConnection({ ...outlook, accessToken: 'fresh', refreshToken: 'fresh refresh' })
      expect(await saveRotatedTokens(read, rotated)).toBe(false)
      await expectHeld('fresh', 'fresh refresh')
    })

    it('leaves a reconnect since alone once its own grant was refused', async () => {
      await saveConnection(outlook)
      const read = await readOutlook()
      await markRefreshRefused(read)
      await saveConnection({ ...outlook, refreshToken: 'fresh refresh' })
      await markRefreshRefused(await readOutlook())
      expect(await saveRotatedTokens(read, rotated)).toBe(false)
      await expectReconnect()
    })
  })
})

describe('deleteOutlookConnection', () => {
  it('forgets one person’s Outlook and leaves everything else', async () => {
    await saveConnection(grant)
    await saveConnection({ ...grant, provider: 'outlook' })
    await saveConnection({ ...grant, provider: 'outlook', userId: OTHER })
    await deleteOutlookConnection(OWNER)
    expect(await getConnection(OWNER, 'outlook')).toBeNull()
    expect(await getConnection(OWNER, 'google')).toMatchObject({ provider: 'google' })
    expect(await getConnection(OTHER, 'outlook')).toMatchObject({ userId: OTHER })
  })
})

describe('a disconnect', () => {
  it('forgets the calendar, keeps every sign-in, and leaves nothing to read back', async () => {
    await signInRow({ access_token: encryptToken('at'), refresh_token: encryptToken('rt') })
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('b') })
    await signInRow({ providerAccountId: 'google-other', refresh_token: 'v1:keep' }, OTHER)
    await saveConnection({ ...grant, provider: 'outlook' })

    await forget(OWNER)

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
    await saveConnection(grant)
    expect(await forget(OWNER)).toEqual(['refresh'])
    expect(await readConnections()).toEqual([])
  })

  it('hands back a grant to revoke for each Google account it forgot', async () => {
    await saveConnection(grant)
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('b') })
    const tokens = await forget(OWNER)
    expect(tokens.sort()).toEqual(['b', 'refresh'])
  })

  it('hands back the grant of a reconnect that lands just before it', async () => {
    const ran = justBefore('update "connections"', () =>
      saveConnection({ ...grant, refreshToken: 'newer' }),
    )
    expect(await forget(OWNER)).toEqual(['newer'])
    expect(ran()).toBe(true)
  })

  describe('of a sign-in that was a plain one when it began', () => {
    const connected = {
      scope: CONNECTED_SCOPE,
      access_token: encryptToken('at-new'),
      refresh_token: encryptToken('rt-new'),
    }
    const connects = () =>
      db
        .update(accounts)
        .set(connected)
        .where(eq(accounts.userId, OWNER))
        .then((rows) => rows)

    beforeEach(async () => {
      await signInRow({ scope: IDENTITY_SCOPE, access_token: encryptToken('at') })
    })

    async function expectDropped(tokens: readonly string[]): Promise<void> {
      expect(tokens).toEqual(['rt-new', 'at-new'])
      expect(await readSignIns()).toMatchObject([
        { access_token: null, refresh_token: null, scope: IDENTITY_SCOPE },
      ])
      expect(await getConnection(OWNER, 'google')).toBeNull()
    }

    it('drops and hands back a calendar connected just before the write', async () => {
      const ran = justBefore('update "connections"', connects)
      await expectDropped(await forget(OWNER))
      expect(ran()).toBe(true)
    })

    it('waits for a calendar being connected during the write', async () => {
      // Commits only once the disconnect waits on its lock, or raises.
      const { refused } = holdAfter('update "accounts"', () => true)
      const connecting = connects()
      await untilHeld()
      const [tokens] = await Promise.all([forget(OWNER), connecting])
      await expectDropped(tokens)
      expect(refused).toEqual([])
    })
  })

  it('changes nothing when the sign-ins cannot be written', async () => {
    await saveConnection(grant)
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('b') })
    const before = [await readConnections(), await readSignIns()]
    await db.execute(
      sql`create or replace function refuse_sign_in_write() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`,
    )
    await db.execute(
      sql`create trigger refuse_sign_in_write before update on accounts for each row execute function refuse_sign_in_write()`,
    )
    try {
      await expect(dropGoogleGrants(OWNER)).rejects.toThrow(ConnectionStoreError)
    } finally {
      await db.execute(sql`drop trigger refuse_sign_in_write on accounts`)
    }
    expect([await readConnections(), await readSignIns()]).toEqual(before)
  })

  it('hands back the access token of a calendar that has no other', async () => {
    await signInRow({ access_token: encryptToken('at') })
    const [dropped, ...others] = await dropGoogleGrants(OWNER)
    expect(others).toEqual([])
    expect(dropped).toMatchObject({ providerAccountId: ACCOUNT, tokens: [{ isAccessToken: true }] })
    expect(decryptToken(dropped!.tokens[0]!.token)).toBe('at')
    expect(await readSignIns()).toMatchObject([{ access_token: null }])
  })

  it('leaves a plain sign-in as it is, and adds its token to the grant they share', async () => {
    await signInRow({ scope: IDENTITY_SCOPE, access_token: encryptToken('at') })
    await signInRow({
      providerAccountId: 'google-b',
      scope: IDENTITY_SCOPE,
      access_token: encryptToken('at-b'),
    })
    const before = await readSignIns()
    expect(await forget(OWNER)).toEqual([])
    await saveConnection(grant)
    expect(await forget(OWNER)).toEqual(['refresh', 'at'])
    expect(await readSignIns()).toEqual(before)
  })

  it('keeps the account on record until it is forgotten, with nothing left to use', async () => {
    await saveConnection(grant)
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('b') })
    await dropGoogleGrants(OWNER)
    expect(await getConnection(OWNER, 'google')).toMatchObject({
      providerAccountId: ACCOUNT,
      refreshToken: null,
      status: 'reconnect_needed',
    })
    expect(await isGoogleCalendarInUse(ACCOUNT)).toBe(false)
    expect(await isGoogleCalendarInUse('google-b')).toBe(false)
  })

  it('leaves a calendar connected since the grants were dropped', async () => {
    await saveConnection(grant)
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('b') })
    await dropGoogleGrants(OWNER)
    await saveConnection(grant)
    await db.update(accounts).set({ refresh_token: encryptToken('b2') })
    await forgetGoogleConnection(OWNER)
    // The row itself: with it gone, `getConnection` would answer the renewed sign-in.
    expect(await readConnections()).toMatchObject([
      { providerAccountId: ACCOUNT, status: 'active' },
    ])
    expect((await readSignIns())[0]?.scope).toBe(CONNECTED_SCOPE)
  })
})

// What a person does in two tabs at once. One write is held in its middle, its locks
// taken, until the other waits on a lock: each pair must take its turn, never refuse.
describe('two writes of one person’s Google calendar at once', () => {
  const done = <Value>(value: Value) => ({ status: 'fulfilled', value })

  const connectsThrough = (providerAccountId: string) =>
    syncGoogleAccount({
      provider: 'google',
      providerAccountId,
      type: 'oidc',
      access_token: 'new-at',
      refresh_token: 'new-rt',
      scope: CONNECTED_SCOPE,
    })

  describe('while the account is deleted', () => {
    afterEach(async () => {
      await db
        .insert(users)
        .values({ id: OWNER, email: 'pg-connections@example.test' })
        .onConflictDoNothing()
    })

    async function expectBoth(held: { request: string }, write: () => Promise<unknown>) {
      const { one, other, refused } = await sideBySide(held, write, () => deleteAccountRows(OWNER))
      expect(refused).toEqual([])
      expect(one.status).toBe('fulfilled')
      expect(other).toEqual(done(true))
      expect(await readSignIns()).toEqual([])
      expect(await readConnections()).toEqual([])
    }

    it.each([
      ['a disconnect', 'update "connections"', () => dropGoogleGrants(OWNER)],
      ['a reconnect', 'insert into "connections"', () => saveConnection(grant)],
      ['a sign-in with the calendar', 'delete from "connections"', () => connectsThrough(ACCOUNT)],
      ['a revoke’s mark', 'update "connections"', () => markGoogleAccountEnded(ACCOUNT)],
    ])('%s and the deletion both finish', async (_case, statement, write) => {
      await saveConnection(grant)
      await signInRow({ refresh_token: encryptToken('rt') })
      await expectBoth({ request: statement }, write)
    })

    it('the end of a disconnect and the deletion both finish', async () => {
      await saveConnection(grant)
      await signInRow({ refresh_token: encryptToken('rt') })
      await dropGoogleGrants(OWNER)
      await expectBoth({ request: 'delete from "connections"' }, () =>
        forgetGoogleConnection(OWNER),
      )
    })
  })

  it('a disconnect drops what a reconnect through the second of two sign-ins saves', async () => {
    await signInRow({ providerAccountId: 'google-a', refresh_token: encryptToken('rt-a') })
    await signInRow({ providerAccountId: 'google-b', scope: IDENTITY_SCOPE })
    const { one, other, refused } = await sideBySide(
      { request: 'delete from "connections"', after: 'update "accounts"' },
      () => connectsThrough('google-b'),
      async () => (await forget(OWNER)).sort(),
    )
    expect(refused).toEqual([])
    expect(one.status).toBe('fulfilled')
    expect(other).toEqual(done(['new-at', 'new-rt', 'rt-a']))
    expect(await getConnection(OWNER, 'google')).toBeNull()
  })

  it.each([
    ['on its own', 'insert into "connections"', async () => {}],
    [
      'in place of a sign-in’s calendar',
      'update "accounts"',
      () => signInRow({ refresh_token: encryptToken('rt') }),
    ],
  ])('a disconnect drops a first connect still being saved, %s', async (_case, after, given) => {
    await given()
    const { one, other, refused } = await sideBySide(
      { request: 'insert into "connections"', after },
      () => saveConnection(grant),
      () => forget(OWNER),
    )
    expect(other).toEqual(done(['refresh']))
    expect(refused).toEqual([])
    expect(one).toEqual(done(true))
    expect(await getConnection(OWNER, 'google')).toBeNull()
  })

  it('a connect that waited for a disconnect stays connected', async () => {
    await saveConnection(grant)
    const { one, other, refused } = await sideBySide(
      { request: 'update "connections"' },
      () => forget(OWNER),
      () => saveConnection({ ...grant, refreshToken: 'newer' }),
    )
    expect(refused).toEqual([])
    expect(one).toEqual(done(['refresh']))
    expect(other).toEqual(done(true))
    const connection = await getConnection(OWNER, 'google')
    expect(decryptToken(connection!.refreshToken!)).toBe('newer')
  })

  // `nowait` refuses at once where a foreign key's check would wait.
  it('leaves other rows of the person free to be written meanwhile', async () => {
    await saveConnection(grant)
    const { one, other, refused } = await sideBySide(
      { request: 'update "connections"' },
      () => dropGoogleGrants(OWNER),
      async () => {
        const own = eq(users.id, OWNER)
        await db.batch([
          db.select({ id: users.id }).from(users).where(own).for('key share', { noWait: true }),
          db.insert(sessions).values({ sessionToken: 'meanwhile', userId: OWNER, expires: EXPIRY }),
        ])
        // Lets the first go: it waits for its turn.
        await dropGoogleGrants(OWNER)
      },
    )
    expect(refused).toEqual([])
    expect([one.status, other.status]).toEqual(['fulfilled', 'fulfilled'])
  })
})

describe('isGoogleCalendarInUse', () => {
  it('counts whoever still has it connected, one after the other', async () => {
    await saveConnection(grant)
    await saveConnection({ ...grant, userId: OTHER })
    await forget(OWNER)
    expect(await isGoogleCalendarInUse(ACCOUNT)).toBe(true)
    await forget(OTHER)
    expect(await isGoogleCalendarInUse(ACCOUNT)).toBe(false)
  })

  it('counts neither a sign-in with no refresh token, another provider nor another account', async () => {
    await signInRow({}, OTHER)
    await saveConnection({ ...grant, userId: OTHER, provider: 'outlook' })
    await signInRow({ providerAccountId: 'google-b', refresh_token: encryptToken('b') })
    expect(await isGoogleCalendarInUse(ACCOUNT)).toBe(false)
  })

  it('counts a calendar a sign-in connected, until that stops working', async () => {
    await signInRow({ refresh_token: encryptToken('theirs') }, OTHER)
    expect(await isGoogleCalendarInUse(ACCOUNT)).toBe(true)
    await markReconnectNeeded(asRead(await getConnection(OTHER, 'google')))
    expect(await isGoogleCalendarInUse(ACCOUNT)).toBe(false)
  })
})

describe('markGoogleAccountEnded', () => {
  it('asks everyone with that Google account to reconnect, and nobody else', async () => {
    await saveConnection(grant)
    await signInRow({ refresh_token: encryptToken('sign-in') }, OTHER)
    await markGoogleAccountEnded(ACCOUNT)
    expect(await getConnection(OWNER, 'google')).toMatchObject({
      status: 'reconnect_needed',
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
    })
    expect((await getConnection(OTHER, 'google'))?.status).toBe('reconnect_needed')

    await saveConnection(grant)
    await markGoogleAccountEnded('google-another')
    expect((await getConnection(OWNER, 'google'))?.status).toBe('active')
  })

  it('leaves a calendar that was disconnected as it is', async () => {
    await signInRow({ refresh_token: '' })
    await markGoogleAccountEnded(ACCOUNT)
    expect((await readSignIns())[0]?.refresh_token).toBe('')
    expect(await getConnection(OWNER, 'google')).toBeNull()
  })
})

describe('isGoogleAccountHeld', () => {
  it.each([
    ['nobody', async () => {}, false],
    ['a plain sign-in', () => signInRow({ scope: IDENTITY_SCOPE }, OTHER), true],
    ['a connection', () => saveConnection({ ...grant, userId: OTHER }), true],
    ['another Google account', () => signInRow({ providerAccountId: 'google-b' }), false],
    [
      'an Outlook connection with the same id',
      () => saveConnection({ ...grant, provider: 'outlook' }),
      false,
    ],
  ])('for %s', async (_case, hold, held) => {
    await hold()
    expect(await isGoogleAccountHeld(ACCOUNT)).toBe(held)
  })
})

describe('a Google sign-in while a connect is still a sign-in with more scopes', () => {
  const account = {
    provider: 'google',
    providerAccountId: ACCOUNT,
    type: 'oidc',
    access_token: 'new-at',
  } as const

  it('is the calendar in use when it granted one, over an older connection', async () => {
    await signInRow({ scope: IDENTITY_SCOPE })
    await signInRow({ providerAccountId: 'google-0', refresh_token: encryptToken('older') })
    await saveConnection({ ...grant, providerAccountId: 'google-0' })
    await saveConnection({ ...grant, provider: 'outlook' })
    await syncGoogleAccount({ ...account, refresh_token: 'new-rt', scope: CONNECTED_SCOPE })
    const connection = await getConnection(OWNER, 'google')
    expect(connection).toMatchObject({ id: null, providerAccountId: ACCOUNT, status: 'active' })
    expect(decryptToken(connection!.refreshToken!)).toBe('new-rt')
    expect(await readConnections()).toMatchObject([{ provider: 'outlook' }])
  })

  it('leaves the calendar’s tokens alone when it is a plain sign-in', async () => {
    await signInRow({ access_token: encryptToken('at'), refresh_token: encryptToken('rt') })
    const before = await readSignIns()
    await syncGoogleAccount({ ...account, refresh_token: 'plain', scope: IDENTITY_SCOPE })
    expect(await readSignIns()).toEqual(before)
  })

  it('keeps its own tokens when there is no calendar', async () => {
    await signInRow({ scope: IDENTITY_SCOPE })
    await syncGoogleAccount({ ...account, scope: IDENTITY_SCOPE })
    const [signIn] = await readSignIns()
    expect(decryptToken(signIn!.access_token!)).toBe('new-at')
  })
})
