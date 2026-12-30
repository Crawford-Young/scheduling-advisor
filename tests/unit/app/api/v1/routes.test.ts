// @vitest-environment node
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

// The /api/v1 route files (docs/agents/api-v1.md): each hands its own read the
// token's user and nothing the caller chose, and refuses every other method.
// The bearer check is src/server/api-v1/endpoint.test.ts.

const store = vi.hoisted(() => ({ findAccessToken: vi.fn(), touchGrant: vi.fn() }))
const reads = vi.hoisted(() => ({
  getAppProfileFor: vi.fn(),
  getAppScheduleFor: vi.fn(),
  getAppHabitsFor: vi.fn(),
  getAppEventFor: vi.fn(),
}))
const saveAppCheckInFor = vi.hoisted(() => vi.fn())
const syncAfterRead = vi.hoisted(() => vi.fn())
const reportError = vi.hoisted(() => vi.fn())

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError, reportMessage: vi.fn() }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/redis', () => {
  const limiter = {
    limit: () => Promise.resolve({ success: true }),
    getRemaining: () => Promise.resolve({ remaining: 1 }),
  }
  return {
    apiIpRatelimit: limiter,
    apiBearerRatelimit: limiter,
    apiReadRatelimit: limiter,
    apiWriteRatelimit: limiter,
  }
})
vi.mock('next/server', () => ({ after: vi.fn() }))
vi.mock('@/server/oauth/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/oauth/store')>()),
  ...store,
}))
vi.mock('@/server/core/app-reads', () => reads)
vi.mock('@/server/core/app-check-in', () => ({ saveAppCheckInFor }))
vi.mock('@/server/google-import/on-read', () => ({ syncAfterRead }))

import type { ApiEvent, ApiHabits, ApiProfile, ApiSchedule } from '@/lib/api-v1/contract'

const profile = await import('@/app/api/v1/profile/route')
const schedule = await import('@/app/api/v1/schedule/route')
const habits = await import('@/app/api/v1/habits/route')
const event = await import('@/app/api/v1/events/[eventId]/route')
const checkIn = await import('@/app/api/v1/events/[eventId]/check-in/route')

const TOKEN = `cyb_at_${'a'.repeat(43)}`
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const WEEK = 'from=2026-01-05&to=2026-01-11'
const MAX_DURATION_SECONDS = 30

function get(path: string, token: string | null = TOKEN): Request {
  return new Request(`https://cybond.test/api/v1${path}`, {
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  })
}

const getEvent = (req: Request): Promise<Response> =>
  event.GET(req, { params: Promise.resolve({ eventId: EVENT_ID }) })

const PROFILE: ApiProfile = {
  name: 'Robin',
  timeZone: 'Europe/Paris',
  massUnit: 'kg',
  distanceUnit: 'km',
  use24h: true,
}
const SCHEDULE: ApiSchedule = {
  timeZone: 'Europe/Paris',
  from: '2026-01-05',
  to: '2026-01-11',
  events: [],
  truncated: false,
}
const HABITS: ApiHabits = {
  timeZone: 'Europe/Paris',
  weekStart: '2026-01-04',
  weekEnd: '2026-01-10',
  habits: [],
}
const EVENT: ApiEvent = {
  id: EVENT_ID,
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
  description: null,
  checkIn: null,
  hasPlan: false,
  plan: null,
}

const ROUTES = [
  ['profile', profile, profile.GET, '/profile', reads.getAppProfileFor, [], PROFILE],
  [
    'schedule',
    schedule,
    schedule.GET,
    `/schedule?${WEEK}`,
    reads.getAppScheduleFor,
    [{ from: '2026-01-05', to: '2026-01-11' }],
    SCHEDULE,
  ],
  [
    'habits',
    habits,
    habits.GET,
    '/habits?timeZone=Europe/Paris',
    reads.getAppHabitsFor,
    [{ timeZone: 'Europe/Paris' }],
    HABITS,
  ],
  [
    'events/[eventId]',
    event,
    getEvent,
    `/events/${EVENT_ID}`,
    reads.getAppEventFor,
    [EVENT_ID],
    EVENT,
  ],
] as const

beforeEach(() => {
  vi.clearAllMocks()
  store.findAccessToken.mockResolvedValue({
    userId: 'user-1',
    grantId: 'grant-1',
    clientId: 'cybond-phone-app',
    scopes: ['app:use'],
  })
  for (const [, , , , read, , data] of ROUTES) read.mockResolvedValue({ data })
})

describe.each(ROUTES)('/api/v1/%s', (_, route, GET, path, read, args, data) => {
  it('answers its read for the token’s user, never cached', async () => {
    const answer = await GET(get(path))
    expect(answer.status).toBe(200)
    expect(answer.headers.get('Cache-Control')).toBe('no-store')
    expect(await answer.json()).toEqual(data)
    expect(read).toHaveBeenCalledExactlyOnceWith('user-1', ...args)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('answers 500 when its read is off the contract', async () => {
    read.mockResolvedValue({ data: { ...data, timeZone: 7, title: 7 } })
    const answer = await GET(get(path))
    expect(answer.status).toBe(500)
    expect(await answer.json()).toMatchObject({ error: { code: 'server_error' } })
    expect(reportError).toHaveBeenCalledOnce()
  })

  it('answers 401 and reads nothing with no token or a dead one', async () => {
    store.findAccessToken.mockResolvedValue(null)
    for (const token of [null, TOKEN]) {
      const answer = await GET(get(path, token))
      expect(answer.status).toBe(401)
      expect(await answer.json()).toMatchObject({ error: { code: 'unauthorized' } })
    }
    expect(read).not.toHaveBeenCalled()
    expect(syncAfterRead).not.toHaveBeenCalled()
  })

  it('answers 400 and reads nothing with a parameter it does not know', async () => {
    const url = new URL(path, 'https://cybond.test')
    url.searchParams.set('userId', 'user-2')
    const answer = await GET(get(`${url.pathname}${url.search}`))
    expect(answer.status).toBe(400)
    expect(await answer.json()).toMatchObject({ error: { code: 'invalid_request' } })
    expect(read).not.toHaveBeenCalled()
  })

  it('exports GET, the refused methods and the duration cap only', async () => {
    expect(Object.keys(route).sort()).toEqual(
      ['DELETE', 'GET', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'maxDuration'].sort(),
    )
    expect(route.maxDuration).toBe(MAX_DURATION_SECONDS)
    for (const refuse of [route.POST, route.PUT, route.PATCH, route.DELETE, route.OPTIONS]) {
      expect(refuse().status).toBe(405)
      expect(refuse().headers.get('Allow')).toBe('GET')
    }
  })
})

describe('/api/v1/schedule: the Google import', () => {
  it('starts after a read, with this request’s start and maxDuration', async () => {
    const START = new Date('2027-01-05T12:00:00Z')
    vi.useFakeTimers({ now: START })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    reads.getAppScheduleFor.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(4_000)
      return { data: SCHEDULE }
    })
    await schedule.GET(get(`/schedule?${WEEK}`))
    expect(syncAfterRead).toHaveBeenCalledExactlyOnceWith('user-1', {
      startedMs: START.getTime(),
      maxDurationS: MAX_DURATION_SECONDS,
    })
  })

  it('does not start when the read failed or the query was refused', async () => {
    reads.getAppScheduleFor.mockResolvedValueOnce({ error: 'down' })
    expect((await schedule.GET(get(`/schedule?${WEEK}`))).status).toBe(500)
    expect((await schedule.GET(get('/schedule?from=2026-01-05&to=2026-02-05'))).status).toBe(400)
    expect(syncAfterRead).not.toHaveBeenCalled()
  })
})

describe('/api/v1/events/[eventId]/check-in', () => {
  const BODY = { kind: 'day', answer: 'did', checkedInAt: '2026-01-05T09:00:00.000Z' } as const
  const SAVED = {
    outcome: 'saved',
    checkIn: { kind: 'day', answer: 'did', note: null, checkedInAt: BODY.checkedInAt },
  }

  function put(body: unknown, token: string | null = TOKEN, query = ''): Promise<Response> {
    const req = new Request(`https://cybond.test/api/v1/events/${EVENT_ID}/check-in${query}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        ...(token !== null && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    })
    return checkIn.PUT(req, { params: Promise.resolve({ eventId: EVENT_ID }) })
  }

  beforeEach(() => {
    saveAppCheckInFor.mockResolvedValue({ data: SAVED })
  })

  it('saves for the token’s user and the path’s event, never cached', async () => {
    const answer = await put(BODY)
    expect(answer.status).toBe(200)
    expect(answer.headers.get('Cache-Control')).toBe('no-store')
    expect(await answer.json()).toEqual(SAVED)
    expect(saveAppCheckInFor).toHaveBeenCalledExactlyOnceWith('user-1', EVENT_ID, BODY)
  })

  it('still answers a save that is off the contract, and reports only where', async () => {
    const off = { ...SAVED, checkIn: { ...SAVED.checkIn, note: 7 } }
    saveAppCheckInFor.mockResolvedValue({ data: off })
    const answer = await put(BODY)
    expect(answer.status).toBe(200)
    expect(await answer.json()).toEqual(off)
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      new Error('API answer of PUT /events/{eventId}/check-in is off the contract at checkIn.note'),
    )
  })

  it('answers the save’s refusal by its code', async () => {
    saveAppCheckInFor.mockResolvedValue({ refusal: 'plan_mismatch' })
    const answer = await put(BODY)
    expect(answer.status).toBe(409)
    expect(await answer.json()).toMatchObject({ error: { code: 'plan_mismatch' } })
  })

  it('saves nothing with no token, a dead one, or a request that names a user', async () => {
    expect((await put({ ...BODY, userId: 'user-2' })).status).toBe(400)
    expect((await put(BODY, TOKEN, '?userId=user-2')).status).toBe(400)
    store.findAccessToken.mockResolvedValue(null)
    expect((await put(BODY)).status).toBe(401)
    expect((await put(BODY, null)).status).toBe(401)
    expect(saveAppCheckInFor).not.toHaveBeenCalled()
  })

  it('exports PUT, the refused methods and the duration cap only', () => {
    expect(Object.keys(checkIn).sort()).toEqual(
      ['DELETE', 'GET', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'maxDuration'].sort(),
    )
    expect(checkIn.maxDuration).toBe(MAX_DURATION_SECONDS)
    for (const refuse of [
      checkIn.GET,
      checkIn.POST,
      checkIn.PATCH,
      checkIn.DELETE,
      checkIn.OPTIONS,
    ]) {
      expect(refuse().status).toBe(405)
      expect(refuse().headers.get('Allow')).toBe('PUT')
    }
  })
})
