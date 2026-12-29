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
const syncAfterRead = vi.hoisted(() => vi.fn())

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/redis', () => {
  const limiter = {
    limit: () => Promise.resolve({ success: true }),
    getRemaining: () => Promise.resolve({ remaining: 1 }),
  }
  return { apiIpRatelimit: limiter, apiBearerRatelimit: limiter, apiReadRatelimit: limiter }
})
vi.mock('next/server', () => ({ after: vi.fn() }))
vi.mock('@/server/oauth/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/oauth/store')>()),
  ...store,
}))
vi.mock('@/server/core/app-reads', () => reads)
vi.mock('@/server/google-import/on-read', () => ({ syncAfterRead }))

const profile = await import('@/app/api/v1/profile/route')
const schedule = await import('@/app/api/v1/schedule/route')
const habits = await import('@/app/api/v1/habits/route')
const event = await import('@/app/api/v1/events/[eventId]/route')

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

const ROUTES = [
  ['profile', profile, profile.GET, '/profile', reads.getAppProfileFor, []],
  [
    'schedule',
    schedule,
    schedule.GET,
    `/schedule?${WEEK}`,
    reads.getAppScheduleFor,
    [{ from: '2026-01-05', to: '2026-01-11' }],
  ],
  [
    'habits',
    habits,
    habits.GET,
    '/habits?timeZone=Europe/Paris',
    reads.getAppHabitsFor,
    [{ timeZone: 'Europe/Paris' }],
  ],
  ['events/[eventId]', event, getEvent, `/events/${EVENT_ID}`, reads.getAppEventFor, [EVENT_ID]],
] as const

beforeEach(() => {
  vi.clearAllMocks()
  store.findAccessToken.mockResolvedValue({ userId: 'user-1', grantId: 'grant-1' })
  for (const read of Object.values(reads)) read.mockResolvedValue({ data: { mine: true } })
})

describe.each(ROUTES)('/api/v1/%s', (_, route, GET, path, read, args) => {
  it('answers its read for the token’s user, never cached', async () => {
    const answer = await GET(get(path))
    expect(answer.status).toBe(200)
    expect(answer.headers.get('Cache-Control')).toBe('no-store')
    expect(await answer.json()).toEqual({ mine: true })
    expect(read).toHaveBeenCalledExactlyOnceWith('user-1', ...args)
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
      return { data: {} }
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
