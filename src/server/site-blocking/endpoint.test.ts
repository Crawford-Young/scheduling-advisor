// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// GET /api/site-blocking (#841): the extension's one read. The request goes
// through the real verifier (prefix check and hash) and the real limiter
// seams; only the two stores, the Upstash limiters and `after` are stubbed.
// The same questions against Postgres: tests/integration/site-blocking.pg.test.ts.

const limiters = vi.hoisted(() => ({
  mcpIpRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  mcpBearerRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  blockerReadRatelimit: { limit: vi.fn() },
}))
const oauthStore = vi.hoisted(() => ({ findAccessToken: vi.fn(), touchGrant: vi.fn() }))
const blockingStore = vi.hoisted(() => ({ listSiteRules: vi.fn(), listTimedEvents: vi.fn() }))
const afterTasks = vi.hoisted((): (() => Promise<unknown>)[] => [])
const reportError = vi.hoisted(() => vi.fn())

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/redis', () => limiters)
vi.mock('@/lib/report-error', () => ({ reportError }))
vi.mock('next/server', () => ({
  after: (task: () => Promise<unknown>) => {
    afterTasks.push(task)
  },
}))
vi.mock('@/server/oauth/store', () => oauthStore)
vi.mock('@/server/site-blocking/store', () => blockingStore)

import * as route from '@/app/api/site-blocking/route'
import { BLOCKER_RESOURCE, MCP_RESOURCE, OAUTH_SCOPES } from '@/server/oauth/config'
import { hashSecret } from '@/server/oauth/crypto'
import { EXTENSION_CLIENT_ID } from '@/server/oauth/extension-client'
import { handleSiteBlocking } from './endpoint'

const USER = '0a000000-0000-4000-8000-00000000000a'
const NOW = new Date('2026-12-29T10:00:00.000Z')
const DAY_LATER = new Date('2026-12-30T10:00:00.000Z')
const TOKEN = `cyb_at_${'a'.repeat(43)}`
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
const HTTP_METHOD_NOT_ALLOWED = 405
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVER_ERROR = 500

const RECORD = {
  tokenId: 'token-row-1',
  userId: USER,
  grantId: 'grant-1',
  clientId: EXTENSION_CLIENT_ID,
  clientName: 'Cybond Site Blocker',
  scopes: ['blocker:read'],
  plan: 'comped',
  timeZone: 'Europe/London',
  expiresAt: DAY_LATER,
}
const RULES = [
  { id: 'rule-1', domain: 'example.com', titles: ['Gym'] },
  { id: 'rule-2', domain: 'example.org', titles: [] },
]
const GYM = {
  title: ' GYM ',
  startAt: new Date('2026-12-29T12:00:00.000Z'),
  endAt: new Date('2026-12-29T13:00:00.000Z'),
}
const DENTIST = { ...GYM, title: 'Dentist' }

function get(headers: Readonly<Record<string, string>> = {}, url = BLOCKER_RESOURCE): Request {
  return new Request(url, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } })
}

async function runAfterTasks(): Promise<void> {
  await Promise.all(afterTasks.splice(0).map((task) => task()))
}

const outage = (): Promise<never> => Promise.reject(new Error('upstash down'))

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  afterTasks.length = 0
  for (const limiter of Object.values(limiters)) limiter.limit.mockResolvedValue({ success: true })
  limiters.mcpIpRatelimit.getRemaining.mockResolvedValue({ remaining: 120, reset: 0, limit: 120 })
  limiters.mcpBearerRatelimit.getRemaining.mockResolvedValue({ remaining: 60, reset: 0, limit: 60 })
  oauthStore.findAccessToken.mockResolvedValue(RECORD)
  oauthStore.touchGrant.mockResolvedValue(true)
  blockingStore.listSiteRules.mockResolvedValue(RULES)
  blockingStore.listTimedEvents.mockResolvedValue([DENTIST, GYM])
})

afterEach(() => {
  vi.useRealTimers()
})

function expectNothingRead(): void {
  expect(blockingStore.listSiteRules).not.toHaveBeenCalled()
  expect(blockingStore.listTimedEvents).not.toHaveBeenCalled()
}

async function expectRefused(response: Response, status: number): Promise<void> {
  expect(response.status).toBe(status)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.text()).not.toContain('example.com')
  expectNothingRead()
}

describe('what the extension is answered', () => {
  it('is the caller’s rules and the windows of matching events, and nothing else', async () => {
    const response = await handleSiteBlocking(get())
    expect(response.status).toBe(HTTP_OK)
    expect(await response.json()).toStrictEqual({
      rules: [
        { domain: 'example.com', titles: ['Gym'] },
        { domain: 'example.org', titles: [] },
      ],
      windows: [
        { start: '2026-12-29T12:00:00.000Z', end: '2026-12-29T13:00:00.000Z', title: 'GYM' },
      ],
    })
  })

  it('reads the token’s user and the next 24 hours', async () => {
    await handleSiteBlocking(get())
    expect(oauthStore.findAccessToken).toHaveBeenCalledWith(hashSecret(TOKEN), BLOCKER_RESOURCE)
    expect(blockingStore.listSiteRules).toHaveBeenCalledWith(USER)
    expect(blockingStore.listTimedEvents).toHaveBeenCalledWith(USER, NOW, DAY_LATER)
  })

  it('reads no events when no rule lists a title', async () => {
    blockingStore.listSiteRules.mockResolvedValue([RULES[1]])
    const response = await handleSiteBlocking(get())
    expect(await response.json()).toStrictEqual({
      rules: [{ domain: 'example.org', titles: [] }],
      windows: [],
    })
    expect(blockingStore.listTimedEvents).not.toHaveBeenCalled()
  })

  it('is never cached, and opens to no other origin', async () => {
    const { headers } = await handleSiteBlocking(get({ origin: 'https://client.example' }))
    expect(headers.get('Cache-Control')).toBe('no-store')
    expect([...headers.keys()].filter((name) => name.startsWith('access-control'))).toEqual([])
  })

  it('stamps the grant after the answer; a fault there is reported and fails nothing', async () => {
    oauthStore.touchGrant.mockRejectedValue(new Error(`query with ${USER}`))
    expect((await handleSiteBlocking(get())).status).toBe(HTTP_OK)
    expect(oauthStore.touchGrant).not.toHaveBeenCalled()
    await runAfterTasks()
    expect(oauthStore.touchGrant).toHaveBeenCalledWith('grant-1')
    expect(reportError).toHaveBeenCalledWith(new Error('Site blocking grant stamp failed: Error'))
  })
})

describe('who is refused', () => {
  it('no token: a bare challenge, without a lookup', async () => {
    const response = await handleSiteBlocking(new Request(BLOCKER_RESOURCE))
    await expectRefused(response, HTTP_UNAUTHORIZED)
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer')
    expect(oauthStore.findAccessToken).not.toHaveBeenCalled()
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
  })

  it('an unknown, expired or revoked token, one of another resource, or a deleted person’s', async () => {
    // The store answers every one of these with no row.
    oauthStore.findAccessToken.mockResolvedValue(null)
    const response = await handleSiteBlocking(get({ 'x-forwarded-for': '203.0.113.9' }))
    await expectRefused(response, HTTP_UNAUTHORIZED)
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer error="invalid_token"')
    expect(limiters.mcpIpRatelimit.limit).toHaveBeenCalledTimes(1)
    expect(limiters.blockerReadRatelimit.limit).not.toHaveBeenCalled()
  })

  it.each(['Basic abc', 'Bearer', `Bearer ${TOKEN} extra`, 'Bearer session-token', TOKEN])(
    'an Authorization header that carries no Cybond access token (%s)',
    async (authorization) => {
      await expectRefused(await handleSiteBlocking(get({ authorization })), HTTP_UNAUTHORIZED)
      expect(oauthStore.findAccessToken).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['every calendar scope', { scopes: [...OAUTH_SCOPES] }],
    ['no scope', { scopes: [] }],
    ['the scope and a calendar one', { scopes: ['blocker:read', 'cybond.read'] }],
    ['the scope, given to another client', { clientId: 'dcr_other' }],
  ])('a token of this resource with %s', async (_name, changes) => {
    oauthStore.findAccessToken.mockResolvedValue({ ...RECORD, ...changes })
    await expectRefused(await handleSiteBlocking(get()), HTTP_UNAUTHORIZED)
  })

  it('a token made for /api/mcp, whatever it holds: it is looked up by this resource', async () => {
    oauthStore.findAccessToken.mockImplementation(async (_hash: string, resource: string) =>
      resource === MCP_RESOURCE ? RECORD : null,
    )
    await expectRefused(await handleSiteBlocking(get()), HTTP_UNAUTHORIZED)
  })

  it('a person whose plan has lapsed', async () => {
    oauthStore.findAccessToken.mockResolvedValue({ ...RECORD, plan: null })
    await expectRefused(await handleSiteBlocking(get()), HTTP_FORBIDDEN)
  })

  it.each(['?', `?access_token=${TOKEN}`, '?user=someone'])(
    'any query string (%s)',
    async (query) => {
      const response = await handleSiteBlocking(get({}, `${BLOCKER_RESOURCE}${query}`))
      await expectRefused(response, HTTP_BAD_REQUEST)
      expect(oauthStore.findAccessToken).not.toHaveBeenCalled()
    },
  )
})

describe('limits', () => {
  it.each(['mcpIpRatelimit', 'mcpBearerRatelimit'] as const)(
    'a spent %s refuses before the token is looked up',
    async (name) => {
      limiters[name].getRemaining.mockResolvedValue({ remaining: 0, reset: 0, limit: 60 })
      const response = await handleSiteBlocking(get())
      await expectRefused(response, HTTP_TOO_MANY_REQUESTS)
      expect(response.headers.get('Retry-After')).toBe('60')
      expect(oauthStore.findAccessToken).not.toHaveBeenCalled()
    },
  )

  it('a person over their own limit spends their token’s budget, never their IP’s', async () => {
    limiters.blockerReadRatelimit.limit.mockResolvedValue({ success: false })
    await expectRefused(await handleSiteBlocking(get()), HTTP_TOO_MANY_REQUESTS)
    expect(limiters.blockerReadRatelimit.limit).toHaveBeenCalledWith(`blocker:u:${USER}`)
    expect(limiters.mcpBearerRatelimit.limit).toHaveBeenCalledTimes(1)
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
    expect(afterTasks).toEqual([])
  })

  it('an outage of the limiter keeps the list readable', async () => {
    limiters.mcpIpRatelimit.getRemaining.mockImplementation(outage)
    limiters.mcpBearerRatelimit.getRemaining.mockImplementation(outage)
    limiters.blockerReadRatelimit.limit.mockImplementation(outage)
    expect((await handleSiteBlocking(get())).status).toBe(HTTP_OK)
  })
})

describe('a fault', () => {
  it.each([
    ['the token lookup', oauthStore.findAccessToken],
    ['the rules', blockingStore.listSiteRules],
    ['the events', blockingStore.listTimedEvents],
  ])('in %s answers a plain 500 and reports no query text', async (_name, call) => {
    call.mockRejectedValue(new Error(`select … ${USER}`))
    const response = await handleSiteBlocking(get())
    expect(response.status).toBe(HTTP_SERVER_ERROR)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ error: 'server_error' })
    expect(reportError).toHaveBeenCalledWith(new Error('Site blocking request failed: Error'))
    // Not a bad token: the caller's IP pays nothing for it.
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
  })
})

describe('the route', () => {
  it('serves GET, and answers OPTIONS 405 so nothing grants a cross-origin read', async () => {
    expect((await route.GET(get())).status).toBe(HTTP_OK)
    const options = route.OPTIONS()
    expect(options.status).toBe(HTTP_METHOD_NOT_ALLOWED)
    expect(options.headers.get('Allow')).toBe('GET')
    expect(Object.keys(route).sort()).toEqual(['GET', 'OPTIONS'])
  })
})
