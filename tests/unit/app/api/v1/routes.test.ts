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
const writes = vi.hoisted(() => ({
  createAppEventFor: vi.fn(),
  editAppEventFor: vi.fn(),
  deleteAppEventFor: vi.fn(),
  getSeriesDeletePreviewFor: vi.fn(),
}))
const friendCore = vi.hoisted(() => ({
  getAppFriendsFor: vi.fn(),
  acceptAppFriendRequestFor: vi.fn(),
  declineAppFriendRequestFor: vi.fn(),
  removeAppFriendFor: vi.fn(),
}))
const getAppFriendWeekFor = vi.hoisted(() => vi.fn())
const syncAfterRead = vi.hoisted(() => vi.fn())
const reportError = vi.hoisted(() => vi.fn())
const writeLimit = vi.hoisted(() => vi.fn(() => Promise.resolve({ success: true })))

const chatCore = vi.hoisted(() => ({
  listAppChatsFor: vi.fn(),
  createAppChatFor: vi.fn(),
  getAppChatFor: vi.fn(),
}))
const chatTurns = vi.hoisted(() => ({ sendChatMessage: vi.fn(), declineChatCard: vi.fn() }))
const confirmChatCards = vi.hoisted(() => vi.fn())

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
    apiWriteRatelimit: { ...limiter, limit: writeLimit },
  }
})
vi.mock('next/server', () => ({ after: vi.fn() }))
vi.mock('@/server/oauth/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/oauth/store')>()),
  ...store,
}))
vi.mock('@/server/core/app-reads', () => reads)
vi.mock('@/server/core/app-check-in', () => ({ saveAppCheckInFor }))
vi.mock('@/server/core/app-calendar-writes', () => writes)
vi.mock('@/server/core/app-chats', () => chatCore)
vi.mock('@/server/api-v1/chat-turns', () => chatTurns)
vi.mock('@/server/api-v1/chat-confirm', () => ({ confirmChatCards }))
vi.mock('@/server/core/app-friends', () => friendCore)
vi.mock('@/server/api-v1/friend-week', () => ({ getAppFriendWeekFor }))
vi.mock('@/server/google-import/on-read', () => ({ syncAfterRead }))

import type {
  ApiEvent,
  ApiFriendWeek,
  ApiFriends,
  ApiHabits,
  ApiProfile,
  ApiSchedule,
  SeriesDeletePreview,
} from '@/lib/api-v1/contract'
import { API_BODY_MAX_BYTES } from '@/server/api-v1/endpoint'

const profile = await import('@/app/api/v1/profile/route')
const schedule = await import('@/app/api/v1/schedule/route')
const habits = await import('@/app/api/v1/habits/route')
const event = await import('@/app/api/v1/events/[eventId]/route')
const events = await import('@/app/api/v1/events/route')
const preview = await import('@/app/api/v1/events/[eventId]/series-delete-preview/route')
const checkIn = await import('@/app/api/v1/events/[eventId]/check-in/route')
const friends = await import('@/app/api/v1/friends/route')
const friend = await import('@/app/api/v1/friends/[friendshipId]/route')
const friendAccept = await import('@/app/api/v1/friends/[friendshipId]/accept/route')
const friendDecline = await import('@/app/api/v1/friends/[friendshipId]/decline/route')
const friendWeek = await import('@/app/api/v1/friends/[friendshipId]/week/route')

const chats = await import('@/app/api/v1/chats/route')
const chat = await import('@/app/api/v1/chats/[chatId]/route')
const chatMessages = await import('@/app/api/v1/chats/[chatId]/messages/route')
const cardsConfirm = await import('@/app/api/v1/chats/[chatId]/cards/confirm/route')
const cardsDecline = await import('@/app/api/v1/chats/[chatId]/cards/decline/route')

const TOKEN = `cyb_at_${'a'.repeat(43)}`
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const CHAT_ID = '5b0c8a53-3f0e-4c57-9a55-0d4f6a1c2b3d'
const CHAT = { id: CHAT_ID, title: null, updatedAt: '2026-01-05T09:30:00.120Z' }
const FRIENDSHIP_ID = '9e2f1d3a-5c7b-4a8d-8e6f-1a2b3c4d5e6f'
const WEEK = 'from=2026-01-05&to=2026-01-11'
const MAX_DURATION_SECONDS = 30
// A route that runs a turn may take as long as the website's chat.
const TURN_MAX_DURATION_SECONDS = 300
const TURN_ROUTES = ['chats/[chatId]/messages', 'chats/[chatId]/cards/decline']

function get(path: string, token: string | null = TOKEN): Request {
  return new Request(`https://cybond.test/api/v1${path}`, {
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  })
}

const params = Promise.resolve({ eventId: EVENT_ID })
const getEvent = (req: Request): Promise<Response> => event.GET(req, { params })
const getPreview = (req: Request): Promise<Response> => preview.GET(req, { params })

const PROFILE: ApiProfile = {
  id: 'user-1',
  name: 'Robin',
  timeZone: 'Europe/Paris',
  massUnit: 'kg',
  distanceUnit: 'km',
  use24h: true,
  remindersEnabled: false,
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
  remindMinutesBefore: null,
  description: null,
  checkIn: null,
  hasPlan: false,
  plan: null,
}

const PREVIEW: SeriesDeletePreview = {
  seriesId: EVENT_ID,
  title: 'Core',
  fixed: false,
  keptSessions: 2,
  keptAddedEvents: 0,
}

const FRIEND_WEEK: ApiFriendWeek = {
  friend: { friendshipId: FRIENDSHIP_ID, username: 'ada', name: 'Ada', image: null },
  timeZone: 'Europe/Paris',
  weekStart: '2026-01-04',
  weekEnd: '2026-01-10',
  events: [],
}

const ROUTES = [
  [
    'friends/[friendshipId]/week',
    friendWeek,
    (req: Request): Promise<Response> =>
      friendWeek.GET(req, { params: Promise.resolve({ friendshipId: FRIENDSHIP_ID }) }),
    `/friends/${FRIENDSHIP_ID}/week?week=2026-01-05&timeZone=Europe/Paris`,
    getAppFriendWeekFor,
    [FRIENDSHIP_ID, { week: '2026-01-05', timeZone: 'Europe/Paris' }],
    FRIEND_WEEK,
  ],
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
  ['chats', chats, chats.GET, '/chats', chatCore.listAppChatsFor, [], { chats: [CHAT] }],
  [
    'chats/[chatId]',
    chat,
    (req: Request) => chat.GET(req, { params: Promise.resolve({ chatId: CHAT_ID }) }),
    `/chats/${CHAT_ID}`,
    chatCore.getAppChatFor,
    [CHAT_ID],
    { ...CHAT, canSend: true, replyPending: false, messages: [] },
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
  [
    'events/[eventId]/series-delete-preview',
    preview,
    getPreview,
    `/events/${EVENT_ID}/series-delete-preview`,
    writes.getSeriesDeletePreviewFor,
    [EVENT_ID],
    PREVIEW,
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

describe.each(ROUTES)('/api/v1/%s', (_, _route, GET, path, read, args, data) => {
  it('answers its read for the token’s user, never cached', async () => {
    const answer = await GET(get(path))
    expect(answer.status).toBe(200)
    expect(answer.headers.get('Cache-Control')).toBe('no-store')
    expect(await answer.json()).toEqual(data)
    expect(read).toHaveBeenCalledExactlyOnceWith('user-1', ...args)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('answers 500 when its read is off the contract', async () => {
    read.mockResolvedValue({ data: { ...data, timeZone: 7, title: 7, chats: 7 } })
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
})

describe('/api/v1: the methods of each route', () => {
  it.each([
    ['profile', profile, ['GET']],
    ['schedule', schedule, ['GET']],
    ['habits', habits, ['GET']],
    ['events', events, ['POST']],
    ['events/[eventId]', event, ['GET', 'PATCH', 'DELETE']],
    ['events/[eventId]/series-delete-preview', preview, ['GET']],
    ['chats', chats, ['GET', 'POST']],
    ['chats/[chatId]', chat, ['GET']],
    ['chats/[chatId]/messages', chatMessages, ['POST']],
    ['chats/[chatId]/cards/confirm', cardsConfirm, ['POST']],
    ['chats/[chatId]/cards/decline', cardsDecline, ['POST']],
    ['events/[eventId]/check-in', checkIn, ['PUT']],
    ['friends', friends, ['GET']],
    ['friends/[friendshipId]', friend, ['DELETE']],
    ['friends/[friendshipId]/accept', friendAccept, ['POST']],
    ['friends/[friendshipId]/decline', friendDecline, ['POST']],
    ['friends/[friendshipId]/week', friendWeek, ['GET']],
  ])('%s exports them, the refused ones and the duration cap only', (name, route, allowed) => {
    const { maxDuration, ...handlers } = route
    expect(maxDuration).toBe(
      TURN_ROUTES.includes(name) ? TURN_MAX_DURATION_SECONDS : MAX_DURATION_SECONDS,
    )
    expect(Object.keys(handlers).sort()).toEqual(
      ['DELETE', 'GET', 'OPTIONS', 'PATCH', 'POST', 'PUT'].sort(),
    )
    for (const [method, handler] of Object.entries(handlers)) {
      if (allowed.includes(method)) continue
      const refuse = handler as () => Response
      expect(refuse().status).toBe(405)
      expect(refuse().headers.get('Allow')).toBe(allowed.join(', '))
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
})

describe('the calendar writes', () => {
  const SERIES_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0d'
  const TIME = { startAt: '2026-01-05T09:00:00.000Z', endAt: '2026-01-05T10:00:00.000Z' }
  const NEW = { id: EVENT_ID, title: 'Core', ...TIME }
  const EDIT = { scope: 'event', timeSeen: { ...TIME, allDay: false }, title: 'Core' }
  const JSON_TYPE = 'application/json'

  interface Sent {
    readonly token?: string | null
    readonly query?: string
    readonly body?: unknown
    readonly type?: string
  }
  function request(method: string, path: string, sent: Sent): Request {
    const { token = TOKEN, query = '', body, type = JSON_TYPE } = sent
    return new Request(`https://cybond.test/api/v1${path}${query}`, {
      method,
      headers: {
        ...(body !== undefined && { 'content-type': type }),
        ...(token !== null && { authorization: `Bearer ${token}` }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
  }
  const post = (sent: Sent = {}) => events.POST(request('POST', '/events', { body: NEW, ...sent }))
  const patch = (sent: Sent = {}) =>
    event.PATCH(request('PATCH', `/events/${EVENT_ID}`, { body: EDIT, ...sent }), { params })
  const remove = (sent: Sent = {}) =>
    event.DELETE(request('DELETE', `/events/${EVENT_ID}`, { query: '?scope=event', ...sent }), {
      params,
    })

  const WRITES = [
    ['POST', post, writes.createAppEventFor, [NEW], { event: EVENT }],
    ['PATCH', patch, writes.editAppEventFor, [EVENT_ID, EDIT], { outcome: 'saved', event: EVENT }],
    [
      'DELETE',
      remove,
      writes.deleteAppEventFor,
      [EVENT_ID, { scope: 'event' }],
      { outcome: 'deleted' },
    ],
  ] as const

  describe.each(WRITES)('%s', (method, send, write, args, data) => {
    beforeEach(() => {
      write.mockResolvedValue({ data })
    })

    it('writes for the token’s user and answers as stored, never cached', async () => {
      const answer = await send()
      expect(answer.status).toBe(200)
      expect(answer.headers.get('Cache-Control')).toBe('no-store')
      expect(await answer.json()).toEqual(data)
      expect(write).toHaveBeenCalledExactlyOnceWith('user-1', ...args)
    })

    it('answers a refusal by its code, with the event as it is now', async () => {
      write.mockResolvedValue({ refusal: 'event_changed', event: EVENT })
      const answer = await send()
      expect(answer.status).toBe(409)
      expect(await answer.json()).toEqual({
        error: { code: 'event_changed', message: expect.any(String) },
        event: EVENT,
      })
    })

    it('writes nothing with no token, a dead one, or a request that names a user', async () => {
      const more = args.at(-1) as object
      expect((await send({ query: '?scope=event&userId=user-2' })).status).toBe(400)
      if (method !== 'DELETE') {
        expect((await send({ body: { ...more, userId: 'user-2' } })).status).toBe(400)
        expect((await send({ type: 'text/plain' })).status).toBe(415)
        expect(
          (await send({ body: { ...more, title: 'x'.repeat(API_BODY_MAX_BYTES) } })).status,
        ).toBe(413)
      }
      store.findAccessToken.mockResolvedValue(null)
      expect((await send()).status).toBe(401)
      expect((await send({ token: null })).status).toBe(401)
      expect(write).not.toHaveBeenCalled()
    })
  })

  it('takes a series scope only with the series that was shown', async () => {
    writes.deleteAppEventFor.mockResolvedValue({ data: { outcome: 'deleted' } })
    expect((await remove({ query: '?scope=series' })).status).toBe(400)
    const query = `?scope=series&seriesSeen=${SERIES_ID}&allowFixed=true`
    expect((await remove({ query })).status).toBe(200)
    expect(writes.deleteAppEventFor).toHaveBeenCalledExactlyOnceWith('user-1', EVENT_ID, {
      scope: 'series',
      seriesSeen: SERIES_ID,
      allowFixed: 'true',
    })
  })

  it('names why a series cannot be deleted', async () => {
    writes.getSeriesDeletePreviewFor.mockResolvedValue({ refusal: 'not_in_series' })
    const answer = await getPreview(get(`/events/${EVENT_ID}/series-delete-preview`))
    expect(answer.status).toBe(409)
    expect(await answer.json()).toMatchObject({ error: { code: 'not_in_series' } })
  })
})

describe('POST /api/v1/chats', () => {
  function ask(body: unknown): Request {
    return new Request('http://localhost/api/v1/chats', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  it('makes the chat for the token’s user', async () => {
    chatCore.createAppChatFor.mockResolvedValue({ data: { chat: CHAT } })

    const answer = await chats.POST(ask({ id: CHAT_ID }))

    expect(answer.status).toBe(200)
    expect(answer.headers.get('cache-control')).toBe('no-store')
    expect(await answer.json()).toEqual({ chat: CHAT })
    expect(chatCore.createAppChatFor.mock.calls[0]?.[1]).toEqual({ id: CHAT_ID })
  })

  it('passes on that the id cannot be used', async () => {
    chatCore.createAppChatFor.mockResolvedValue({ refusal: 'not_saved' })

    const answer = await chats.POST(ask({ id: CHAT_ID }))

    expect(answer.status).toBe(409)
    expect(await answer.json()).toMatchObject({ error: { code: 'not_saved' } })
  })

  it('refuses a body off the contract before the core runs', async () => {
    const answer = await chats.POST(ask({ id: CHAT_ID, userId: 'someone' }))

    expect(answer.status).toBe(400)
    expect(chatCore.createAppChatFor).not.toHaveBeenCalled()
  })
})

// What each one does with the request is held beside it: chat-turns.test.ts and
// chat-confirm.test.ts in src/server/api-v1.
describe.each([
  ['messages', chatMessages.POST, chatTurns.sendChatMessage],
  ['cards/confirm', cardsConfirm.POST, confirmChatCards],
  ['cards/decline', cardsDecline.POST, chatTurns.declineChatCard],
] as const)('POST /api/v1/chats/[chatId]/%s', (segment, POST, serve) => {
  it('hands on the request and the path’s chat, and answers what it gets', async () => {
    const served = new Response('ok')
    serve.mockResolvedValue(served)
    const req = new Request(`https://cybond.test/api/v1/chats/${CHAT_ID}/${segment}`, {
      method: 'POST',
    })

    expect(await POST(req, { params: Promise.resolve({ chatId: CHAT_ID }) })).toBe(served)
    expect(serve).toHaveBeenCalledExactlyOnceWith(req, CHAT_ID)
  })
})

describe('/api/v1/friends', () => {
  const NONE: ApiFriends = { friends: [], incoming: [], outgoing: [] }

  beforeEach(() => {
    friendCore.getAppFriendsFor.mockResolvedValue({ data: NONE })
  })

  it('answers the token’s user’s own list, never cached', async () => {
    const answer = await friends.GET(get('/friends'))
    expect(answer.status).toBe(200)
    expect(answer.headers.get('Cache-Control')).toBe('no-store')
    expect(await answer.json()).toEqual(NONE)
    expect(friendCore.getAppFriendsFor.mock.calls[0]?.[0]).toBe('user-1')
  })

  it('never sends a field the contract does not name', async () => {
    const person = { friendshipId: FRIENDSHIP_ID, username: null, name: 'Ada', image: null }
    friendCore.getAppFriendsFor.mockResolvedValue({
      data: { ...NONE, friends: [{ ...person, userId: 'user-2', email: 'ada@example.test' }] },
    })
    expect(await (await friends.GET(get('/friends'))).json()).toEqual({
      ...NONE,
      friends: [person],
    })
  })

  it('reads nothing with a parameter it does not know, or a dead token', async () => {
    expect((await friends.GET(get('/friends?userId=user-2'))).status).toBe(400)
    store.findAccessToken.mockResolvedValue(null)
    expect((await friends.GET(get('/friends'))).status).toBe(401)
    expect(friendCore.getAppFriendsFor).not.toHaveBeenCalled()
  })
})

describe.each([
  ['POST', '/accept', friendAccept.POST, friendCore.acceptAppFriendRequestFor, 'accepted'],
  ['POST', '/decline', friendDecline.POST, friendCore.declineAppFriendRequestFor, 'declined'],
  ['DELETE', '', friend.DELETE, friendCore.removeAppFriendFor, 'removed'],
] as const)('%s /api/v1/friends/[friendshipId]%s', (method, segment, handler, write, outcome) => {
  function ask(query = ''): Promise<Response> {
    const url = `https://cybond.test/api/v1/friends/${FRIENDSHIP_ID}${segment}${query}`
    const req = new Request(url, { method, headers: { authorization: `Bearer ${TOKEN}` } })
    return handler(req, { params: Promise.resolve({ friendshipId: FRIENDSHIP_ID }) })
  }

  it('writes for the token’s user and the path’s friendship, never cached', async () => {
    write.mockResolvedValue({ data: { outcome } })
    const answer = await ask()
    expect(answer.status).toBe(200)
    expect(answer.headers.get('Cache-Control')).toBe('no-store')
    expect(await answer.json()).toEqual({ outcome })
    expect(write).toHaveBeenCalledExactlyOnceWith('user-1', FRIENDSHIP_ID)
  })

  it('answers the refusal by its code', async () => {
    write.mockResolvedValue({ refusal: 'not_found' })
    const answer = await ask()
    expect(answer.status).toBe(404)
    expect(await answer.json()).toMatchObject({ error: { code: 'not_found' } })
  })

  it('writes nothing with a parameter, a dead token or a spent write limit', async () => {
    expect((await ask('?userId=user-2')).status).toBe(400)
    writeLimit.mockResolvedValueOnce({ success: false })
    expect((await ask()).status).toBe(429)
    store.findAccessToken.mockResolvedValue(null)
    expect((await ask()).status).toBe(401)
    expect(write).not.toHaveBeenCalled()
  })
})
