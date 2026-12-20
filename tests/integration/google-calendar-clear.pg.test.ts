import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Clearing a Google calendar connection on a real Postgres (#193,
// docs/agents/auth-and-google.md): a revoked grant (`invalid_grant`) or
// undecryptable stored tokens clear the row, but only while it still holds the
// refresh token the request read. A reconnect that lands between that read and
// the clear's UPDATE (`justBefore`) must keep its fresh tokens. Only Google is
// mocked; the read, the clear and its WHERE all run against Postgres.

vi.mock('server-only', () => ({}))
const google = vi.hoisted(() => ({ insert: vi.fn() }))
vi.mock('googleapis', () => {
  function OAuth2() {}
  OAuth2.prototype.setCredentials = () => undefined
  OAuth2.prototype.on = () => undefined
  return {
    google: {
      auth: { OAuth2 },
      calendar: () => ({ events: { insert: google.insert } }),
    },
  }
})

import { createCipheriv } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, users } from '@/db/schema'
import { encryptToken } from '@/lib/token-crypto'
import { CalendarNotConnectedError } from '@/server/services/errors'
import { googleCalendarService } from '@/server/services/impl/google-calendar'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '93000000-0000-4000-8000-000000000193'
const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const CONNECTED_SCOPE = `openid email profile ${OWNED}`
const IDENTITY_SCOPE = 'openid email profile'
const STALE_EXPIRY = 1_700_000_000
const FRESH_EXPIRY = 1_900_000_000
const CLEAR_UPDATE = 'update "accounts"'
const GCM_IV_BYTES = 12
const OTHER_KEY = Buffer.alloc(32, 9)
const INPUT = {
  title: 'Focus',
  start: new Date('2027-01-05T09:00:00Z'),
  end: new Date('2027-01-05T10:00:00Z'),
}

/** A valid ciphertext under another key: what a rotated TOKEN_ENC_KEY leaves behind. */
function encryptUnderOtherKey(plain: string): string {
  const iv = Buffer.alloc(GCM_IV_BYTES, 4)
  const cipher = createCipheriv('aes-256-gcm', OTHER_KEY, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag().toString('base64')
  return `v1:${iv.toString('base64')}:${tag}:${data.toString('base64')}`
}

interface StoredTokens {
  readonly access_token: string | null
  readonly refresh_token: string | null
}

const ownerGoogle = and(eq(accounts.userId, OWNER), eq(accounts.provider, 'google'))

async function storeTokens(tokens: StoredTokens, scope: string, expiresAt: number) {
  await db
    .update(accounts)
    .set({ ...tokens, scope, expires_at: expiresAt })
    .where(ownerGoogle)
}

async function readRow() {
  const [row] = await db
    .select({
      access_token: accounts.access_token,
      refresh_token: accounts.refresh_token,
      expires_at: accounts.expires_at,
      scope: accounts.scope,
    })
    .from(accounts)
    .where(ownerGoogle)
  return row!
}

/** The connect flow's rewrite (`prompt=consent`): both tokens fresh, calendar scope back. */
const fresh: StoredTokens = {
  access_token: encryptToken('fresh-access'),
  refresh_token: encryptToken('fresh-refresh'),
}
const reconnect = () => storeTokens(fresh, CONNECTED_SCOPE, FRESH_EXPIRY)

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-google-clear@example.test' })
  await db.insert(accounts).values({
    userId: OWNER,
    type: 'oidc',
    provider: 'google',
    providerAccountId: 'google-193',
  })
})

beforeEach(() => {
  google.insert.mockReset()
})

afterEach(() => {
  restoreFetch()
})

describe('clearing on a revoked grant (invalid_grant)', () => {
  beforeEach(async () => {
    await storeTokens(
      { access_token: encryptToken('stale-access'), refresh_token: encryptToken('stale-refresh') },
      CONNECTED_SCOPE,
      STALE_EXPIRY,
    )
    google.insert.mockRejectedValue({ response: { data: { error: 'invalid_grant' } } })
  })

  it('clears the tokens and the calendar scope when nothing changed the row', async () => {
    await expect(googleCalendarService.createEvent(OWNER, INPUT)).rejects.toBeInstanceOf(
      CalendarNotConnectedError,
    )
    expect(await readRow()).toEqual({
      access_token: null,
      refresh_token: null,
      expires_at: null,
      scope: IDENTITY_SCOPE,
    })
  })

  it('leaves a reconnect that lands just before the clear untouched', async () => {
    const ran = justBefore(CLEAR_UPDATE, reconnect)
    await expect(googleCalendarService.createEvent(OWNER, INPUT)).rejects.toBeInstanceOf(
      CalendarNotConnectedError,
    )
    expect(ran()).toBe(true)
    expect(await readRow()).toEqual({ ...fresh, expires_at: FRESH_EXPIRY, scope: CONNECTED_SCOPE })
  })
})

describe('clearing undecryptable tokens (a rotated TOKEN_ENC_KEY)', () => {
  it.each([
    [
      'refresh token',
      { access_token: encryptToken('stale-access'), refresh_token: encryptUnderOtherKey('rt') },
    ],
    [
      'access token, with no refresh token',
      { access_token: encryptUnderOtherKey('at'), refresh_token: null },
    ],
  ])(
    'leaves a reconnect over an undecryptable %s untouched',
    async (_case, stale: StoredTokens) => {
      await storeTokens(stale, CONNECTED_SCOPE, STALE_EXPIRY)
      const ran = justBefore(CLEAR_UPDATE, reconnect)
      await expect(googleCalendarService.createEvent(OWNER, INPUT)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      expect(ran()).toBe(true)
      expect(google.insert).not.toHaveBeenCalled()
      expect(await readRow()).toEqual({
        ...fresh,
        expires_at: FRESH_EXPIRY,
        scope: CONNECTED_SCOPE,
      })
    },
  )

  it.each([
    [
      'refresh token',
      { access_token: encryptToken('stale-access'), refresh_token: encryptUnderOtherKey('rt') },
    ],
    // The `is null` compare: a row with no refresh token must still clear.
    [
      'access token, with no refresh token',
      { access_token: encryptUnderOtherKey('at'), refresh_token: null },
    ],
  ])(
    'clears an undecryptable %s when nothing changed the row',
    async (_case, stale: StoredTokens) => {
      await storeTokens(stale, CONNECTED_SCOPE, STALE_EXPIRY)
      await expect(googleCalendarService.createEvent(OWNER, INPUT)).rejects.toBeInstanceOf(
        CalendarNotConnectedError,
      )
      expect(google.insert).not.toHaveBeenCalled()
      expect(await readRow()).toEqual({
        access_token: null,
        refresh_token: null,
        expires_at: null,
        scope: IDENTITY_SCOPE,
      })
    },
  )
})
