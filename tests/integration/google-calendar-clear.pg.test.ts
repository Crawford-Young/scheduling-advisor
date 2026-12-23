import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A Google calendar grant that stops working, on a real Postgres (#193,
// cybond-specs#63, docs/agents/auth-and-google.md): a revoked grant
// (`invalid_grant`) or undecryptable stored tokens turn the connection into
// `reconnect_needed`, but only while it still holds the refresh token the
// request read. A reconnect that lands between that read and the UPDATE
// (`justBefore`) must keep its fresh tokens. Only Google is mocked; the read,
// the write and its WHERE all run against Postgres.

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
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { connections, users } from '@/db/schema'
import { decryptToken, encryptToken } from '@/lib/token-crypto'
import { saveConnection } from '@/server/connections/store'
import { CalendarNotConnectedError } from '@/server/services/errors'
import { googleCalendarService } from '@/server/services/impl/google-calendar'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '93000000-0000-4000-8000-000000000193'
const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const CONNECTED_SCOPE = `openid email profile ${OWNED}`
const STALE_EXPIRY = new Date('2023-11-14T22:13:20Z')
const FRESH_EXPIRY = new Date('2030-03-17T17:46:40Z')
const MARK_UPDATE = 'update "connections"'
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

async function storeStale(accessToken: string, refreshToken: string): Promise<void> {
  const stale = { accessToken, refreshToken, expiresAt: STALE_EXPIRY, status: 'active' as const }
  await db
    .insert(connections)
    .values({
      userId: OWNER,
      provider: 'google',
      providerAccountId: 'google-193',
      scopes: CONNECTED_SCOPE,
      ...stale,
    })
    .onConflictDoUpdate({ target: [connections.userId, connections.provider], set: stale })
}

async function readRow() {
  const rows = await db.select().from(connections).where(eq(connections.userId, OWNER))
  expect(rows).toHaveLength(1)
  const { accessToken, refreshToken, expiresAt, scopes, status } = rows[0]!
  return {
    accessToken: accessToken && decryptToken(accessToken),
    refreshToken: refreshToken && decryptToken(refreshToken),
    expiresAt,
    scopes,
    status,
  }
}

const reconnect = () =>
  saveConnection(
    {
      userId: OWNER,
      provider: 'google',
      providerAccountId: 'google-193',
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      expiresAt: FRESH_EXPIRY,
      scopes: CONNECTED_SCOPE,
    },
    { replaceAccount: false },
  )
const RECONNECTED = {
  accessToken: 'fresh-access',
  refreshToken: 'fresh-refresh',
  expiresAt: FRESH_EXPIRY,
  scopes: CONNECTED_SCOPE,
  status: 'active',
}
const RECONNECT_NEEDED = {
  accessToken: null,
  refreshToken: null,
  expiresAt: null,
  scopes: CONNECTED_SCOPE,
  status: 'reconnect_needed',
}

async function expectNotConnected(): Promise<void> {
  await expect(googleCalendarService.createEvent(OWNER, INPUT)).rejects.toBeInstanceOf(
    CalendarNotConnectedError,
  )
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-google-clear@example.test' })
})

beforeEach(() => {
  google.insert.mockReset()
})

afterEach(() => {
  restoreFetch()
})

describe('a revoked grant (invalid_grant)', () => {
  beforeEach(async () => {
    await storeStale(encryptToken('stale-access'), encryptToken('stale-refresh'))
    google.insert.mockRejectedValue({ response: { data: { error: 'invalid_grant' } } })
  })

  it('drops the tokens and asks for a reconnect when nothing changed the row', async () => {
    await expectNotConnected()
    expect(await readRow()).toEqual(RECONNECT_NEEDED)
  })

  it('leaves a reconnect that lands just before the write untouched', async () => {
    const ran = justBefore(MARK_UPDATE, reconnect)
    await expectNotConnected()
    expect(ran()).toBe(true)
    expect(await readRow()).toEqual(RECONNECTED)
  })
})

describe('undecryptable tokens (a rotated TOKEN_ENC_KEY)', () => {
  const CASES = [
    ['refresh token', encryptToken('stale-access'), encryptUnderOtherKey('rt')],
    ['access token', encryptUnderOtherKey('at'), encryptToken('stale-refresh')],
  ] as const

  it.each(CASES)('asks for a reconnect over an undecryptable %s', async (_case, at, rt) => {
    await storeStale(at, rt)
    await expectNotConnected()
    expect(google.insert).not.toHaveBeenCalled()
    expect(await readRow()).toEqual(RECONNECT_NEEDED)
  })

  it.each(CASES)('leaves a reconnect over an undecryptable %s untouched', async (_case, at, rt) => {
    await storeStale(at, rt)
    const ran = justBefore(MARK_UPDATE, reconnect)
    await expectNotConnected()
    expect(ran()).toBe(true)
    expect(google.insert).not.toHaveBeenCalled()
    expect(await readRow()).toEqual(RECONNECTED)
  })
})
