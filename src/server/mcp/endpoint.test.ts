// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// POST /api/mcp, the bearer-token resource server (cybond-specs#37, design
// §2.6, §9-§11). Each case is named after the threat it holds. The request
// goes through the real SDK handler, the real server, the real verifier
// (prefix check and hash) and the real limiter seams; only the store, the
// Upstash limiters, the cores and `after` are stubbed.

const limiters = vi.hoisted(() => ({
  mcpIpRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  mcpBearerRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  mcpTokenRatelimit: { limit: vi.fn() },
  mcpReadRatelimit: { limit: vi.fn() },
  mcpWriteRatelimit: { limit: vi.fn() },
}))
const store = vi.hoisted(() => ({
  findAccessToken: vi.fn(),
  touchGrant: vi.fn(),
  reserveAuditRow: vi.fn(),
  finishAuditRow: vi.fn(),
}))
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
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/oauth/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/oauth/store')>()),
  ...store,
}))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({ resolveSharingFor: vi.fn() }))
vi.mock('@/server/core/reads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/reads')>()),
  getHabitsFor: vi.fn(),
  getScheduleFor: vi.fn(),
}))
vi.mock('@/server/core/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/events')>()),
  createEventFor: vi.fn(),
}))
vi.mock('@/server/mcp/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/mcp/server')>()
  return { ...actual, createMcpServer: vi.fn(actual.createMcpServer) }
})

import { SITE_URL } from '@/lib/site-routes'
import { createEventFor } from '@/server/core/events'
import { getHabitsFor, getScheduleFor } from '@/server/core/reads'
import { PLAN_INACTIVE_MESSAGE, WRITE_BLOCKED_MESSAGE, createMcpServer } from '@/server/mcp/server'
import { MCP_RESOURCE } from '@/server/oauth/config'
import { hashSecret } from '@/server/oauth/crypto'
import { MCP_BODY_MAX_BYTES, auditAction, handleMcp } from './endpoint'

const USER = '0a000000-0000-4000-8000-00000000000a'
const OTHER_USER = '0b000000-0000-4000-8000-00000000000b'
const EVENT_ID = '0e000000-0000-4000-8000-00000000000e'
const TOKEN = `cyb_at_${'a'.repeat(43)}`
const METADATA_URL = `${SITE_URL}/.well-known/oauth-protected-resource/api/mcp`
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
const HTTP_PAYLOAD_TOO_LARGE = 413
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVER_ERROR = 500
const THIRTY_MINUTES_MS = 30 * 60 * 1000
const ALL_SCOPES = ['cybond.read', 'cybond.write', 'cybond.checkins']

const RECORD = {
  tokenId: 'token-row-1',
  userId: USER,
  grantId: 'grant-1',
  clientId: 'https://client.example/meta.json',
  clientName: 'Client',
  scopes: ALL_SCOPES,
  plan: 'comped',
  timeZone: 'Europe/London',
  expiresAt: new Date(Date.now() + THIRTY_MINUTES_MS),
}
const HABITS = { timeZone: 'Europe/London', habits: [], nextCursor: null, untrustedFields: [] }
const SCHEDULE = { timeZone: 'Europe/London', events: [], nextCursor: null, untrustedFields: [] }
const RANGE = { from: '2026-12-01', to: '2026-12-07' }
const ROW = {
  id: EVENT_ID,
  userId: USER,
  seriesId: null,
  title: 'Dentist',
  description: null,
  location: null,
  startAt: null,
  endAt: null,
  allDay: false,
  status: 'pending',
  color: '#ff0000',
  visibility: 'public',
  locationVisible: true,
  descriptionVisible: true,
  tracked: false,
  weeklyTarget: null,
  fixed: false,
  details: [],
  remindMinutesBefore: 10,
  reminderSentAt: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
}

interface RequestOptions {
  readonly headers?: Readonly<Record<string, string>>
  readonly url?: string
}

interface RpcReply {
  readonly result?: {
    readonly content: readonly { readonly text: string }[]
    readonly isError?: boolean
  }
  readonly error?: { readonly code: number; readonly message: string }
}

function mcpRequest(body: unknown, options: RequestOptions = {}): Request {
  return new Request(options.url ?? MCP_RESOURCE, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      authorization: `Bearer ${TOKEN}`,
      ...options.headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function toolCall(name: string, args: unknown): unknown {
  return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }
}

/** The one JSON-RPC message of an answer, sent as JSON or as one SSE event. */
async function replyOf(response: Response): Promise<RpcReply> {
  const text = await response.text()
  const data = text.split('\n').find((line) => line.startsWith('data: '))
  return JSON.parse(data === undefined ? text : data.slice('data: '.length)) as RpcReply
}

async function textOf(response: Response): Promise<string> {
  const reply = await replyOf(response)
  return reply.result?.content[0]?.text ?? ''
}

async function runAfterTasks(): Promise<void> {
  await Promise.all(afterTasks.splice(0).map((task) => task()))
}

const outage = (): Promise<never> => Promise.reject(new Error('upstash down'))
const IP_BUDGET_LEFT = { remaining: 120, reset: 0, limit: 120 }
const BEARER_BUDGET_LEFT = { remaining: 60, reset: 0, limit: 60 }
const BEARER_KEY = `mcp:th:${hashSecret(`mcp-bucket:${TOKEN}`)}`

beforeEach(() => {
  vi.clearAllMocks()
  afterTasks.length = 0
  for (const limiter of Object.values(limiters)) limiter.limit.mockResolvedValue({ success: true })
  limiters.mcpIpRatelimit.getRemaining.mockResolvedValue(IP_BUDGET_LEFT)
  limiters.mcpBearerRatelimit.getRemaining.mockResolvedValue(BEARER_BUDGET_LEFT)
  store.findAccessToken.mockResolvedValue(RECORD)
  store.touchGrant.mockResolvedValue(true)
  store.reserveAuditRow.mockResolvedValue('audit-row-1')
  store.finishAuditRow.mockResolvedValue(undefined)
  vi.mocked(getHabitsFor).mockResolvedValue({ data: HABITS })
  vi.mocked(getScheduleFor).mockResolvedValue({ data: SCHEDULE })
  vi.mocked(createEventFor).mockResolvedValue({ data: ROW } as never)
})

afterEach(() => {
  afterTasks.length = 0
})

describe('no bearer: discovery challenge (RFC 9728)', () => {
  it('answers 401 with exactly the resource_metadata challenge and never redirects', async () => {
    const request = mcpRequest(toolCall('get_habits', {}), { headers: { authorization: '' } })
    request.headers.delete('authorization')
    const response = await handleMcp(request)
    expect(response.status).toBe(HTTP_UNAUTHORIZED)
    expect(response.headers.get('WWW-Authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`,
    )
    expect(response.headers.get('Location')).toBeNull()
    expect(store.findAccessToken).not.toHaveBeenCalled()
    expect(createMcpServer).not.toHaveBeenCalled()
  })
})

describe('stolen access token after revoke', () => {
  it('answers a revoked or unknown token 401 invalid_token with the metadata URL', async () => {
    store.findAccessToken.mockResolvedValueOnce(null)
    const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(response.status).toBe(HTTP_UNAUTHORIZED)
    const challenge = response.headers.get('WWW-Authenticate') ?? ''
    expect(challenge).toMatch(/^Bearer /)
    expect(challenge).toContain('error="invalid_token"')
    expect(challenge).toContain(`resource_metadata="${METADATA_URL}"`)
    expect(response.headers.get('Location')).toBeNull()
    expect(store.findAccessToken).toHaveBeenCalledWith(hashSecret(TOKEN), MCP_RESOURCE)
    expect(getHabitsFor).not.toHaveBeenCalled()
  })

  it('refuses a refresh token or a session token as the bearer without a query', async () => {
    for (const bearer of [`cyb_rt_${'b'.repeat(43)}`, 'an-authjs-session-token']) {
      const request = mcpRequest(toolCall('get_habits', {}), {
        headers: { authorization: `Bearer ${bearer}` },
      })
      const response = await handleMcp(request)
      expect(response.status).toBe(HTTP_UNAUTHORIZED)
      expect(response.headers.get('WWW-Authenticate')).toContain('error="invalid_token"')
    }
    expect(store.findAccessToken).not.toHaveBeenCalled()
  })

  it('refuses a token the store reports for another resource (audience)', async () => {
    store.findAccessToken.mockImplementationOnce((_hash: string, resource: string) =>
      Promise.resolve(resource === 'https://elsewhere.example/mcp' ? RECORD : null),
    )
    const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(response.status).toBe(HTTP_UNAUTHORIZED)
  })
})

describe('cross-user: the token is the only identity', () => {
  it('reads as the token user whatever headers, query or _meta name', async () => {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_habits', arguments: {}, _meta: { userId: OTHER_USER } },
    }
    const response = await handleMcp(
      mcpRequest(body, {
        url: `${MCP_RESOURCE}?userId=${OTHER_USER}`,
        headers: { 'x-user-id': OTHER_USER, 'x-cybond-user': OTHER_USER },
      }),
    )
    expect(response.status).toBe(HTTP_OK)
    expect((await replyOf(response)).result?.isError).toBeFalsy()
    expect(getHabitsFor).toHaveBeenCalledTimes(1)
    expect(getHabitsFor).toHaveBeenCalledWith(USER, expect.anything())
  })

  it('never reaches a core with a userId given as an argument', async () => {
    const response = await handleMcp(mcpRequest(toolCall('get_habits', { userId: OTHER_USER })))
    expect(response.status).toBe(HTTP_OK)
    expect((await replyOf(response)).result?.isError).toBe(true)
    expect(getHabitsFor).not.toHaveBeenCalled()
  })
})

describe('a token of the site blocking extension (#841)', () => {
  it('asks the store only for tokens of /api/mcp', async () => {
    await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(store.findAccessToken).toHaveBeenCalledWith(hashSecret(TOKEN), MCP_RESOURCE)
  })

  it.each([[['blocker:read']], [['cybond.read', 'blocker:read']]])(
    'is no bearer here, whatever its row says: %j',
    async (scopes) => {
      store.findAccessToken.mockResolvedValue({ ...RECORD, scopes })
      const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
      expect(response.status).toBe(HTTP_UNAUTHORIZED)
      expect(createMcpServer).not.toHaveBeenCalled()
      expect(getHabitsFor).not.toHaveBeenCalled()
      expect(store.touchGrant).not.toHaveBeenCalled()
    },
  )
})

describe('forged actor', () => {
  it('builds the server (which runs checkedActor) only from the verified token row', async () => {
    await handleMcp(
      mcpRequest(toolCall('get_habits', {}), { headers: { 'x-user-id': OTHER_USER } }),
    )
    expect(createMcpServer).toHaveBeenCalledTimes(1)
    const [claims, options] = vi.mocked(createMcpServer).mock.calls[0]!
    expect(claims).toEqual({
      userId: USER,
      grantId: 'grant-1',
      clientName: 'Client',
      scopes: ALL_SCOPES,
      timeZone: 'Europe/London',
      planActive: true,
    })
    expect(typeof options?.writeHooks?.beforeWrite).toBe('function')
    expect(typeof options?.writeHooks?.afterWrite).toBe('function')
    expect(options?.readHooks).toBeUndefined()
  })

  it('passes a stored zone that is a raw offset or not a name as UTC', async () => {
    for (const timeZone of ['+02:00', '-0500', '']) {
      vi.mocked(createMcpServer).mockClear()
      store.findAccessToken.mockResolvedValueOnce({ ...RECORD, timeZone })
      await handleMcp(mcpRequest(toolCall('get_habits', {})))
      expect(vi.mocked(createMcpServer).mock.calls[0]![0].timeZone).toBe('UTC')
    }
  })

  it('answers 500 and serves nothing when the token row is not a valid actor', async () => {
    store.findAccessToken.mockResolvedValueOnce({ ...RECORD, userId: 'not-a-uuid' })
    const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(response.status).toBe(HTTP_SERVER_ERROR)
    expect((await replyOf(response)).error?.code).toBeDefined()
    expect(vi.mocked(createMcpServer).mock.results[0]?.type).toBe('throw')
    expect(getHabitsFor).not.toHaveBeenCalled()
  })
})

describe('large bodies (64 KiB)', () => {
  it('refuses a declared Content-Length over the cap with 413, before auth', async () => {
    const request = mcpRequest(toolCall('get_habits', {}), {
      headers: { 'content-length': String(MCP_BODY_MAX_BYTES + 1) },
    })
    const response = await handleMcp(request)
    expect(response.status).toBe(HTTP_PAYLOAD_TOO_LARGE)
    expect(store.findAccessToken).not.toHaveBeenCalled()
  })

  it('refuses an actual body over the cap with 413 whatever it declares', async () => {
    const padding = 'x'.repeat(MCP_BODY_MAX_BYTES)
    const response = await handleMcp(mcpRequest(toolCall('get_habits', { padding })))
    expect(response.status).toBe(HTTP_PAYLOAD_TOO_LARGE)
    expect(getHabitsFor).not.toHaveBeenCalled()
  })
})

describe('query token', () => {
  it('refuses any access_token in the query with 400, even beside a valid header', async () => {
    const response = await handleMcp(
      mcpRequest(toolCall('get_habits', {}), { url: `${MCP_RESOURCE}?access_token=${TOKEN}` }),
    )
    expect(response.status).toBe(HTTP_BAD_REQUEST)
    expect(await response.text()).not.toContain(TOKEN)
    expect(store.findAccessToken).not.toHaveBeenCalled()
  })
})

describe('browser origin / DNS rebinding', () => {
  it.each([SITE_URL, 'https://evil.example', 'null', 'http://localhost:3000'])(
    'refuses Origin %s with 403',
    async (origin) => {
      const response = await handleMcp(
        mcpRequest(toolCall('get_habits', {}), { headers: { origin } }),
      )
      expect(response.status).toBe(HTTP_FORBIDDEN)
      expect(store.findAccessToken).not.toHaveBeenCalled()
    },
  )
})

describe('JSON-RPC batches', () => {
  it('refuses a batch array with 400: it would pass the limits and hooks as one call', async () => {
    const batch = [
      toolCall('create_event', { title: 'A' }),
      toolCall('create_event', { title: 'B' }),
    ]
    const response = await handleMcp(mcpRequest(batch))
    expect(response.status).toBe(HTTP_BAD_REQUEST)
    expect(createEventFor).not.toHaveBeenCalled()
    expect(createMcpServer).not.toHaveBeenCalled()
  })

  it('refuses a body that is not JSON with 400', async () => {
    const response = await handleMcp(mcpRequest('{"jsonrpc":'))
    expect(response.status).toBe(HTTP_BAD_REQUEST)
    expect(createMcpServer).not.toHaveBeenCalled()
  })
})

describe('rate limits (design §9)', () => {
  it.each([
    ['per token', limiters.mcpTokenRatelimit, 'mcp:t:token-row-1'],
    ['per user', limiters.mcpReadRatelimit, `mcp:u:${USER}`],
  ])(
    'answers 429 with a JSON-RPC error and Retry-After 60 when over %s',
    async (_, limiter, key) => {
      limiter.limit.mockResolvedValueOnce({ success: false })
      const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
      expect(response.status).toBe(HTTP_TOO_MANY_REQUESTS)
      expect(response.headers.get('Retry-After')).toBe('60')
      const reply = await replyOf(response)
      expect(reply.error?.message).toBeTruthy()
      expect(limiter.limit).toHaveBeenCalledWith(key)
      expect(getHabitsFor).not.toHaveBeenCalled()
    },
  )
})

describe('limiter order: user, then token', () => {
  it('peeks the caller IP, then the bearer, then checks the user and token', async () => {
    await handleMcp(mcpRequest(toolCall('get_habits', {})))
    const order = [
      limiters.mcpIpRatelimit.getRemaining,
      limiters.mcpBearerRatelimit.getRemaining,
      store.findAccessToken,
      limiters.mcpReadRatelimit.limit,
      limiters.mcpTokenRatelimit.limit,
    ].map((check) => check.mock.invocationCallOrder[0] ?? Number.NaN)
    expect(order.every(Number.isFinite)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('never spends the token bucket on a request the user limit refuses', async () => {
    limiters.mcpReadRatelimit.limit.mockResolvedValueOnce({ success: false })
    const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(response.status).toBe(HTTP_TOO_MANY_REQUESTS)
    expect(limiters.mcpTokenRatelimit.limit).not.toHaveBeenCalled()
  })
})

// Client ids are public: other accounts using the same client, each at its
// own cap, must never refuse this client's other users. There is no
// per-client bucket for them to fill: the per-user read limit bounds every
// user and client pair (#342).
describe('no per-client bucket: one set of accounts cannot fill a client for others', () => {
  it('serves another user of a client whose 20 other users are all at their own cap', async () => {
    const USER_CAP = 2
    const ATTACKERS = 20
    const counts = new Map<string, number>()
    limiters.mcpReadRatelimit.limit.mockImplementation(async (key: string) => {
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      return { success: count <= USER_CAP }
    })
    for (let i = 0; i < ATTACKERS; i += 1) {
      const attacker = {
        ...RECORD,
        userId: `0c000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`,
        tokenId: `attacker-token-${i}`,
      }
      for (let n = 0; n <= USER_CAP; n += 1) store.findAccessToken.mockResolvedValueOnce(attacker)
      for (let n = 0; n < USER_CAP; n += 1) {
        expect((await handleMcp(mcpRequest(toolCall('get_habits', {})))).status).toBe(HTTP_OK)
      }
      expect((await handleMcp(mcpRequest(toolCall('get_habits', {})))).status).toBe(
        HTTP_TOO_MANY_REQUESTS,
      )
    }
    expect((await handleMcp(mcpRequest(toolCall('get_habits', {})))).status).toBe(HTTP_OK)
    expect(limiters.mcpReadRatelimit.limit).toHaveBeenLastCalledWith(`mcp:u:${USER}`)
    const keys = Object.values(limiters).flatMap((limiter) => [
      ...limiter.limit.mock.calls,
      ...('getRemaining' in limiter ? limiter.getRemaining.mock.calls : []),
    ])
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.filter(([key]) => String(key).includes(RECORD.clientId))).toEqual([])
  })
})

describe('pre-auth IP limit: random bearers cannot buy unlimited token lookups', () => {
  const IP = '203.0.113.7'
  const fromIp = (headers: Readonly<Record<string, string>> = {}): Request =>
    mcpRequest(toolCall('get_habits', {}), { headers: { 'x-forwarded-for': IP, ...headers } })

  it('answers 429 with Retry-After 60 before any token lookup once the IP is spent', async () => {
    limiters.mcpIpRatelimit.getRemaining.mockResolvedValueOnce({ ...IP_BUDGET_LEFT, remaining: 0 })
    const response = await handleMcp(fromIp())
    expect(response.status).toBe(HTTP_TOO_MANY_REQUESTS)
    expect(response.headers.get('Retry-After')).toBe('60')
    expect((await replyOf(response)).error?.message).toBeTruthy()
    expect(limiters.mcpIpRatelimit.getRemaining).toHaveBeenCalledWith(`mcp:ip:${IP}`)
    expect(store.findAccessToken).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(0)
  })

  // Hosted clients share egress IPs: one busy user must not lock out the rest.
  it('a valid token within its limits never spends the IP budget', async () => {
    for (let i = 0; i < 3; i += 1) expect((await handleMcp(fromIp())).status).toBe(HTTP_OK)
    expect(limiters.mcpIpRatelimit.getRemaining).toHaveBeenCalledTimes(3)
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
  })

  // Hosted clients share egress IPs: a valid token its own limits refuse
  // spends only its own pre-lookup bucket, never the IP's.
  it.each([
    ['user', limiters.mcpReadRatelimit],
    ['token', limiters.mcpTokenRatelimit],
  ])('valid token over its %s limit spends its bearer bucket, not the IP', async (_, limiter) => {
    limiter.limit.mockResolvedValueOnce({ success: false })
    expect((await handleMcp(fromIp())).status).toBe(HTTP_TOO_MANY_REQUESTS)
    expect(limiters.mcpBearerRatelimit.limit.mock.calls).toEqual([[BEARER_KEY]])
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
    expect(limiter.limit.mock.invocationCallOrder[0]).toBeLessThan(
      limiters.mcpBearerRatelimit.limit.mock.invocationCallOrder[0] ?? Number.NaN,
    )
  })

  it('fails open on that spend: a refused valid token still gets its 429', async () => {
    limiters.mcpReadRatelimit.limit.mockResolvedValueOnce({ success: false })
    limiters.mcpBearerRatelimit.limit.mockImplementation(outage)
    const response = await handleMcp(fromIp())
    expect(response.status).toBe(HTTP_TOO_MANY_REQUESTS)
    expect(response.headers.get('Retry-After')).toBe('60')
    expect(limiters.mcpBearerRatelimit.limit).toHaveBeenCalledWith(BEARER_KEY)
    expect(reportError).toHaveBeenCalledOnce()
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
  })

  it('an unknown token spends one unit of the IP budget', async () => {
    store.findAccessToken.mockResolvedValueOnce(null)
    expect((await handleMcp(fromIp())).status).toBe(HTTP_UNAUTHORIZED)
    expect(limiters.mcpIpRatelimit.limit.mock.calls).toEqual([[`mcp:ip:${IP}`]])
    expect(limiters.mcpBearerRatelimit.limit).not.toHaveBeenCalled()
  })

  it('a bare "Bearer" header is a failed bearer: 401, IP spent, no lookup', async () => {
    const response = await handleMcp(fromIp({ authorization: 'Bearer' }))
    expect(response.status).toBe(HTTP_UNAUTHORIZED)
    expect(store.findAccessToken).not.toHaveBeenCalled()
    expect(limiters.mcpIpRatelimit.limit.mock.calls).toEqual([[`mcp:ip:${IP}`]])
    expect(limiters.mcpBearerRatelimit.limit).not.toHaveBeenCalled()
  })

  it('a malformed bearer spends one unit of the IP budget without a lookup', async () => {
    const response = await handleMcp(fromIp({ authorization: 'Bearer not-a-cybond-token' }))
    expect(response.status).toBe(HTTP_UNAUTHORIZED)
    expect(store.findAccessToken).not.toHaveBeenCalled()
    expect(limiters.mcpIpRatelimit.limit.mock.calls).toEqual([[`mcp:ip:${IP}`]])
  })

  it('a store fault is not a failed bearer: it spends no IP budget', async () => {
    store.findAccessToken.mockRejectedValueOnce(new Error('connection reset'))
    expect((await handleMcp(fromIp())).status).toBe(HTTP_SERVER_ERROR)
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
  })

  it('fails open: a limiter outage still serves the read', async () => {
    limiters.mcpIpRatelimit.getRemaining.mockImplementation(outage)
    const response = await handleMcp(fromIp())
    expect(response.status).toBe(HTTP_OK)
    expect(store.findAccessToken).toHaveBeenCalled()
    expect(getHabitsFor).toHaveBeenCalledWith(USER, expect.anything())
  })

  it('fails open on the spend too: a bad token still gets its 401 challenge', async () => {
    limiters.mcpIpRatelimit.limit.mockImplementation(outage)
    store.findAccessToken.mockResolvedValueOnce(null)
    const response = await handleMcp(fromIp())
    expect(response.status).toBe(HTTP_UNAUTHORIZED)
    expect(response.headers.get('WWW-Authenticate')).toContain('invalid_token')
  })

  it('spends no IP budget on the discovery challenge (no Authorization header)', async () => {
    const request = fromIp()
    request.headers.delete('authorization')
    expect((await handleMcp(request)).status).toBe(HTTP_UNAUTHORIZED)
    expect(limiters.mcpIpRatelimit.getRemaining).not.toHaveBeenCalled()
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
    expect(limiters.mcpBearerRatelimit.getRemaining).not.toHaveBeenCalled()
  })
})

describe('pre-lookup bearer limit: a refused valid token cannot buy unbounded lookups', () => {
  const IP = '203.0.113.7'
  const OTHER_TOKEN = `cyb_at_${'c'.repeat(43)}`
  const fromIp = (token = TOKEN): Request =>
    mcpRequest(toolCall('get_habits', {}), {
      headers: { 'x-forwarded-for': IP, authorization: `Bearer ${token}` },
    })
  const drained = (key: string): typeof BEARER_BUDGET_LEFT =>
    key === BEARER_KEY ? { ...BEARER_BUDGET_LEFT, remaining: 0 } : BEARER_BUDGET_LEFT

  it('answers 429 with Retry-After 60 before any token lookup once the bearer is spent', async () => {
    limiters.mcpBearerRatelimit.getRemaining.mockImplementation(async (key: string) => drained(key))
    const response = await handleMcp(fromIp())
    expect(response.status).toBe(HTTP_TOO_MANY_REQUESTS)
    expect(response.headers.get('Retry-After')).toBe('60')
    expect((await replyOf(response)).error?.message).toBeTruthy()
    expect(limiters.mcpBearerRatelimit.getRemaining.mock.calls).toEqual([[BEARER_KEY]])
    expect(store.findAccessToken).not.toHaveBeenCalled()
    expect(limiters.mcpIpRatelimit.limit).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(0)
  })

  it('another token from the same IP is unaffected by a drained bearer bucket', async () => {
    limiters.mcpBearerRatelimit.getRemaining.mockImplementation(async (key: string) => drained(key))
    const response = await handleMcp(fromIp(OTHER_TOKEN))
    expect(response.status).toBe(HTTP_OK)
    expect(limiters.mcpBearerRatelimit.getRemaining).toHaveBeenCalledWith(
      `mcp:th:${hashSecret(`mcp-bucket:${OTHER_TOKEN}`)}`,
    )
    expect(store.findAccessToken).toHaveBeenCalledWith(hashSecret(OTHER_TOKEN), MCP_RESOURCE)
    expect(getHabitsFor).toHaveBeenCalledWith(USER, expect.anything())
  })

  it('fails open: a bearer limiter outage still looks the token up and serves the read', async () => {
    limiters.mcpBearerRatelimit.getRemaining.mockImplementation(outage)
    const response = await handleMcp(fromIp())
    expect(response.status).toBe(HTTP_OK)
    expect(limiters.mcpBearerRatelimit.getRemaining).toHaveBeenCalledWith(BEARER_KEY)
    expect(reportError).toHaveBeenCalledOnce()
    expect(store.findAccessToken).toHaveBeenCalled()
  })

  it('never puts the raw token in any limiter key', async () => {
    limiters.mcpReadRatelimit.limit.mockResolvedValueOnce({ success: false })
    await handleMcp(fromIp())
    store.findAccessToken.mockResolvedValueOnce(null)
    await handleMcp(fromIp())
    const keys = Object.values(limiters).flatMap((limiter) => [
      ...limiter.limit.mock.calls,
      ...('getRemaining' in limiter ? limiter.getRemaining.mock.calls : []),
    ])
    expect(keys.length).toBeGreaterThan(0)
    for (const [key] of keys) expect(String(key)).not.toContain(TOKEN.slice('cyb_at_'.length))
  })
})

describe('verifier failure', () => {
  it('reports a store error redacted (no hash, query or params), then answers 500', async () => {
    const hash = hashSecret(TOKEN)
    const failure = Object.assign(
      new Error(`Failed query: select * from oauth_access_tokens params: ${hash},${MCP_RESOURCE}`),
      { code: '08006' },
    )
    store.findAccessToken.mockRejectedValueOnce(failure)
    const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(response.status).toBe(HTTP_SERVER_ERROR)
    expect(reportError).toHaveBeenCalledTimes(1)
    const reported = reportError.mock.calls[0]?.[0] as Error
    expect(reported).not.toBe(failure)
    expect(reported.message).toMatch(/^MCP bearer check failed: /)
    expect(reported.message).toContain('SQLSTATE 08006')
    for (const secret of [hash, 'params', 'select', MCP_RESOURCE]) {
      expect(reported.message).not.toContain(secret)
    }
    expect(getHabitsFor).not.toHaveBeenCalled()
  })

  it('reports nothing for an OAuthError (an unknown token is a 401, not a fault)', async () => {
    store.findAccessToken.mockResolvedValueOnce(null)
    const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(response.status).toBe(HTTP_UNAUTHORIZED)
    expect(reportError).not.toHaveBeenCalled()
  })
})

describe('handler errors', () => {
  it('reports what the SDK handler rejects redacted, never with caller text', async () => {
    const callerText = 'caller-chosen-version-text'
    const response = await handleMcp(
      mcpRequest(toolCall('get_habits', {}), { headers: { 'mcp-protocol-version': callerText } }),
    )
    expect(response.status).toBe(HTTP_BAD_REQUEST)
    expect(reportError).toHaveBeenCalled()
    for (const [reported] of reportError.mock.calls as [Error][]) {
      expect(reported.message).not.toContain(callerText)
    }
  })
})

describe('limiter outage', () => {
  beforeEach(() => {
    for (const limiter of Object.values(limiters)) limiter.limit.mockImplementation(outage)
  })

  it('still serves a read (reads fail open)', async () => {
    const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(response.status).toBe(HTTP_OK)
    expect((await replyOf(response)).result?.isError).toBeFalsy()
    expect(getHabitsFor).toHaveBeenCalledWith(USER, expect.anything())
  })

  it('refuses a write and never calls the core (writes fail closed)', async () => {
    const response = await handleMcp(mcpRequest(toolCall('create_event', { title: 'Run' })))
    expect(response.status).toBe(HTTP_OK)
    expect(await textOf(response)).toBe(WRITE_BLOCKED_MESSAGE)
    expect(createEventFor).not.toHaveBeenCalled()
    expect(store.reserveAuditRow).not.toHaveBeenCalled()
  })
})

describe('write limit', () => {
  it('refuses a write over the per-user write limit in band, before the audit row', async () => {
    limiters.mcpWriteRatelimit.limit.mockResolvedValueOnce({ success: false })
    const response = await handleMcp(mcpRequest(toolCall('create_event', { title: 'Run' })))
    expect(await textOf(response)).toBe(WRITE_BLOCKED_MESSAGE)
    expect(limiters.mcpWriteRatelimit.limit).toHaveBeenCalledWith(`mcp-w:u:${USER}`)
    expect(store.reserveAuditRow).not.toHaveBeenCalled()
    expect(createEventFor).not.toHaveBeenCalled()
  })
})

describe('lapsed plan', () => {
  it('answers PLAN_INACTIVE_MESSAGE in band (HTTP 200) and writes nothing', async () => {
    store.findAccessToken.mockResolvedValueOnce({ ...RECORD, plan: null })
    const response = await handleMcp(mcpRequest(toolCall('create_event', { title: 'Run' })))
    expect(response.status).toBe(HTTP_OK)
    expect(await textOf(response)).toBe(PLAN_INACTIVE_MESSAGE)
    expect(createEventFor).not.toHaveBeenCalled()
    expect(store.reserveAuditRow).not.toHaveBeenCalled()
  })
})

describe('missing scope', () => {
  it('answers missing_scope in band (HTTP 200), not an HTTP challenge', async () => {
    store.findAccessToken.mockResolvedValueOnce({ ...RECORD, scopes: ['cybond.read'] })
    const response = await handleMcp(mcpRequest(toolCall('create_event', { title: 'Run' })))
    expect(response.status).toBe(HTTP_OK)
    expect(response.headers.get('WWW-Authenticate')).toBeNull()
    expect(await textOf(response)).toContain('cybond.write permission')
    expect(createEventFor).not.toHaveBeenCalled()
  })
})

describe('audit (every write has a row, fail closed)', () => {
  it('opens the row with the fixed action before the write and finishes it after', async () => {
    const response = await handleMcp(mcpRequest(toolCall('create_event', { title: 'Run' })))
    expect((await replyOf(response)).result?.isError).toBeFalsy()
    expect(store.reserveAuditRow).toHaveBeenCalledWith({
      userId: USER,
      grantId: 'grant-1',
      clientName: 'Client',
      tool: 'create_event',
      action: 'create',
    })
    expect(store.finishAuditRow).toHaveBeenCalledWith({
      id: 'audit-row-1',
      userId: USER,
      outcome: 'ok',
      targetId: EVENT_ID,
    })
    const reserved = store.reserveAuditRow.mock.invocationCallOrder[0]!
    expect(reserved).toBeLessThan(vi.mocked(createEventFor).mock.invocationCallOrder[0]!)
  })

  it('refuses the write when the audit row cannot be reserved', async () => {
    store.reserveAuditRow.mockRejectedValueOnce(new Error('db down'))
    const response = await handleMcp(mcpRequest(toolCall('create_event', { title: 'Run' })))
    expect(await textOf(response)).toBe(WRITE_BLOCKED_MESSAGE)
    expect(createEventFor).not.toHaveBeenCalled()
    expect(store.finishAuditRow).not.toHaveBeenCalled()
  })

  it('opens no audit row for a read', async () => {
    await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(store.reserveAuditRow).not.toHaveBeenCalled()
    expect(limiters.mcpWriteRatelimit.limit).not.toHaveBeenCalled()
  })
})

describe('auditAction', () => {
  it.each([
    ['create_event', 'create'],
    ['update_event', 'update'],
    ['delete_event', 'delete'],
    ['log_check_in', 'check_in'],
    ['rate_day', 'rate'],
    ['anything_else', 'other'],
    ['toString', 'other'],
  ])('maps %s to the fixed word %s', (tool, action) => {
    expect(auditAction(tool)).toBe(action)
  })
})

describe('last used (grant stamp)', () => {
  it('stamps the token grant after the response', async () => {
    const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(response.status).toBe(HTTP_OK)
    expect(store.touchGrant).not.toHaveBeenCalled()
    await runAfterTasks()
    expect(store.touchGrant).toHaveBeenCalledWith('grant-1')
  })

  it('never fails the request when the stamp fails: the failure is reported redacted', async () => {
    const failure = new Error('Failed query: update oauth_grants params: grant-1')
    store.touchGrant.mockRejectedValueOnce(failure)
    const response = await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(response.status).toBe(HTTP_OK)
    await expect(runAfterTasks()).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
    const reported = reportError.mock.calls[0]?.[0] as Error
    expect(reported).not.toBe(failure)
    expect(reported.message).toMatch(/^MCP grant stamp failed: /)
    for (const secret of ['grant-1', 'params', 'update']) {
      expect(reported.message).not.toContain(secret)
    }
  })

  it('a refused request schedules no touchGrant', async () => {
    limiters.mcpReadRatelimit.limit.mockResolvedValueOnce({ success: false })
    expect((await handleMcp(mcpRequest(toolCall('get_habits', {})))).status).toBe(
      HTTP_TOO_MANY_REQUESTS,
    )
    expect(afterTasks).toHaveLength(0)
    expect(store.touchGrant).not.toHaveBeenCalled()
  })

  it('stamps nothing for a request that never authenticated', async () => {
    store.findAccessToken.mockResolvedValueOnce(null)
    await handleMcp(mcpRequest(toolCall('get_habits', {})))
    expect(afterTasks).toHaveLength(0)
  })
})

// #412: the route injects what a schedule read runs (the Google import's
// on-read sync); this file never loads it, so the MCP boundary is unchanged.
describe('schedule reads (the read hook the route injects)', () => {
  const onScheduleRead = vi.fn<(userId: string) => void>()

  it('runs it once per schedule read, for the token user, whatever the caller names', async () => {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_schedule', arguments: RANGE, _meta: { userId: OTHER_USER } },
    }
    const response = await handleMcp(
      mcpRequest(body, {
        url: `${MCP_RESOURCE}?userId=${OTHER_USER}`,
        headers: { 'x-user-id': OTHER_USER },
      }),
      { onScheduleRead },
    )
    expect(response.status).toBe(HTTP_OK)
    expect((await replyOf(response)).result?.isError).toBeFalsy()
    expect(onScheduleRead).toHaveBeenCalledExactlyOnceWith(USER)
    const [, options] = vi.mocked(createMcpServer).mock.calls[0]!
    expect(typeof options?.readHooks?.afterRead).toBe('function')
  })

  it('never runs it for a read that lists no schedule', async () => {
    await handleMcp(mcpRequest(toolCall('get_habits', {})), { onScheduleRead })
    expect(getHabitsFor).toHaveBeenCalledTimes(1)
    expect(onScheduleRead).not.toHaveBeenCalled()
  })

  it('never runs it for a request the limits refuse', async () => {
    limiters.mcpReadRatelimit.limit.mockResolvedValueOnce({ success: false })
    const response = await handleMcp(mcpRequest(toolCall('get_schedule', RANGE)), {
      onScheduleRead,
    })
    expect(response.status).toBe(HTTP_TOO_MANY_REQUESTS)
    expect(onScheduleRead).not.toHaveBeenCalled()
  })

  it('serves the read when it throws', async () => {
    onScheduleRead.mockImplementationOnce(() => {
      throw new Error('calendar cal-1 token ya29.secret')
    })
    const response = await handleMcp(mcpRequest(toolCall('get_schedule', RANGE)), {
      onScheduleRead,
    })
    expect(response.status).toBe(HTTP_OK)
    expect((await replyOf(response)).result?.isError).toBeFalsy()
    expect(getScheduleFor).toHaveBeenCalledWith(USER, expect.anything())
  })

  it('builds the server with no read hook when none is given: the read is served', async () => {
    const response = await handleMcp(mcpRequest(toolCall('get_schedule', RANGE)))
    expect(response.status).toBe(HTTP_OK)
    expect((await replyOf(response)).result?.isError).toBeFalsy()
    const [, options] = vi.mocked(createMcpServer).mock.calls[0]!
    expect(options?.readHooks).toBeUndefined()
  })
})
