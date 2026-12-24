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
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { connections, users } from '@/db/schema'
import { CALENDAR_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { encryptToken } from '@/lib/token-crypto'
import { deleteAccount } from '@/server/account-delete/delete-account'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch } from './support/race'

const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
const DELETED = { status: 'deleted' }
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

function answerWith(redis: RedisState): void {
  const send = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.href === REVOKE_URL) {
      revoked.push(String(new URLSearchParams(init?.body as URLSearchParams).get('token')))
      return new Response(null)
    }
    if (url.hostname !== 'integration.upstash.invalid') return send(input, init)
    return REDIS_ANSWERS[redis](JSON.parse(String(init?.body)) as Batch)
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

async function connect(userId: string, providerAccountId: string): Promise<void> {
  await db.insert(connections).values({
    userId,
    provider: 'google',
    providerAccountId,
    refreshToken: encryptToken(`calendar-${userId}`),
    scopes: CALENDAR_CONNECT_SCOPE,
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
      await expect(remove(ada)).resolves.toEqual({
        ...DELETED,
        notice: expect.stringContaining('at Google') as string,
      })
      expect(Date.now() - started).toBeLessThan(LONGEST_MS)
      expect(revoked).toEqual([])
      expect(await isGone(ada)).toBe(true)
    },
  )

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
})
