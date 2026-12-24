import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Two people, one Google account (cybond-specs#63): Google's revoke ends the
// app's whole grant for the account, so a disconnect and a connect of it must
// never overlap. The real disconnect action and connect callback on a real
// Postgres; Google and Redis are stood in for below, with what each remembers.

const world = vi.hoisted(() => ({
  person: '',
  redisDown: false,
  locks: new Map<string, string>(),
  /** Runs before each try at a lock: what a test waits for there. */
  beforeLock: async (): Promise<void> => {},
  consent: { providerAccountId: '', refreshToken: '' },
}))
vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: async () => ({ user: { id: world.person } }), signIn: vi.fn() }))
vi.mock('@/lib/redis', () => {
  const up = (): void => {
    if (world.redisDown) throw new Error('Redis is down')
  }
  const ratelimit = { limit: async () => ({ success: true }) }
  return {
    ratelimit,
    googleDisconnectRatelimit: ratelimit,
    redis: {
      set: async (key: string, value: string) => {
        await world.beforeLock()
        up()
        if (world.locks.has(key)) return null
        world.locks.set(key, value)
        return 'OK'
      },
      get: async (key: string) => {
        up()
        return world.locks.get(key) ?? null
      },
      eval: async (_script: string, [key]: [string], [value]: [string]) => {
        up()
        if (world.locks.get(key) === value) world.locks.delete(key)
      },
    },
  }
})
vi.mock('@/server/connections/google-oauth', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  exchangeGoogleCode: async () => ({
    grant: {
      ...world.consent,
      accessToken: 'access',
      expiresAt: null,
      scopes: 'openid https://www.googleapis.com/auth/calendar.events.owned',
    },
  }),
}))

import { NextRequest } from 'next/server'
import { db } from '@/db'
import { accounts, connections, users } from '@/db/schema'
import { env } from '@/env'
import { encryptToken } from '@/lib/token-crypto'
import { GET } from '@/app/api/connect/google/callback/route'
import {
  disconnectGoogleCalendar,
  type GoogleDisconnectResult,
} from '@/server/actions/google-calendar'
import {
  connectCookieName,
  connectKey,
  newConnectTicket,
  sealConnect,
} from '@/server/connections/connect-cookie'
import { GOOGLE_ACCOUNT_LOCK_TTL_MS } from '@/server/connections/google-account-lock'
import { getConnection } from '@/server/connections/store'
import { googleRevokeUrl, googleTokenUrl } from '@/server/services/impl/google-api-root'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch } from './support/race'

const ONE = '93000000-0000-4000-8000-000000000651'
const TWO = '93000000-0000-4000-8000-000000000652'
const ACCOUNT = 'google-651'

/** The refresh tokens Google honours. A revoke of one ends them all: they are one grant. */
const live = new Set<string>()
let revokes: number
/** What a revoke does at Google once it has arrived; each test may slow it or lose its answer. */
let onRevoke: (token: string) => Promise<Response>
/** What happens once Google has confirmed a grant, before its connect goes on. */
let onceConfirmed: () => Promise<unknown>

async function revokeNow(): Promise<Response> {
  live.clear()
  return Response.json({})
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve = (): void => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function serveGoogle(): void {
  const database = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    if (input === googleRevokeUrl()) {
      revokes += 1
      return onRevoke(new URLSearchParams(String(init?.body)).get('token')!)
    }
    if (input !== googleTokenUrl()) return database(input, init)
    const token = new URLSearchParams(String(init?.body)).get('refresh_token')!
    if (live.has(token)) {
      await onceConfirmed()
      return Response.json({ access_token: 'refreshed', expires_in: 3599 })
    }
    return Response.json({ error: 'invalid_grant' }, { status: 400 })
  }
}

/** `userId` agrees at Google, which gives `refreshToken`, and comes back. Answers where they land. */
async function connect(userId: string, refreshToken: string): Promise<string> {
  world.person = userId
  world.consent = { providerAccountId: ACCOUNT, refreshToken }
  live.add(refreshToken)
  const ticket = newConnectTicket({
    userId,
    returnTo: '/calendar',
    nowSeconds: Math.floor(Date.now() / 1000),
  })
  const cookie = `${connectCookieName('google')}=${sealConnect(ticket, 'google', connectKey(env.AUTH_SECRET, 'google'))}`
  const url = `https://app.example.test/api/connect/google/callback?code=c&state=${ticket.state}`
  const response = await GET(new NextRequest(url, { headers: { cookie } }))
  const { pathname, searchParams } = new URL(response.headers.get('location')!)
  return searchParams.get('connect') ?? pathname
}

function disconnect(userId: string): Promise<GoogleDisconnectResult> {
  world.person = userId
  return disconnectGoogleCalendar()
}

/** Everyone Cybond shows as connected holds a grant Google honours. */
async function expectNobodyBroken(): Promise<void> {
  for (const userId of [ONE, TWO]) {
    const connection = await getConnection(userId, 'google')
    if (connection?.status === 'active') expect(live.size).toBeGreaterThan(0)
  }
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: ONE, email: 'pg-lock-one@example.test' },
    { id: TWO, email: 'pg-lock-two@example.test' },
  ])
})

beforeEach(async () => {
  await db.delete(connections)
  await db.delete(accounts)
  live.clear()
  world.locks.clear()
  world.redisDown = false
  world.beforeLock = async () => {}
  revokes = 0
  onRevoke = revokeNow
  onceConfirmed = async () => {}
  serveGoogle()
})

afterEach(() => {
  restoreFetch()
  vi.useRealTimers()
})

describe('two people with one Google account', () => {
  it('ends the grant only when the last of them disconnects', async () => {
    expect(await connect(ONE, 'one')).toBe('/calendar')
    expect(await connect(TWO, 'two')).toBe('/calendar')
    // Nothing to remove at Google: that would stop the calendar still connected with it.
    expect(await disconnect(ONE)).toEqual({ leftAtGoogle: false, unfinished: null })
    expect(revokes).toBe(0)
    expect((await getConnection(TWO, 'google'))?.status).toBe('active')
    expect(await disconnect(TWO)).toEqual({ leftAtGoogle: false, unfinished: null })
    expect(live.size).toBe(0)
  })

  it('makes a connect wait for a slow revoke, which it never survives half-connected', async () => {
    await connect(ONE, 'one')
    const arrived = deferred()
    const finish = deferred()
    onRevoke = async () => {
      arrived.resolve()
      await finish.promise
      return revokeNow()
    }
    const leaving = disconnect(ONE)
    await arrived.promise
    const joining = connect(TWO, 'two')
    // Time for a connect that does not wait to store its grant.
    await new Promise((done) => setTimeout(done, 500))
    expect(await getConnection(TWO, 'google')).toBeNull()
    finish.resolve()
    expect(await leaving).toEqual({ leftAtGoogle: false, unfinished: null })
    // The revoke ended the new grant as well: nothing is stored, and they are asked again.
    expect(await joining).toBe('not-saved')
    expect(await getConnection(TWO, 'google')).toBeNull()

    expect(await connect(TWO, 'two-again')).toBe('/calendar')
    expect(live).toContain('two-again')
  })

  it('refuses a connect that a revoke outlasts, and a second try works', async () => {
    await connect(ONE, 'one')
    const arrived = deferred()
    const finish = deferred()
    onRevoke = async () => {
      arrived.resolve()
      await finish.promise
      return revokeNow()
    }
    const leaving = disconnect(ONE)
    await arrived.promise
    expect(await connect(TWO, 'two')).toBe('busy')
    finish.resolve()
    await leaving
    expect(await connect(TWO, 'two-again')).toBe('/calendar')
    await expectNobodyBroken()
  })
})

describe('a connect that was held up', () => {
  it('stores nothing once its lock may have lapsed, so a revoke in between breaks nobody', async () => {
    const ended: string[] = []
    onRevoke = async (token) => {
      ended.push(token)
      return revokeNow()
    }
    expect(await connect(ONE, 'one')).toBe('/calendar')
    onceConfirmed = async () => {
      onceConfirmed = async () => {}
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + GOOGLE_ACCOUNT_LOCK_TTL_MS })
      world.locks.clear()
      await disconnect(ONE)
    }
    expect(await connect(TWO, 'two')).toBe('busy')
    // The first by the disconnect, the late one handed back by its own connect.
    expect(ended).toEqual(['one', 'two'])
    expect(await getConnection(TWO, 'google')).toBeNull()
    await expectNobodyBroken()
  })
})

describe('a connection whose own token stopped working', () => {
  it('is ended with the access token of the sign-in that shares its grant', async () => {
    await db.insert(connections).values({
      userId: ONE,
      provider: 'google',
      providerAccountId: ACCOUNT,
      refreshToken: encryptToken('dead'),
      scopes: 'openid',
    })
    await db.insert(accounts).values({
      userId: ONE,
      type: 'oidc',
      provider: 'google',
      providerAccountId: ACCOUNT,
      access_token: encryptToken('signed-in'),
      scope: 'openid email profile',
    })
    live.add('signed-in')
    onRevoke = async (token) =>
      live.has(token) ? revokeNow() : Response.json({ error: 'invalid_token' }, { status: 400 })
    expect(await disconnect(ONE)).toEqual({ leftAtGoogle: false, unfinished: null })
    expect(live.size).toBe(0)
  })
})

describe('two disconnects at once', () => {
  /** How many revokes were at Google together, at most. */
  let atOnce: number

  beforeEach(() => {
    let running = 0
    atOnce = 0
    onRevoke = async () => {
      running += 1
      atOnce = Math.max(atOnce, running)
      await new Promise((done) => setTimeout(done, 100))
      running -= 1
      if (live.size === 0) return Response.json({ error: 'invalid_token' }, { status: 400 })
      return revokeNow()
    }
  })

  it('of two people: both have forgotten it before either looks, and the grant still ends', async () => {
    await connect(ONE, 'one')
    await connect(TWO, 'two')
    const both = deferred()
    let waiting = 0
    world.beforeLock = async () => {
      waiting += 1
      if (waiting === 2) both.resolve()
      await both.promise
    }
    const answers = await Promise.all([disconnect(ONE), disconnect(TWO)])
    // The second waited its turn, and found the grant gone.
    expect(answers).toEqual([
      { leftAtGoogle: false, unfinished: null },
      { leftAtGoogle: false, unfinished: null },
    ])
    expect(revokes).toBe(2)
    expect(atOnce).toBe(1)
    expect(live.size).toBe(0)
    expect(world.locks.size).toBe(0)
  })

  it('of one person, in two tabs: one grant, one revoke', async () => {
    await connect(ONE, 'one')
    const answers = await Promise.all([disconnect(ONE), disconnect(ONE)])
    expect(answers).toEqual([
      { leftAtGoogle: false, unfinished: null },
      { leftAtGoogle: false, unfinished: null },
    ])
    expect(revokes).toBe(1)
    expect(live.size).toBe(0)
    expect(await getConnection(ONE, 'google')).toBeNull()
  })

  it('of two people, one refused the lock: nothing is sent for them, and they are told', async () => {
    await connect(ONE, 'one')
    await connect(TWO, 'two')
    const arrived = deferred()
    const finish = deferred()
    onRevoke = async () => {
      arrived.resolve()
      await finish.promise
      return revokeNow()
    }
    const both = deferred()
    let waiting = 0
    world.beforeLock = async () => {
      waiting += 1
      if (waiting === 2) both.resolve()
      await both.promise
    }
    const leaving = [disconnect(ONE), disconnect(TWO)]
    await arrived.promise
    // The other gives up on the lock while the first is still at Google.
    expect(await Promise.race(leaving)).toEqual({ leftAtGoogle: true, unfinished: null })
    expect(revokes).toBe(1)
    finish.resolve()
    expect(await Promise.all(leaving)).toContainEqual({ leftAtGoogle: false, unfinished: null })
    expect(live.size).toBe(0)
  })
})

describe('a revoke that timed out', () => {
  it('keeps the same person from reconnecting until it can no longer take effect', async () => {
    await connect(ONE, 'one')
    onRevoke = async () => {
      throw new DOMException('Late', 'TimeoutError')
    }
    expect(await disconnect(ONE)).toEqual({ leftAtGoogle: true, unfinished: null })

    expect(await connect(ONE, 'again')).toBe('busy')
    expect(await getConnection(ONE, 'google')).toBeNull()
    // Google gets to it after all, and it takes every grant of the account.
    await revokeNow()
    world.locks.clear()

    expect(await connect(ONE, 'third')).toBe('/calendar')
    expect((await getConnection(ONE, 'google'))?.status).toBe('active')
    expect(live).toContain('third')
  })
})

describe('while Redis is down', () => {
  it('sends no revoke, says so, and connects nobody until it is back', async () => {
    await connect(ONE, 'one')
    world.redisDown = true
    expect(await disconnect(ONE)).toEqual({ leftAtGoogle: true, unfinished: null })
    expect(revokes).toBe(0)
    expect(await getConnection(ONE, 'google')).toBeNull()
    expect(await connect(TWO, 'two')).toBe('busy')
    expect(await getConnection(TWO, 'google')).toBeNull()
    world.redisDown = false
    expect(await connect(TWO, 'two-again')).toBe('/calendar')
    await expectNobodyBroken()
  })

  it('refuses a connect while a revoke that took the lock before is still at Google', async () => {
    await connect(ONE, 'one')
    const arrived = deferred()
    const finish = deferred()
    onRevoke = async () => {
      arrived.resolve()
      await finish.promise
      return revokeNow()
    }
    const leaving = disconnect(ONE)
    await arrived.promise
    world.redisDown = true
    expect(await connect(TWO, 'two')).toBe('busy')
    finish.resolve()
    await leaving
    await expectNobodyBroken()
  })
})
