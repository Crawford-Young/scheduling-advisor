import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The Google half of deleting an account, with the lock, the revoke and the
// Redis clean-up all real: only the answers of Google and Redis are made up.
// The page allows a deletion 60 s, so a Redis that is down may not use them up.

vi.mock('server-only', () => ({}))
vi.mock('@/lib/stripe', async () => {
  const { FakeStripe } = await import('../mocks/fake-stripe')
  return { stripe: new FakeStripe().client }
})

import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, connections, users } from '@/db/schema'
import { CALENDAR_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { encryptToken } from '@/lib/token-crypto'
import { deleteAccount } from '@/server/account-delete/delete-account'
import { dropGoogleGrants, forgetGoogleConnection } from '@/server/connections/store'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch } from './support/race'

const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
/** What Google says of a token that ran out, too. */
const GONE = { error: 'invalid_token' }
const DELETED = { status: 'deleted' }
const DELETED_BUT_LISTED = {
  status: 'deleted',
  notice: expect.stringContaining('Google may still list Cybond') as string,
}
/** Well inside the page's limit, with Google's own time still to come. */
const LONGEST_MS = 15_000

/** The client sends its commands in batches, each a list that starts with the command's name. */
type Batch = readonly (readonly unknown[])[]
type RedisState = 'up' | 'hanging' | 'refusing'
const REDIS_ANSWERS: Readonly<Record<RedisState, (batch: Batch) => Promise<Response>>> = {
  up: async (batch) =>
    Response.json(batch.map(([command]) => ({ result: command === 'set' ? 'OK' : 1 }))),
  hanging: () => new Promise(() => undefined),
  refusing: async () => {
    throw new TypeError('fetch failed')
  },
}

let revoked: string[] = []
let googleAnswer: (token: string) => Response | Promise<Response>

function answerWith(redis: RedisState): void {
  const send = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.href === REVOKE_URL) {
      const token = String(new URLSearchParams(init?.body as URLSearchParams).get('token'))
      revoked.push(token)
      return googleAnswer(token)
    }
    if (url.hostname !== 'integration.upstash.invalid') return send(input, init)
    return REDIS_ANSWERS[redis](JSON.parse(String(init?.body)) as Batch)
  }
}

/**
 * Runs `change` while Postgres refuses to delete any account. The trigger's name
 * sorts after the cascades', so it raises once they have removed the person's rows.
 */
async function whileDeletesFail(change: () => Promise<void>): Promise<void> {
  await db.execute(sql`
    create function refuse_user_delete() returns trigger language plpgsql as $$
    begin
      raise exception 'refused by the test';
    end $$`)
  try {
    await db.execute(sql`
      create trigger refuse_user_delete after delete on users
      for each row execute function refuse_user_delete()`)
    await change()
  } finally {
    await db.execute(sql`drop function refuse_user_delete() cascade`)
  }
}

interface Person {
  readonly id: string
  readonly username: string
}

async function seedUser(): Promise<Person> {
  const id = randomUUID()
  const username = `user_${id.slice(0, 8)}`
  await db.insert(users).values({ id, username, email: `${username}@example.test` })
  return { id, username }
}

async function connect(
  userId: string,
  providerAccountId: string,
  refreshToken = encryptToken(`calendar-${userId}`),
): Promise<void> {
  await db.insert(connections).values({
    userId,
    provider: 'google',
    providerAccountId,
    refreshToken,
    scopes: CALENDAR_CONNECT_SCOPE,
  })
}

interface SignInTokens {
  readonly refresh?: string
  readonly access?: string
  readonly scope?: string
}

/** A sign-in without the calendar, as one is after another account's took over. */
async function signIn(
  userId: string,
  providerAccountId: string,
  { refresh, access, scope = 'openid email profile' }: SignInTokens,
): Promise<void> {
  await db.insert(accounts).values({
    userId,
    type: 'oidc',
    provider: 'google',
    providerAccountId,
    refresh_token: refresh,
    access_token: access,
    scope,
  })
}

const remove = ({ id, username }: Person): ReturnType<typeof deleteAccount> =>
  deleteAccount(id, username)

const isGone = async ({ id }: Person): Promise<boolean> =>
  (await db.$count(users, eq(users.id, id))) === 0

describe('ending what a deleted person allowed at Google', () => {
  beforeAll(resetDatabase)
  beforeEach(() => {
    revoked = []
    googleAnswer = () => new Response(null)
  })
  afterEach(restoreFetch)

  it('ends it, and has nothing more to say', async () => {
    const ada = await seedUser()
    await connect(ada.id, 'google-ended')
    answerWith('up')
    await expect(remove(ada)).resolves.toEqual(DELETED)
    expect(revoked).toEqual([`calendar-${ada.id}`])
  })

  it.each(['hanging', 'refusing'] as const)(
    'deletes in good time with Redis %s, sends no revoke and says what is left',
    async (redis) => {
      const ada = await seedUser()
      await connect(ada.id, `google-${redis}`)
      answerWith(redis)
      const started = Date.now()
      await expect(remove(ada)).resolves.toEqual(DELETED_BUT_LISTED)
      expect(Date.now() - started).toBeLessThan(LONGEST_MS)
      expect(revoked).toEqual([])
      expect(await isGone(ada)).toBe(true)
    },
  )

  it('keeps every token and revokes nothing when the delete fails, and a second try ends it', async () => {
    const ada = await seedUser()
    await connect(ada.id, 'google-kept')
    // Not a calendar, so no "still in use" check would hold a revoke of it back.
    await signIn(ada.id, 'google-kept-sign-in', { refresh: encryptToken('sign-in') })
    const readTokens = async (): Promise<unknown> => [
      await db.select().from(connections).where(eq(connections.userId, ada.id)),
      await db.select().from(accounts).where(eq(accounts.userId, ada.id)),
    ]
    const before = await readTokens()
    answerWith('up')
    await whileDeletesFail(async () => {
      await expect(remove(ada)).resolves.toEqual({
        status: 'not_deleted',
        subscriptionEnded: false,
      })
    })
    expect(revoked).toEqual([])
    expect(await isGone(ada)).toBe(false)
    expect(await readTokens()).toEqual(before)

    await expect(remove(ada)).resolves.toEqual(DELETED)
    // Two Google accounts are ended side by side, in either order.
    expect(revoked.toSorted()).toEqual([`calendar-${ada.id}`, 'sign-in'])
    expect(await isGone(ada)).toBe(true)
  })

  it('deletes the account and says what is left when the revoke fails after it', async () => {
    const ada = await seedUser()
    await connect(ada.id, 'google-unrevoked')
    let wasGone = false
    googleAnswer = async () => {
      wasGone = await isGone(ada)
      return new Response(null, { status: 503 })
    }
    answerWith('up')
    await expect(remove(ada)).resolves.toEqual(DELETED_BUT_LISTED)
    expect(revoked).toEqual([`calendar-${ada.id}`])
    expect(wasGone).toBe(true)
    expect(await isGone(ada)).toBe(true)
  })

  it('leaves a Google account someone else still uses, until they are deleted too', async () => {
    const [ada, ben] = [await seedUser(), await seedUser()]
    await connect(ada.id, 'google-shared')
    await connect(ben.id, 'google-shared')
    answerWith('up')
    await expect(remove(ada)).resolves.toEqual(DELETED)
    expect(revoked).toEqual([])
    const kept = await db.query.connections.findFirst({ where: eq(connections.userId, ben.id) })
    expect(kept).toMatchObject({ status: 'active' })
    await expect(remove(ben)).resolves.toEqual(DELETED)
    expect(revoked).toEqual([`calendar-${ben.id}`])
  })

  it('ends a sign-in whose calendar scopes went but whose tokens stayed', async () => {
    const ada = await seedUser()
    await signIn(ada.id, 'google-kept', { refresh: encryptToken('kept') })
    answerWith('up')
    await expect(remove(ada)).resolves.toEqual(DELETED)
    expect(revoked).toEqual(['kept'])
  })

  it.each([
    ['refuses', () => new Response(null, { status: 503 })],
    ['no longer knows the access token', () => Response.json(GONE, { status: 400 })],
  ])('says a plain sign-in is still listed when Google %s', async (_case, answer) => {
    const ada = await seedUser()
    await signIn(ada.id, `google-${ada.id}`, { access: 'short-lived' })
    googleAnswer = answer
    answerWith('up')
    await expect(remove(ada)).resolves.toEqual(DELETED_BUT_LISTED)
    expect(revoked).toEqual(['short-lived'])
  })

  it('ends a plain sign-in with another Google account after the calendar was disconnected', async () => {
    const ada = await seedUser()
    await connect(ada.id, 'google-calendar')
    await signIn(ada.id, 'google-plain', { access: 'plain' })
    const dropped = await dropGoogleGrants(ada.id)
    expect(dropped.map(({ providerAccountId }) => providerAccountId)).toEqual(['google-calendar'])
    await forgetGoogleConnection(ada.id)
    answerWith('up')
    await expect(remove(ada)).resolves.toEqual(DELETED)
    expect(revoked).toEqual(['plain'])
  })

  it('says a sign-in is still listed when a disconnect took its tokens', async () => {
    const ada = await seedUser()
    await signIn(ada.id, 'google-cleared', {
      refresh: encryptToken('calendar'),
      scope: CALENDAR_CONNECT_SCOPE,
    })
    await dropGoogleGrants(ada.id)
    await forgetGoogleConnection(ada.id)
    answerWith('up')
    await expect(remove(ada)).resolves.toEqual(DELETED_BUT_LISTED)
    expect(revoked).toEqual([])
  })

  it('uses the sign-in’s token when the connection’s cannot be read', async () => {
    const ada = await seedUser()
    await connect(ada.id, 'google-unreadable', 'v1:AAAA:AAAA:AAAA')
    await signIn(ada.id, 'google-unreadable', { refresh: 'readable' })
    answerWith('up')
    await expect(remove(ada)).resolves.toEqual(DELETED)
    expect(revoked).toEqual(['readable'])
  })

  it('uses the sign-in’s token when the connection’s has stopped working', async () => {
    const ada = await seedUser()
    await connect(ada.id, 'google-stopped', encryptToken('stopped'))
    await signIn(ada.id, 'google-stopped', { refresh: encryptToken('works') })
    googleAnswer = (token) =>
      token === 'works' ? new Response(null) : Response.json(GONE, { status: 400 })
    answerWith('up')
    await expect(remove(ada)).resolves.toEqual(DELETED)
    expect(revoked).toEqual(['stopped', 'works'])
  })
})
