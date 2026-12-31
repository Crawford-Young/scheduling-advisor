// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

// What every /api/v1 route does before its own work (docs/agents/api-v1.md).
// The verifier (prefix check and hash) and the limit seams are the real ones;
// only the store, the Upstash limiters and `after` are stubbed.

const limiters = vi.hoisted(() => ({
  apiIpRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  apiBearerRatelimit: { limit: vi.fn(), getRemaining: vi.fn() },
  apiReadRatelimit: { limit: vi.fn() },
  apiWriteRatelimit: { limit: vi.fn() },
}))
const store = vi.hoisted(() => ({ findAccessToken: vi.fn(), touchGrant: vi.fn() }))
const afterTasks = vi.hoisted((): (() => Promise<unknown>)[] => [])
const reportError = vi.hoisted(() => vi.fn())

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError, reportMessage: vi.fn() }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/redis', () => limiters)
vi.mock('next/server', () => ({
  after: (task: () => Promise<unknown>) => {
    afterTasks.push(task)
  },
}))
vi.mock('@/server/oauth/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/oauth/store')>()),
  ...store,
}))

import {
  API_ERROR_CODES,
  API_ERROR_STATUS,
  apiErrorSchema,
  type ApiEvent,
} from '@/lib/api-v1/contract'
import { NOT_FOUND } from '@/lib/refusals'
import {
  API_BODY_MAX_BYTES,
  apiError,
  invalidRequest,
  refusalResponse,
  refuseAllBut,
  serveApi,
  serveQuery,
  serveQueryWrite,
  serveWrite,
  writtenResponse,
} from '@/server/api-v1/endpoint'
import { READ_FAILED } from '@/server/core/read-rows'
import { hashSecret } from '@/server/oauth/crypto'

const URL_BASE = 'https://cybond.test/api/v1/schedule'
const TOKEN = `cyb_at_${'a'.repeat(43)}`
const IP = '203.0.113.7'
const RECORD = {
  userId: 'user-1',
  grantId: 'grant-1',
  clientId: 'cybond-phone-app',
  scopes: ['app:use'],
}

function request(authorization: string | null = `Bearer ${TOKEN}`, url = URL_BASE): Request {
  return new Request(url, {
    headers: { 'x-forwarded-for': IP, ...(authorization !== null && { authorization }) },
  })
}

const handle = vi.fn<(userId: string) => Promise<Response>>()

async function expectError(answer: Response, code: keyof typeof API_ERROR_STATUS): Promise<void> {
  expect(answer.status).toBe(API_ERROR_STATUS[code])
  expect(answer.headers.get('Cache-Control')).toBe('no-store')
  expect(answer.headers.get('Location')).toBeNull()
  expect(apiErrorSchema.parse(await answer.json()).error.code).toBe(code)
}

beforeEach(() => {
  vi.resetAllMocks()
  afterTasks.length = 0
  for (const limiter of Object.values(limiters)) {
    limiter.limit.mockResolvedValue({ success: true })
    if ('getRemaining' in limiter) limiter.getRemaining.mockResolvedValue({ remaining: 1 })
  }
  store.findAccessToken.mockResolvedValue(RECORD)
  store.touchGrant.mockResolvedValue(true)
  handle.mockImplementation(async () => Response.json({ ok: true }))
})

describe('serveApi: who is asking', () => {
  it('runs the route for the user the verified token names, looked up by hash for this API', async () => {
    const answer = await serveApi(request(), handle)
    expect(await answer.json()).toEqual({ ok: true })
    expect(handle).toHaveBeenCalledExactlyOnceWith('user-1')
    expect(store.findAccessToken).toHaveBeenCalledExactlyOnceWith(
      hashSecret(TOKEN),
      'https://cybond.crawfordyoung.dev/api/v1',
    )
    expect(limiters.apiReadRatelimit.limit).toHaveBeenCalledExactlyOnceWith('api:u:user-1')
    expect(limiters.apiIpRatelimit.limit).not.toHaveBeenCalled()
    expect(limiters.apiBearerRatelimit.limit).not.toHaveBeenCalled()
  })

  it.each([
    ['no Authorization header', null],
    ['another scheme', `Basic ${TOKEN}`],
    ['an empty bearer', 'Bearer '],
    ['two tokens', `Bearer ${TOKEN} ${TOKEN}`],
  ])('answers 401 to %s, with no lookup and nothing spent', async (_, authorization) => {
    await expectError(await serveApi(request(authorization), handle), 'unauthorized')
    expect(handle).not.toHaveBeenCalled()
    expect(store.findAccessToken).not.toHaveBeenCalled()
    expect(limiters.apiIpRatelimit.getRemaining).not.toHaveBeenCalled()
  })

  it('never reads a token from the URL', async () => {
    const inUrl = request(null, `${URL_BASE}?access_token=${TOKEN}`)
    await expectError(await serveApi(inUrl, handle), 'unauthorized')
    expect(store.findAccessToken).not.toHaveBeenCalled()
  })

  it('answers a dead token and one that is no access token alike, and spends the IP budget', async () => {
    store.findAccessToken.mockResolvedValue(null)
    const dead = await serveApi(request(), handle)
    const refresh = await serveApi(request(`Bearer cyb_rt_${'a'.repeat(43)}`), handle)
    expect(store.findAccessToken).toHaveBeenCalledOnce()
    expect(dead.headers.get('WWW-Authenticate')).toBe('Bearer')
    expect([...dead.headers]).toEqual([...refresh.headers])
    expect(await refresh.clone().json()).toEqual(await dead.clone().json())
    await expectError(dead, 'unauthorized')
    await expectError(refresh, 'unauthorized')
    expect(limiters.apiIpRatelimit.limit.mock.calls).toEqual([[`api:ip:${IP}`], [`api:ip:${IP}`]])
    expect(handle).not.toHaveBeenCalled()
  })

  it.each([
    ['another client', { clientId: 'dcr_other' }],
    ['the browser extension', { clientId: 'cybond-site-blocker', scopes: ['blocker:read'] }],
    ['a calendar scope', { scopes: ['cybond.read'] }],
    ['more than its scope', { scopes: ['app:use', 'cybond.read'] }],
    ['no scope', { scopes: [] }],
  ])('answers 401 to a live token with %s, like a dead one', async (_, change) => {
    store.findAccessToken.mockResolvedValue({ ...RECORD, ...change })
    await expectError(await serveApi(request(), handle), 'unauthorized')
    expect(limiters.apiIpRatelimit.limit).toHaveBeenCalledOnce()
    expect(handle).not.toHaveBeenCalled()
  })

  it('takes the scheme in any case', async () => {
    expect((await serveApi(request(`bearer ${TOKEN}`), handle)).status).toBe(200)
  })
})

describe('serveApi: limits', () => {
  it.each([
    ['IP', limiters.apiIpRatelimit],
    ['bearer', limiters.apiBearerRatelimit],
  ])('refuses before the lookup once the %s budget is empty', async (_, limiter) => {
    limiter.getRemaining.mockResolvedValue({ remaining: 0 })
    const answer = await serveApi(request(), handle)
    expect(answer.headers.get('Retry-After')).toBe('60')
    await expectError(answer, 'too_many_requests')
    expect(store.findAccessToken).not.toHaveBeenCalled()
  })

  it('refuses a user over their limit, spending the bearer budget and never the IP one', async () => {
    limiters.apiReadRatelimit.limit.mockResolvedValue({ success: false })
    await expectError(await serveApi(request(), handle), 'too_many_requests')
    expect(limiters.apiBearerRatelimit.limit).toHaveBeenCalledOnce()
    expect(limiters.apiIpRatelimit.limit).not.toHaveBeenCalled()
    expect(handle).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(0)
  })
})

describe('serveApi: after the answer, and faults', () => {
  it('stamps the grant as used after the answer; a failed stamp is reported, not thrown', async () => {
    await serveApi(request(), handle)
    expect(store.touchGrant).not.toHaveBeenCalled()
    store.touchGrant.mockRejectedValueOnce(new Error('neon down'))
    await expect(afterTasks[0]!()).resolves.toBeUndefined()
    expect(store.touchGrant).toHaveBeenCalledExactlyOnceWith('grant-1')
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'API grant stamp failed: Error' }),
    )
  })

  it.each([
    ['the token store', () => store.findAccessToken.mockRejectedValue(new Error(`with ${TOKEN}`))],
    ['the route', () => handle.mockRejectedValue(new Error(`with ${TOKEN}`))],
  ])('answers 500 when %s throws, reports no message, and spends no IP budget', async (_, arm) => {
    arm()
    await expectError(await serveApi(request(), handle), 'server_error')
    expect(limiters.apiIpRatelimit.limit).not.toHaveBeenCalled()
    // The report names the error's class only, never its message.
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'API request failed: Error' }),
    )
  })
})

const answerSchema = z.object({
  title: z.string(),
  days: z.array(z.object({ note: z.string().max(3) })).optional(),
})

describe('serveQuery', () => {
  const route = {
    method: 'GET',
    path: '/days/{dayId}',
    query: z.strictObject({ day: z.iso.date() }),
    response: answerSchema,
  } as const

  it('hands the read its parsed query and answers its data, never cached', async () => {
    const read = vi.fn(async () => ({ data: { title: 'Run' } }))
    const answer = await serveQuery(request(undefined, `${URL_BASE}?day=2026-01-05`), route, read)
    expect(read).toHaveBeenCalledExactlyOnceWith('user-1', { day: '2026-01-05' })
    expect(answer.status).toBe(200)
    expect(answer.headers.get('Cache-Control')).toBe('no-store')
    expect(await answer.json()).toEqual({ title: 'Run' })
    expect(reportError).not.toHaveBeenCalled()
  })

  it('sends no field the contract does not name', async () => {
    const read = vi.fn(async () => ({ data: { title: 'Run', visibility: 'private' } }))
    const answer = await serveQuery(request(undefined, `${URL_BASE}?day=2026-01-05`), route, read)
    expect(await answer.json()).toEqual({ title: 'Run' })
  })

  it('answers 500 for data off the contract, and reports the route and where, never what', async () => {
    const days = [{ note: 'ok' }, { note: 'my secret note' }]
    const read = vi.fn(async () => ({ data: { title: 'Run', days } }))
    const answer = await serveQuery(request(undefined, `${URL_BASE}?day=2026-01-05`), route, read)
    await expectError(answer, 'server_error')
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      new Error('API answer of GET /days/{dayId} is off the contract at days.1.note'),
    )
  })

  it('takes no parameter on a route that names none', async () => {
    const read = vi.fn(async () => ({ data: { title: 'Run' } }))
    const bare = { method: 'GET', path: '/days', response: answerSchema } as const
    expect((await serveQuery(request(), bare, read)).status).toBe(200)
    const asked = await serveQuery(request(undefined, `${URL_BASE}?day=2026-01-05`), bare, read)
    await expectError(asked, 'invalid_request')
    expect(read).toHaveBeenCalledOnce()
  })

  it('answers a read’s own refusal by its code', async () => {
    const read = vi.fn(async () => ({ refusal: 'not_in_series' }) as const)
    const answer = await serveQuery(request(undefined, `${URL_BASE}?day=2026-01-05`), route, read)
    await expectError(answer, 'not_in_series')
  })

  it('answers 400 naming the bad parameter, and reads nothing', async () => {
    const read = vi.fn()
    const answer = await serveQuery(request(undefined, `${URL_BASE}?day=monday`), route, read)
    expect(await answer.clone().json()).toMatchObject({
      error: { message: expect.stringMatching(/^day: /) as string },
    })
    await expectError(answer, 'invalid_request')
    expect(read).not.toHaveBeenCalled()
  })

  it.each([
    ['a parameter given twice', '?day=2026-01-05&day=2026-01-06', /^day: /],
    ['a parameter given twice alike', '?day=2026-01-05&day=2026-01-05', /^day: /],
    ['an unknown parameter', '?day=2026-01-05&week=1', /"week"/],
  ])('answers 400 to %s, and reads nothing', async (_, query, message) => {
    const read = vi.fn()
    const answer = await serveQuery(request(undefined, `${URL_BASE}${query}`), route, read)
    expect(await answer.clone().json()).toMatchObject({
      error: { message: expect.stringMatching(message) as string },
    })
    await expectError(answer, 'invalid_request')
    expect(read).not.toHaveBeenCalled()
  })
})

describe('serveQueryWrite', () => {
  const schema = z.strictObject({ scope: z.enum(['one', 'all']) })
  const write = vi.fn<(userId: string, query: { scope: string }) => Promise<Response>>()
  const asked = (query: string): Request => request(undefined, `${URL_BASE}${query}`)

  beforeEach(() => {
    write.mockImplementation(async () => Response.json({ ok: true }))
  })

  it('hands the write the token’s user and the parsed query, on the write limit', async () => {
    expect((await serveQueryWrite(asked('?scope=all'), schema, write)).status).toBe(200)
    expect(write).toHaveBeenCalledExactlyOnceWith('user-1', { scope: 'all' })
    expect(limiters.apiWriteRatelimit.limit).toHaveBeenCalledExactlyOnceWith('api-w:u:user-1')
  })

  it.each(['', '?scope=some', '?scope=all&scope=one', '?scope=all&userId=user-2'])(
    'refuses the query "%s", writing nothing',
    async (query) => {
      await expectError(await serveQueryWrite(asked(query), schema, write), 'invalid_request')
      expect(write).not.toHaveBeenCalled()
    },
  )

  it('refuses a user over their write limit, and every write while the limiter is down', async () => {
    limiters.apiWriteRatelimit.limit.mockResolvedValueOnce({ success: false })
    const over = await serveQueryWrite(asked('?scope=all'), schema, write)
    await expectError(over, 'too_many_requests')
    limiters.apiWriteRatelimit.limit.mockRejectedValueOnce(new Error('upstash down'))
    const down = await serveQueryWrite(asked('?scope=all'), schema, write)
    await expectError(down, 'too_many_requests')
    expect(write).not.toHaveBeenCalled()
  })
})

describe('serveWrite', () => {
  it.each([
    ['limited', 429],
    ['unavailable', 503],
  ] as const)(
    'refuses by the limit of the route, %s, before the body is read',
    async (is, status) => {
      const req = new Request('https://cybond.test/api/v1/x', {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: '{}',
      })
      const write = vi.fn()
      const answer = await serveWrite(req, z.strictObject({}), write, async () => is)
      expect(answer.status).toBe(status)
      expect([req.bodyUsed, write.mock.calls]).toEqual([false, []])
    },
  )

  const schema = z.strictObject({ day: z.iso.date() })
  const write = vi.fn<(userId: string, body: { day: string }) => Promise<Response>>()

  function put(body: string, type = 'application/json; charset=utf-8', url = URL_BASE): Request {
    return new Request(url, {
      method: 'PUT',
      headers: { 'content-type': type, authorization: `Bearer ${TOKEN}` },
      body,
    })
  }

  beforeEach(() => {
    write.mockImplementation(async () => Response.json({ ok: true }))
  })

  it('hands the write the token’s user and the parsed body', async () => {
    expect((await serveWrite(put('{"day":"2026-01-05"}'), schema, write)).status).toBe(200)
    expect(write).toHaveBeenCalledExactlyOnceWith('user-1', { day: '2026-01-05' })
    expect(limiters.apiWriteRatelimit.limit).toHaveBeenCalledExactlyOnceWith('api-w:u:user-1')
  })

  it.each([
    ['text that is no JSON', put('{'), 'invalid_request'],
    ['no body', put(''), 'invalid_request'],
    ['a body outside the contract', put('{"day":"monday"}'), 'invalid_request'],
    ['another content type', put('{"day":"2026-01-05"}', 'text/plain'), 'unsupported_media_type'],
    ['a body over the cap', put(' '.repeat(API_BODY_MAX_BYTES + 1)), 'payload_too_large'],
  ] as const)('refuses %s, writing nothing', async (_, req, code) => {
    await expectError(await serveWrite(req, schema, write), code)
    expect(write).not.toHaveBeenCalled()
  })

  it('refuses any query parameter before it reads the body', async () => {
    const req = put('{"day":"2026-01-05"}', undefined, `${URL_BASE}?dryRun=1`)
    await expectError(await serveWrite(req, schema, write), 'invalid_request')
    expect(req.bodyUsed).toBe(false)
    expect(write).not.toHaveBeenCalled()
  })

  it('refuses a user over their write limit before it reads the body', async () => {
    limiters.apiWriteRatelimit.limit.mockResolvedValue({ success: false })
    const req = put('{"day":"2026-01-05"}')
    await expectError(await serveWrite(req, schema, write), 'too_many_requests')
    expect(req.bodyUsed).toBe(false)
    expect(write).not.toHaveBeenCalled()
  })

  it('refuses a write while the limiter is down, saying when to send it again; reads go on', async () => {
    const down = (): Promise<never> => Promise.reject(new Error('upstash down'))
    for (const limiter of Object.values(limiters)) {
      limiter.limit.mockImplementation(down)
      if ('getRemaining' in limiter) limiter.getRemaining.mockImplementation(down)
    }
    const req = put('{"day":"2026-01-05"}')
    const refused = await serveWrite(req, schema, write)
    expect(refused.headers.get('Retry-After')).toBe('60')
    await expectError(refused, 'too_many_requests')
    expect(req.bodyUsed).toBe(false)
    expect(write).not.toHaveBeenCalled()
    expect((await serveApi(request(), handle)).status).toBe(200)
  })
})

describe('the answers', () => {
  it.each(API_ERROR_CODES)('%s has its contract status and the one error shape', async (code) => {
    await expectError(apiError(code), code)
  })

  it('names the whole request when the fault is in no field', async () => {
    const { error } = z.string().safeParse(1)
    expect(await invalidRequest(error!).json()).toMatchObject({
      error: { message: expect.stringMatching(/^request: /) as string },
    })
  })

  it('maps a read core’s refusal: not found, else a fault it has reported', async () => {
    const route = { method: 'GET', path: '/days', response: answerSchema } as const
    const failed = (error: string) => serveQuery(request(), route, async () => ({ error }))
    await expectError(await failed(NOT_FOUND), 'not_found')
    await expectError(await failed(READ_FAILED), 'server_error')
    expect(reportError).not.toHaveBeenCalled()
  })

  it('of a write that ran is sent as it is when it is off the contract, and reported', () => {
    const route = { method: 'PUT', path: '/days/{dayId}', response: answerSchema } as const
    const data = { title: 7, days: [{ note: 'my secret note' }] }
    const answer = writtenResponse(route, data as never)
    expect(answer.status).toBe(200)
    expect(answer.headers.get('Cache-Control')).toBe('no-store')
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      new Error('API answer of PUT /days/{dayId} is off the contract at title, days.0.note'),
    )
    return expect(answer.json()).resolves.toEqual(data)
  })

  it('of a write that ran is held to the contract otherwise', async () => {
    const route = { method: 'PUT', path: '/days/{dayId}', response: answerSchema } as const
    const data = { title: 'Run', visibility: 'private' }
    const answer = writtenResponse(route, data)
    expect(await answer.json()).toEqual({ title: 'Run' })
    expect(reportError).not.toHaveBeenCalled()
  })

  it('names at most 5 places of a fault, and the whole answer when it is in no field', () => {
    const route = { method: 'GET', path: '/days', response: answerSchema } as const
    const days = Array.from({ length: 9 }, () => ({ note: 'too long' }))
    writtenResponse(route, { title: 'Run', days })
    writtenResponse(route, null as never)
    expect(reportError.mock.calls).toEqual([
      [
        new Error(
          'API answer of GET /days is off the contract at days.0.note, days.1.note, days.2.note, days.3.note, days.4.note',
        ),
      ],
      [new Error('API answer of GET /days is off the contract at answer')],
    ])
  })

  it('refuses every method but the allowed ones, in the error shape, with no CORS header', async () => {
    const refused = refuseAllBut('PUT')
    expect(Object.keys(refused).sort()).toEqual(['DELETE', 'GET', 'OPTIONS', 'PATCH', 'POST'])
    const answer = refused.OPTIONS()
    expect(answer.headers.get('Allow')).toBe('PUT')
    expect(answer.headers.get('Access-Control-Allow-Origin')).toBeNull()
    await expectError(answer, 'method_not_allowed')

    const two = refuseAllBut('GET', 'DELETE')
    expect(Object.keys(two).sort()).toEqual(['OPTIONS', 'PATCH', 'POST', 'PUT'])
    expect(two.PATCH().headers.get('Allow')).toBe('GET, DELETE')
  })

  const EVENT: ApiEvent = {
    id: '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c',
    title: 'Core',
    startAt: null,
    endAt: null,
    allDay: false,
    status: 'pending',
    fixed: false,
    tracked: false,
    seriesId: null,
    location: null,
    color: null,
    colorHex: null,
    remindMinutesBefore: null,
    description: null,
    checkIn: null,
    hasPlan: false,
    plan: null,
  }

  it('of a refusal carries the event it is about, and no field the contract does not name', async () => {
    const stored = { ...EVENT, visibility: 'private' }
    const answer = refusalResponse({ refusal: 'event_changed', event: stored })
    expect(await answer.clone().json()).toMatchObject({ event: EVENT })
    expect(JSON.stringify(await answer.clone().json())).not.toContain('visibility')
    await expectError(answer, 'event_changed')

    const bare = refusalResponse({ refusal: 'not_found' })
    expect(await bare.clone().json()).not.toHaveProperty('event')
    await expectError(bare, 'not_found')
  })

  it('of a refusal whose event is off the contract is a fault, reported by where', async () => {
    const event = { ...EVENT, title: 7 } as unknown as ApiEvent
    await expectError(refusalResponse({ refusal: 'event_changed', event }), 'server_error')
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      new Error('API answer of event_changed is off the contract at title'),
    )
  })
})
