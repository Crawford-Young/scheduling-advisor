import { API_BASE_URL } from '@/config'
import type { SaveCheckInRequest } from './contract'
import { createApiClient, type FetchLike, type FetchResponse } from './client'
import schema from './schema.json'

const TOKEN = 'secret-token-1'
const RENEWED = 'secret-token-2'
const TIMEOUT_MS = 15_000
const PROFILE = {
  name: null,
  timeZone: 'America/Chicago',
  massUnit: 'kg',
  distanceUnit: 'km',
  use24h: false,
}

function reply(status: number, body: unknown, headers: Record<string, string> = {}): FetchResponse {
  return {
    status,
    headers: { get: (name) => headers[name] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }
}

function setup(
  responses: readonly (FetchResponse | Error)[],
  auth: {
    getAccessToken?: () => Promise<string | null>
    onUnauthorized?: (failedToken: string) => Promise<string | null>
  } = {},
) {
  const queue = [...responses]
  const fetch = jest.fn<ReturnType<FetchLike>, Parameters<FetchLike>>(async () => {
    const next = queue.shift()
    if (next === undefined) throw new Error('unexpected request')
    if (next instanceof Error) throw next
    return next
  })
  const getAccessToken = jest.fn(auth.getAccessToken ?? (async () => TOKEN))
  const onUnauthorized = jest.fn(auth.onUnauthorized ?? (async () => RENEWED))
  const client = createApiClient({
    baseUrl: API_BASE_URL,
    fetch,
    getAccessToken,
    onUnauthorized,
  })
  return { client, fetch, onUnauthorized }
}

type Client = ReturnType<typeof createApiClient>
const errorBody = (code: string) => ({ error: { code, message: 'for logs' } })

it('points at the production API', () => {
  expect(API_BASE_URL).toBe('https://cybond.crawfordyoung.dev/api/v1')
})

describe('requests', () => {
  const cases = [
    ['getProfile', (c: Client) => c.getProfile(), 'GET', '/profile'],
    [
      'getSchedule',
      (c: Client) => c.getSchedule({ from: '2027-01-03', to: '2027-01-09' }),
      'GET',
      '/schedule?from=2027-01-03&to=2027-01-09',
    ],
    [
      'getSchedule with a zone',
      (c: Client) =>
        c.getSchedule({ from: '2027-01-03', to: '2027-01-09', timeZone: 'America/Chicago' }),
      'GET',
      '/schedule?from=2027-01-03&to=2027-01-09&timeZone=America%2FChicago',
    ],
    ['getEvent', (c: Client) => c.getEvent('a/b'), 'GET', '/events/a%2Fb'],
    ['getHabits', (c: Client) => c.getHabits(), 'GET', '/habits'],
    [
      'getHabits with a zone',
      (c: Client) => c.getHabits({ timeZone: 'Etc/GMT+1' }),
      'GET',
      '/habits?timeZone=Etc%2FGMT%2B1',
    ],
  ] as const

  it.each(cases)('%s', async (_, call, method, path) => {
    const { client, fetch } = setup([reply(500, '')])
    await call(client)
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(`${API_BASE_URL}${path}`)
    expect(init.method).toBe(method)
    expect(init.headers).toEqual({ Accept: 'application/json', Authorization: `Bearer ${TOKEN}` })
    expect(init.body).toBeUndefined()
    expect(init.redirect).toBe('error')
  })

  it('sends a check-in as JSON', async () => {
    const body: SaveCheckInRequest = {
      kind: 'day',
      answer: 'did',
      checkedInAt: '2027-01-04T15:30:00.000Z',
    }
    const checkIn = { ...body, note: null }
    const { client, fetch } = setup([reply(200, { outcome: 'saved', checkIn })])
    expect(await client.saveCheckIn('e1', body)).toEqual({
      ok: true,
      data: { outcome: 'saved', checkIn },
    })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(`${API_BASE_URL}/events/e1/check-in`)
    expect(init.method).toBe('PUT')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(init.body!)).toEqual(body)
  })
})

const EVENT = {
  id: 'e1',
  title: 'Water the plants',
  startAt: '2027-01-04T15:30:00.000Z',
  endAt: '2027-01-04T16:15:00.000Z',
  allDay: false,
  status: 'pending',
  fixed: false,
  tracked: false,
  seriesId: null,
  location: null,
  hasPlan: false,
  checkIn: null,
  color: null,
  colorHex: null,
  description: null,
  plan: null,
}
const SERIES = '00000000-0000-4000-8000-000000000002'

describe('changing the calendar', () => {
  const { startAt, endAt } = EVENT
  const newEvent = {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Water the plants',
    startAt,
    endAt,
  }
  const edit = {
    scope: 'event',
    timeSeen: { startAt, endAt, allDay: false },
    title: 'Water all plants',
  } as const
  const preview = {
    seriesId: SERIES,
    title: 'Water the plants',
    fixed: false,
    keptSessions: 2,
    keptAddedEvents: 0,
  }

  it.each<[string, (c: Client) => Promise<unknown>, string, string, object | undefined, object]>([
    ['makes', (c) => c.createEvent(newEvent), 'POST', '/events', newEvent, { event: EVENT }],
    [
      'edits',
      (c) => c.editEvent('e/1', edit),
      'PATCH',
      '/events/e%2F1',
      edit,
      { outcome: 'saved', event: EVENT },
    ],
    [
      'deletes',
      (c) => c.deleteEvent('e1', { scope: 'event' }),
      'DELETE',
      '/events/e1?scope=event',
      undefined,
      { outcome: 'deleted' },
    ],
    [
      'deletes all in series of',
      (c) => c.deleteEvent('e1', { scope: 'series', seriesSeen: SERIES, allowFixed: 'true' }),
      'DELETE',
      `/events/e1?scope=series&seriesSeen=${SERIES}&allowFixed=true`,
      undefined,
      { outcome: 'deleted' },
    ],
    [
      'asks what deleting the series would leave of',
      (c) => c.getSeriesDeletePreview('e1'),
      'GET',
      '/events/e1/series-delete-preview',
      undefined,
      preview,
    ],
  ])('%s an event', async (_, call, method, path, body, data) => {
    const { client, fetch } = setup([reply(200, data)])
    expect(await call(client)).toEqual({ ok: true, data })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(`${API_BASE_URL}${path}`)
    expect(init.method).toBe(method)
    expect(init.body === undefined ? undefined : JSON.parse(init.body)).toEqual(body)
    expect('Content-Type' in init.headers).toBe(body !== undefined)
  })

  it('gives the event as stored now with a refusal that names one', async () => {
    const { client } = setup([reply(409, { ...errorBody('event_changed'), event: EVENT })])
    expect(await client.editEvent('e1', edit)).toEqual({
      ok: false,
      error: { kind: 'refused', status: 409, code: 'event_changed', event: EVENT },
    })
  })
})

describe('answers', () => {
  it('reads a good answer', async () => {
    const { client } = setup([reply(200, PROFILE)])
    expect(await client.getProfile()).toEqual({ ok: true, data: PROFILE })
  })

  it.each(Object.entries(schema.errorStatus).filter(([, status]) => status !== 401))(
    'maps %s (%i)',
    async (code, status) => {
      const { client } = setup([reply(status, errorBody(code))])
      const kind = status === 429 ? 'rate_limited' : status >= 500 ? 'server' : 'refused'
      expect(await client.getProfile()).toEqual({ ok: false, error: { kind, status, code } })
    },
  )

  it.each([
    [429, 'rate_limited'],
    [503, 'server'],
  ])('keeps Retry-After on a %i', async (status, kind) => {
    const { client } = setup([reply(status, '', { 'Retry-After': '60' })])
    expect(await client.getProfile()).toEqual({
      ok: false,
      error: { kind, status, retryAfterSec: 60 },
    })
  })

  it.each(['Wed, 21 Oct 2027 07:28:00 GMT', '', '-1'])(
    'leaves out a Retry-After of %p',
    async (value) => {
      const { client } = setup([reply(429, '', { 'Retry-After': value })])
      expect(await client.getProfile()).toEqual({
        ok: false,
        error: { kind: 'rate_limited', status: 429 },
      })
    },
  )

  it.each([
    [403, '<html>blocked</html>', 'refused'],
    [409, { error: { code: 'something_else', message: 'x' } }, 'refused'],
    [502, '<html>bad gateway</html>', 'server'],
    [302, '', 'unreadable'],
    [200, '<html>sign in to the wifi</html>', 'unreadable'],
    [200, { name: 'only' }, 'unreadable'],
    [204, '', 'unreadable'],
  ])('maps a %i without a usable body', async (status, body, kind) => {
    const { client } = setup([reply(status, body)])
    expect(await client.getProfile()).toEqual({ ok: false, error: { kind, status } })
  })

  it('is offline without a network', async () => {
    const { client } = setup([new TypeError('Network request failed')])
    expect(await client.getProfile()).toEqual({ ok: false, error: { kind: 'offline' } })
  })

  it('is offline when the body is cut off', async () => {
    const cut = { ...reply(200, ''), text: () => Promise.reject(new TypeError('reset')) }
    const { client } = setup([cut])
    expect(await client.getProfile()).toEqual({ ok: false, error: { kind: 'offline' } })
  })

  it('is offline after 15 seconds without an answer', async () => {
    jest.useFakeTimers()
    const fetch: FetchLike = (_, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Aborted')))
      })
    const client = createApiClient({
      baseUrl: API_BASE_URL,
      fetch,
      getAccessToken: async () => TOKEN,
      onUnauthorized: async () => null,
    })
    const settled = jest.fn()
    const call = client.getProfile().then(settled)
    await jest.advanceTimersByTimeAsync(TIMEOUT_MS - 1)
    expect(settled).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    await call
    expect(settled).toHaveBeenCalledWith({ ok: false, error: { kind: 'offline' } })
    expect(jest.getTimerCount()).toBe(0)
    jest.useRealTimers()
  })
})

describe('the time limit', () => {
  afterEach(() => jest.useRealTimers())

  it('is lifted once the answer is read', async () => {
    jest.useFakeTimers()
    const { client } = setup([reply(200, PROFILE)])
    await client.getProfile()
    expect(jest.getTimerCount()).toBe(0)
  })

  it('still runs while the body is being read', async () => {
    jest.useFakeTimers()
    const client = createApiClient({
      baseUrl: API_BASE_URL,
      fetch: async (_, { signal }) => ({
        ...reply(200, PROFILE),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('Aborted')))
          }),
      }),
      getAccessToken: async () => TOKEN,
      onUnauthorized: async () => null,
    })
    const settled = jest.fn()
    void client.getProfile().then(settled)
    await jest.advanceTimersByTimeAsync(TIMEOUT_MS)
    expect(settled).toHaveBeenCalledWith({ ok: false, error: { kind: 'offline' } })
  })
})

describe('an id no address can hold', () => {
  const LONE_SURROGATE = '\ud800'

  it.each<[string, (client: ReturnType<typeof createApiClient>) => Promise<unknown>]>([
    ['getEvent', (client) => client.getEvent(LONE_SURROGATE)],
    [
      'saveCheckIn',
      (client) =>
        client.saveCheckIn(LONE_SURROGATE, {
          kind: 'day',
          answer: 'did',
          checkedInAt: '2027-01-04T15:30:00.000Z',
        }),
    ],
  ])('makes %s answer "not found", which nobody tries again', async (_, call) => {
    const { client, fetch } = setup([])
    await expect(call(client)).resolves.toEqual({
      ok: false,
      error: { kind: 'refused', status: 404, code: 'not_found' },
    })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('401', () => {
  const refused = () => reply(401, errorBody('unauthorized'))
  const unauthorized = {
    ok: false,
    error: { kind: 'unauthorized', status: 401, code: 'unauthorized' },
  }

  it('renews once and retries with the new token', async () => {
    const { client, fetch, onUnauthorized } = setup([refused(), reply(200, PROFILE)])
    expect(await client.getProfile()).toEqual({ ok: true, data: PROFILE })
    expect(onUnauthorized.mock.calls).toEqual([[TOKEN]])
    expect(fetch.mock.calls[1]![1].headers.Authorization).toBe(`Bearer ${RENEWED}`)
  })

  it('never loops', async () => {
    const { client, fetch, onUnauthorized } = setup([refused(), refused()])
    expect(await client.getProfile()).toEqual(unauthorized)
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('gives up when there is no new token', async () => {
    const { client, fetch } = setup([refused()], { onUnauthorized: async () => null })
    expect(await client.getProfile()).toEqual(unauthorized)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('asks nothing of the server when signed out', async () => {
    const { client, fetch, onUnauthorized } = setup([], { getAccessToken: async () => null })
    expect(await client.getProfile()).toEqual({ ok: false, error: { kind: 'unauthorized' } })
    expect(fetch).not.toHaveBeenCalled()
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  const broken = () => Promise.reject(new Error(`cannot use ${TOKEN}`))

  it('is offline, not signed out, when the token cannot be renewed just now', async () => {
    const { client } = setup([refused()], { onUnauthorized: broken })
    expect(await client.getProfile()).toEqual({ ok: false, error: { kind: 'offline' } })
  })

  it('never throws or repeats what a failing token read said', async () => {
    const { client } = setup([], { getAccessToken: broken })
    expect(await client.getProfile()).toEqual({ ok: false, error: { kind: 'offline' } })
  })
})

it('keeps the token out of URLs, failures and logs', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    jest.spyOn(console, level),
  )
  const leak = new Error(`Invalid header value: Bearer ${TOKEN}`)
  const { client, fetch } = setup([leak, reply(400, `Bearer ${TOKEN}`), reply(200, TOKEN)])
  const results = [await client.getProfile(), await client.getProfile(), await client.getProfile()]
  expect(JSON.stringify(results)).not.toContain(TOKEN)
  expect(fetch.mock.calls.map(([url]) => url).join()).not.toContain(TOKEN)
  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  }
})
