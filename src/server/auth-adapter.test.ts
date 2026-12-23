// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// One Google account per person at sign-in (docs/agents/auth-and-google.md):
// the adapter's `linkAccount`, as the SQL that would reach Postgres. A Google
// link is one batch (neon-http's one transaction request): the person's users
// row locked, then an insert that writes only while the person has no other
// Google account. The behaviour on a real Postgres, two links at once
// included, is tests/integration/google-one-account.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

/** Where a batch begins in the recorded calls. */
const BATCH = vi.hoisted(() => '-- batch')

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
}))

vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))
vi.mock('@/server/google-link-refusal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/google-link-refusal')>()),
  noteGoogleRefusal: vi.fn(),
}))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const schema = await import('@/db/schema')
  const db = drizzle(
    async (sql: string, params: unknown[]) => {
      const call = { sql, params }
      proxy.calls.push(call)
      return { rows: proxy.respond(call) }
    },
    { schema },
  )
  // pg-proxy has no batch: this one marks where it begins, then sends its
  // statements in order, as neon-http's one transaction request does.
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    proxy.calls.push({ sql: BATCH, params: [] })
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import type { AdapterAccount } from 'next-auth/adapters'
import { BASE_SIGNIN_SCOPE, CALENDAR_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { decryptToken } from '@/lib/token-crypto'
import { authAdapter } from '@/server/auth-adapter'
import { noteGoogleRefusal, OneGoogleAccountError } from '@/server/google-link-refusal'

const USER = 'user-a'
const GOOGLE_ID = 'google-a'
const EXPIRES_AT = 1_900_000_000

/** The person's users row, locked for the rest of the batch. */
const LOCK_USER = 'select "id" from "users" where "users"."id" = $1 for no key update'

/** Another Google account of the same person, which keeps the insert from writing. */
const OTHER_GOOGLE_ACCOUNT = [
  'not exists (select 1 from "accounts" where ("accounts"."user_id" = ?',
  ' and "accounts"."provider" = ? and "accounts"."provider_account_id" <> ?))',
].join('')

/** A statement with its numbered placeholders as `?`, to read its shape. */
function shape(statement: string): string {
  return statement.replace(/\$\d+/g, '?')
}

function googleAccount(scope: string): AdapterAccount {
  return {
    userId: USER,
    type: 'oidc',
    provider: 'google',
    providerAccountId: GOOGLE_ID,
    access_token: 'access-plain',
    refresh_token: 'refresh-plain',
    expires_at: EXPIRES_AT,
    token_type: 'bearer',
    scope,
    id_token: 'id-token',
  }
}

/** The database's answer to the insert: the row it wrote, or none. */
function insertWrites(written: boolean): void {
  proxy.respond = (call) => (call.sql.startsWith('insert') && written ? [[GOOGLE_ID]] : [])
}

function link(account: AdapterAccount): Promise<unknown> {
  return Promise.resolve(authAdapter.linkAccount!(account))
}

beforeEach(() => {
  proxy.calls = []
  proxy.respond = () => []
  vi.mocked(noteGoogleRefusal).mockClear()
})

describe('authAdapter.linkAccount for Google', () => {
  it('locks the person’s row, then inserts only without another Google account, in one batch', async () => {
    insertWrites(true)

    await link(googleAccount(BASE_SIGNIN_SCOPE))

    const kinds = proxy.calls.map((call) => (call.sql === BATCH ? BATCH : call.sql.split(' ')[0]))
    expect(kinds).toEqual([BATCH, 'select', 'insert'])
    const [, lock, insert] = proxy.calls
    expect(lock!.sql).toBe(LOCK_USER)
    expect(lock!.params).toEqual([USER])
    expect(insert!.sql).toMatch(/^insert into "accounts" \("user_id", "type", "provider", /)
    expect(shape(insert!.sql)).toContain(
      ` from "users" where ("users"."id" = ? and ${OTHER_GOOGLE_ACCOUNT})`,
    )
    expect(insert!.sql).toMatch(/ returning "provider_account_id"$/)
    expect(insert!.params).toEqual(expect.arrayContaining([USER, 'google', GOOGLE_ID]))
    expect(noteGoogleRefusal).not.toHaveBeenCalled()
  })

  it('stores the tokens encrypted, never as sent', async () => {
    insertWrites(true)

    await link(googleAccount(BASE_SIGNIN_SCOPE))

    const insert = proxy.calls.find((call) => call.sql.startsWith('insert'))!
    expect(insert.params).not.toContain('access-plain')
    expect(insert.params).not.toContain('refresh-plain')
    const decrypted = insert.params
      .filter((param): param is string => typeof param === 'string' && param.startsWith('v1:'))
      .map((param) => decryptToken(param))
    expect(decrypted.sort()).toEqual(['access-plain', 'refresh-plain'])
    expect(insert.params).toEqual(
      expect.arrayContaining(['oidc', EXPIRES_AT, 'bearer', BASE_SIGNIN_SCOPE, 'id-token']),
    )
  })

  it('stores a link without tokens or expiry as nulls, and a session state as sent', async () => {
    insertWrites(true)

    await link({
      userId: USER,
      type: 'oidc',
      provider: 'google',
      providerAccountId: GOOGLE_ID,
      session_state: 'state-a',
    })

    const insert = proxy.calls.find((call) => call.sql.startsWith('insert'))!
    const nothing = [null, null, null, null, null, null]
    expect(insert.params).toEqual([
      'oidc',
      'google',
      GOOGLE_ID,
      ...nothing,
      'state-a',
      USER,
      USER,
      'google',
      GOOGLE_ID,
    ])
  })

  it('refuses a sign-in when the person has another Google account', async () => {
    insertWrites(false)

    const refused = link(googleAccount(BASE_SIGNIN_SCOPE))

    await expect(refused).rejects.toEqual(new OneGoogleAccountError('sign-in'))
    await expect(refused).rejects.toMatchObject({ refusal: 'sign-in' })
    expect(noteGoogleRefusal).toHaveBeenCalledWith('sign-in')
  })

  it('refuses a calendar connect when the person has another Google account', async () => {
    insertWrites(false)

    const refused = link(googleAccount(CALENDAR_CONNECT_SCOPE))

    await expect(refused).rejects.toMatchObject({ refusal: 'connect' })
    expect(noteGoogleRefusal).toHaveBeenCalledWith('connect')
  })
})

describe('authAdapter.linkAccount for another provider', () => {
  it('is Drizzle’s plain insert, tokens encrypted, no batch', async () => {
    await link({
      userId: USER,
      type: 'oauth',
      provider: 'other',
      providerAccountId: 'other-a',
      access_token: 'access-plain',
    })

    expect(proxy.calls).toHaveLength(1)
    const [insert] = proxy.calls
    expect(insert!.sql).toMatch(/^insert into "accounts" /)
    expect(insert!.params).not.toContain('access-plain')
    expect(noteGoogleRefusal).not.toHaveBeenCalled()
  })
})
