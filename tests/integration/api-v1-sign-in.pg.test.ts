import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's sign-in on a real Postgres (cybond-specs#67,
// docs/agents/api-v1.md): the authorize page, the consent decision, the code,
// the tokens, the API, the refresh and the disconnect, for a person with no
// plan. Then its token against the other endpoints and theirs against it. The
// session, the cookie jar and the limiters are answered here; the rest is real.

const { cookieJar, jar } = vi.hoisted(() => {
  const held = new Map<string, string>()
  return {
    jar: held,
    cookieJar: {
      get: (name: string) => (held.has(name) ? { name, value: held.get(name)! } : undefined),
      set: (name: string, value: string) => void held.set(name, value),
    },
  }
})

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/headers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/headers')>()),
  cookies: async () => cookieJar,
}))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: vi.fn(),
}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/chat/model-tiers', async () => {
  const { MockLanguageModelV4, convertArrayToReadableStream } = await import('ai/test')
  const finish = {
    type: 'finish',
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
  }
  const model = new MockLanguageModelV4({
    doStream: async () => ({ stream: convertArrayToReadableStream([finish] as never[]) }),
  })
  return { MODEL_TIERS: { sonnet: { tier: 'sonnet', model, multiplier: 1, label: 'Sonnet' } } }
})
vi.mock('@/server/chat-turn-lock', () => ({
  acquireChatTurnLock: async () => ({ status: 'held', release: async () => undefined }),
  getChatTurnInFlight: async () => null,
}))
vi.mock('@/lib/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/redis')>()
  const open = {
    limit: () => Promise.resolve({ success: true }),
    getRemaining: () => Promise.resolve({ remaining: 1 }),
  }
  const isLimiter = (name: string): boolean => /ratelimit$/i.test(name)
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [name, isLimiter(name) ? open : value]),
  )
})

import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { PUT as putCheckIn } from '@/app/api/v1/events/[eventId]/check-in/route'
import {
  DELETE as deleteEvent,
  GET as getEvent,
  PATCH as patchEvent,
} from '@/app/api/v1/events/[eventId]/route'
import { GET as getDeletePreview } from '@/app/api/v1/events/[eventId]/series-delete-preview/route'
import { POST as postEvent } from '@/app/api/v1/events/route'
import { GET as getChat } from '@/app/api/v1/chats/[chatId]/route'
import { GET as getChats, POST as postChat } from '@/app/api/v1/chats/route'
import { POST as postAccept } from '@/app/api/v1/friends/[friendshipId]/accept/route'
import { POST as postDecline } from '@/app/api/v1/friends/[friendshipId]/decline/route'
import { DELETE as deleteFriend } from '@/app/api/v1/friends/[friendshipId]/route'
import { GET as getFriendWeek } from '@/app/api/v1/friends/[friendshipId]/week/route'
import { GET as getFriends } from '@/app/api/v1/friends/route'
import { GET as getHabits } from '@/app/api/v1/habits/route'
import { GET as getProfile } from '@/app/api/v1/profile/route'
import { GET as getSchedule } from '@/app/api/v1/schedule/route'
import { GET as getBlockedSites } from '@/app/api/site-blocking/route'
import { GET as authorize } from '@/app/oauth/authorize/route'
import { auth } from '@/auth'
import { POST as confirmCards } from '@/app/api/v1/chats/[chatId]/cards/confirm/route'
import { POST as declineCard } from '@/app/api/v1/chats/[chatId]/cards/decline/route'
import { POST as sendMessage } from '@/app/api/v1/chats/[chatId]/messages/route'
import { db } from '@/db'
import {
  checkIns,
  conversations,
  tokenLedger,
  events,
  eventSeries,
  friendships,
  oauthGrants,
  oauthTokens,
  users,
} from '@/db/schema'
import type { API_ROUTES } from '@/lib/api-v1/contract'
import { decideAuthorization } from '@/server/actions/oauth-consent'
import { revokeConnection } from '@/server/actions/oauth-connections'
import { handleMcp } from '@/server/mcp/endpoint'
import { APP_CLIENT_ID, APP_REDIRECT_URI } from '@/server/oauth/app-client'
import {
  API_RESOURCE,
  APP_SCOPE,
  BLOCKER_RESOURCE,
  BLOCKER_SCOPE,
  MCP_RESOURCE,
  OAUTH_SCOPES,
} from '@/server/oauth/config'
import { CONSENT_COOKIE, consentKey, openConsent } from '@/server/oauth/consent-cookie'
import { hashSecret, pkceChallengeOf, randomToken } from '@/server/oauth/crypto'
import { EXTENSION_CLIENT_ID } from '@/server/oauth/extension-client'
import { listConnections } from '@/server/oauth/store'
import { handleRevoke } from '@/server/oauth/revoke-endpoint'
import { handleToken } from '@/server/oauth/token-endpoint'
import { insertSiteRule } from '@/server/site-blocking/store'
import { env } from '@/env'
import { resetDatabase } from '../e2e/support/database'
import { seedTokenClients, tokenFor } from './support/app-token'

const FREE = '6ca00000-0000-4000-8000-0000000006ca'
const PAID = '6cb00000-0000-4000-8000-0000000006cb'
const ORIGIN = new URL(API_RESOURCE).origin
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const MS_PER_SECOND = 1000

/** The browser extension's own kind of token. */
const BLOCKER = {
  clientId: EXTENSION_CLIENT_ID,
  scopes: [BLOCKER_SCOPE],
  resource: BLOCKER_RESOURCE,
} as const

interface Pair {
  readonly access_token: string
  readonly refresh_token: string
  readonly scope: string
}

interface Approved {
  readonly code: string
  readonly verifier: string
}

function signIn(id: string, plan: 'pro' | null): void {
  vi.mocked(auth).mockResolvedValue({ user: { id, plan } } as never)
}

/** What the app opens in the browser. */
function authorizeRequest(verifier: string): Request {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: APP_CLIENT_ID,
    redirect_uri: APP_REDIRECT_URI,
    code_challenge: pkceChallengeOf(verifier),
    code_challenge_method: 'S256',
    scope: APP_SCOPE,
    resource: API_RESOURCE,
    state: 'st-1',
  })
  return new Request(`${ORIGIN}/oauth/authorize?${query}`)
}

/** Authorize, then Allow, as the signed-in person: the code the app is sent. */
async function approve(): Promise<Approved> {
  const verifier = randomToken()
  const page = await authorize(authorizeRequest(verifier))
  expect(page.headers.get('location')).toBe('/oauth/consent')
  const sealed = /=([^;]+);/.exec(page.headers.get('set-cookie')!)![1]!
  jar.set(CONSENT_COOKIE, sealed)
  const now = Math.floor(Date.now() / MS_PER_SECOND)
  const { nonce } = openConsent(sealed, consentKey(env.AUTH_SECRET), now)!
  const decided = await decideAuthorization({ decision: 'allow', nonce, scopes: [] })
  if ('error' in decided) throw new Error(decided.error)
  expect(decided.redirectTo.startsWith(`${APP_REDIRECT_URI}?`)).toBe(true)
  const { searchParams } = new URL(decided.redirectTo)
  expect(searchParams.get('state')).toBe('st-1')
  return { code: searchParams.get('code')!, verifier }
}

function form(path: string, fields: Record<string, string>): Request {
  return new Request(`${ORIGIN}/api/oauth/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  })
}

function exchange({ code, verifier }: Approved): Promise<Response> {
  return handleToken(
    form('token', {
      grant_type: 'authorization_code',
      client_id: APP_CLIENT_ID,
      redirect_uri: APP_REDIRECT_URI,
      code,
      code_verifier: verifier,
    }),
  )
}

function refresh(token: string, change: Record<string, string> = {}): Promise<Response> {
  return handleToken(
    form('token', {
      grant_type: 'refresh_token',
      client_id: APP_CLIENT_ID,
      refresh_token: token,
      ...change,
    }),
  )
}

async function pairOf(response: Response): Promise<Pair> {
  expect(response.status).toBe(HTTP_OK)
  return (await response.json()) as Pair
}

async function askApi(token: string): Promise<number> {
  const headers = { Authorization: `Bearer ${token}` }
  return (await getProfile(new Request(`${API_RESOURCE}/profile`, { headers }))).status
}

function askBlocker(token: string): Promise<Response> {
  const headers = { Authorization: `Bearer ${token}` }
  return getBlockedSites(new Request(BLOCKER_RESOURCE, { headers }))
}

const CHECK_IN = {
  kind: 'day',
  answer: 'did',
  note: null,
  checkedInAt: '2026-05-10T10:05:00.000Z',
} as const

const NEW_EVENT = '6cc00000-0000-4000-8000-0000000006cc'
const SWIM_TIME = {
  startAt: '2027-05-10T09:00:00.000Z',
  endAt: '2027-05-10T10:00:00.000Z',
} as const

type AskRoute = (token: string, eventId: string) => Promise<Response>

function apiRequest(path: string, token: string, init: RequestInit = {}): Request {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  return new Request(`${API_RESOURCE}${path}`, { ...init, headers })
}

const FRIENDSHIP = '6dd00000-0000-4000-8000-0000000006dd'

/** Asks about a friendship of FREE and PAID that is in `status` when it is asked. */
function askFriend(
  status: 'pending' | 'accepted',
  method: string,
  route: (
    req: Request,
    context: { readonly params: Promise<{ readonly friendshipId: string }> },
  ) => Promise<Response>,
  segment = '',
): AskRoute {
  return async (token) => {
    await db.delete(friendships)
    await db
      .insert(friendships)
      .values({ id: FRIENDSHIP, requesterId: FREE, addresseeId: PAID, status })
    return route(apiRequest(`/friends/${FRIENDSHIP}${segment}`, token, { method }), {
      params: Promise.resolve({ friendshipId: FRIENDSHIP }),
    })
  }
}

/** Every route of the contract, each asked something it answers 200 to for its owner. */
const NEW_CHAT = '6cb00000-0000-4000-8000-0000000c6a70'
function askNewChat(token: string): Promise<Response> {
  return postChat(
    apiRequest('/chats', token, { method: 'POST', body: JSON.stringify({ id: NEW_CHAT }) }),
  )
}

const newCard = () => ({
  id: randomUUID(),
  kind: 'add_event',
  proposal: { title: 'Row', date: '2027-05-10', start: '09:00', end: '10:00', timeZone: 'UTC' },
})

/** A write to a new chat of the event's owner, who has tokens for a turn. */
function askChat(route: typeof confirmCards, path: string, body: () => object): AskRoute {
  return async (token, eventId) => {
    const chatId = randomUUID()
    const userId = sql`(${db.select({ id: events.userId }).from(events).where(eq(events.id, eventId))})`
    await db.insert(conversations).values({ id: chatId, userId })
    await db.insert(tokenLedger).values({ userId, type: 'monthly_grant', amount: 1_000 })
    return route(
      apiRequest(`/chats/${chatId}${path}`, token, {
        method: 'POST',
        body: JSON.stringify(body()),
      }),
      { params: Promise.resolve({ chatId }) },
    )
  }
}

const ASK: Readonly<Record<keyof typeof API_ROUTES, AskRoute>> = {
  getProfile: (token) => getProfile(apiRequest('/profile', token)),
  getSchedule: (token) => getSchedule(apiRequest('/schedule?from=2027-05-10&to=2027-05-10', token)),
  getHabits: (token) => getHabits(apiRequest('/habits', token)),
  getEvent: (token, eventId) =>
    getEvent(apiRequest(`/events/${eventId}`, token), { params: Promise.resolve({ eventId }) }),
  saveCheckIn: (token, eventId) =>
    putCheckIn(
      apiRequest(`/events/${eventId}/check-in`, token, {
        method: 'PUT',
        body: JSON.stringify(CHECK_IN),
      }),
      { params: Promise.resolve({ eventId }) },
    ),
  createEvent: (token) =>
    postEvent(
      apiRequest('/events', token, {
        method: 'POST',
        body: JSON.stringify({ id: NEW_EVENT, title: 'Row', ...SWIM_TIME }),
      }),
    ),
  editEvent: (token, eventId) =>
    patchEvent(
      apiRequest(`/events/${eventId}`, token, {
        method: 'PATCH',
        body: JSON.stringify({
          scope: 'event',
          title: 'Row',
          timeSeen: { ...SWIM_TIME, allDay: false },
        }),
      }),
      { params: Promise.resolve({ eventId }) },
    ),
  deleteEvent: (token, eventId) =>
    deleteEvent(apiRequest(`/events/${eventId}?scope=event`, token, { method: 'DELETE' }), {
      params: Promise.resolve({ eventId }),
    }),
  getSeriesDeletePreview: (token, eventId) =>
    getDeletePreview(apiRequest(`/events/${eventId}/series-delete-preview`, token), {
      params: Promise.resolve({ eventId }),
    }),
  getChats: (token) => getChats(apiRequest('/chats', token)),
  createChat: (token) => askNewChat(token),
  getChat: async (token) => {
    // The app's token makes the chat it then reads; any other has none to read.
    await askNewChat(token)
    return getChat(apiRequest(`/chats/${NEW_CHAT}`, token), {
      params: Promise.resolve({ chatId: NEW_CHAT }),
    })
  },
  // The chat is one of the event's owner.
  confirmChatCards: askChat(confirmCards, '/cards/confirm', () => ({ cards: [newCard()] })),
  // With no reason it runs no model.
  declineChatCard: askChat(declineCard, '/cards/decline', () => ({ card: newCard() })),
  sendChatMessage: askChat(sendMessage, '/messages', () => ({ id: randomUUID(), text: 'Hi' })),
  getFriends: (token) => getFriends(apiRequest('/friends', token)),
  acceptFriendRequest: askFriend('pending', 'POST', postAccept, '/accept'),
  declineFriendRequest: askFriend('pending', 'POST', postDecline, '/decline'),
  removeFriend: askFriend('accepted', 'DELETE', deleteFriend),
  getFriendWeek: askFriend('accepted', 'GET', getFriendWeek, '/week?week=2027-05-10'),
}

function askMcp(token: string): Promise<Response> {
  return handleMcp(
    new Request(MCP_RESOURCE, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  )
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    {
      id: FREE,
      email: 'pg-app-free@example.test',
      name: 'Free',
      username: 'pg_app_free',
      plan: null,
    },
    {
      id: PAID,
      email: 'pg-app-paid@example.test',
      name: 'Paid',
      username: 'pg_app_paid',
      plan: 'pro',
    },
  ])
})

beforeEach(async () => {
  jar.clear()
  await db.delete(oauthGrants)
  signIn(FREE, null)
})

describe('the phone app’s sign-in, for a person with no plan', () => {
  it('goes from the browser to the API and stays signed in through refreshes', async () => {
    const first = await pairOf(await exchange(await approve()))
    expect(first.scope).toBe(APP_SCOPE)
    expect(await askApi(first.access_token)).toBe(HTTP_OK)
    const second = await pairOf(await refresh(first.refresh_token))
    expect(second.scope).toBe(APP_SCOPE)
    expect(await askApi(second.access_token)).toBe(HTTP_OK)
    const third = await pairOf(await refresh(second.refresh_token))
    expect(await askApi(third.access_token)).toBe(HTTP_OK)
  })

  it('stores no token or code as it is, only its hash', async () => {
    const pair = await pairOf(await exchange(await approve()))
    const rows = await db.select().from(oauthTokens).where(eq(oauthTokens.userId, FREE))
    expect(rows.map(({ tokenHash }) => tokenHash).sort()).toEqual(
      [hashSecret(pair.access_token), hashSecret(pair.refresh_token)].sort(),
    )
    expect(JSON.stringify(rows)).not.toContain(pair.access_token)
    expect(JSON.stringify(rows)).not.toContain(pair.refresh_token)
  })

  it('a refresh token used twice ends the whole sign-in', async () => {
    const first = await pairOf(await exchange(await approve()))
    const second = await pairOf(await refresh(first.refresh_token))
    expect((await refresh(first.refresh_token)).status).toBe(HTTP_BAD_REQUEST)
    expect(await askApi(second.access_token)).toBe(HTTP_UNAUTHORIZED)
    expect((await refresh(second.refresh_token)).status).toBe(HTTP_BAD_REQUEST)
  })

  it('a code works once, and only with its verifier', async () => {
    const approved = await approve()
    const wrong = await exchange({ ...approved, verifier: randomToken() })
    expect(wrong.status).toBe(HTTP_BAD_REQUEST)
    const again = await approve()
    const pair = await pairOf(await exchange(again))
    expect((await exchange(again)).status).toBe(HTTP_BAD_REQUEST)
    expect(await askApi(pair.access_token)).toBe(HTTP_UNAUTHORIZED)
  })

  it('is one connection in Settings, and Disconnect signs the app out', async () => {
    const pair = await pairOf(await exchange(await approve()))
    const connections = await listConnections(FREE)
    expect(connections).toHaveLength(1)
    expect(connections[0]).toMatchObject({ clientName: 'Cybond phone app', scopes: [APP_SCOPE] })
    signIn(PAID, 'pro')
    expect(await revokeConnection(connections[0]!.grantId)).toEqual({ error: 'Not found' })
    expect(await askApi(pair.access_token)).toBe(HTTP_OK)
    signIn(FREE, null)
    expect(await revokeConnection(connections[0]!.grantId)).toEqual({ ok: true })
    expect(await askApi(pair.access_token)).toBe(HTTP_UNAUTHORIZED)
    expect((await refresh(pair.refresh_token)).status).toBe(HTTP_BAD_REQUEST)
    expect(await listConnections(FREE)).toEqual([])
  })

  it('signing out in the app revokes its tokens', async () => {
    const pair = await pairOf(await exchange(await approve()))
    const answer = await handleRevoke(
      form('revoke', { token: pair.refresh_token, client_id: APP_CLIENT_ID }),
    )
    expect(answer.status).toBe(HTTP_OK)
    expect(await askApi(pair.access_token)).toBe(HTTP_UNAUTHORIZED)
    expect((await refresh(pair.refresh_token)).status).toBe(HTTP_BAD_REQUEST)
  })
})

describe('one client’s token at another’s endpoint', () => {
  beforeAll(async () => {
    await seedTokenClients()
  })

  it('the app’s opens neither the MCP server nor site blocking', async () => {
    signIn(PAID, 'pro')
    const { access_token: token } = await pairOf(await exchange(await approve()))
    expect(await askApi(token)).toBe(HTTP_OK)
    const mcp = await askMcp(token)
    expect(mcp.status).toBe(HTTP_UNAUTHORIZED)
    expect(await mcp.text()).not.toContain('get_')
    // The same person has a list there, and their extension reads it.
    await insertSiteRule(PAID, 'video.example', [])
    const refused = await askBlocker(token)
    expect(refused.status).toBe(HTTP_UNAUTHORIZED)
    expect(await refused.text()).toBe('')
    const { token: blocker } = await tokenFor(PAID, BLOCKER)
    expect(await (await askBlocker(blocker)).json()).toMatchObject({
      rules: [{ domain: 'video.example' }],
    })
  })

  it('theirs work at home and never on /api/v1', async () => {
    const mcp = await tokenFor(PAID, {
      clientId: 'dcr_pg-api-other-client',
      scopes: OAUTH_SCOPES,
      resource: MCP_RESOURCE,
    })
    expect((await askMcp(mcp.token)).status).toBe(HTTP_OK)
    expect(await askApi(mcp.token)).toBe(HTTP_UNAUTHORIZED)
    const blocker = await tokenFor(PAID, BLOCKER)
    expect((await askBlocker(blocker.token)).status).toBe(HTTP_OK)
    expect(await askApi(blocker.token)).toBe(HTTP_UNAUTHORIZED)
  })

  it.each(Object.entries(ASK))('the extension’s gets nothing from %s', async (_route, ask) => {
    const [series] = await db
      .insert(eventSeries)
      .values({
        userId: PAID,
        title: 'Swim',
        freq: 'weekly',
        weekdays: [1],
        startMinutes: 540,
        durationMin: 60,
        timeZone: 'UTC',
      })
      .returning({ id: eventSeries.id })
    const [event] = await db
      .insert(events)
      .values({
        userId: PAID,
        seriesId: series!.id,
        title: 'Swim',
        startAt: new Date(SWIM_TIME.startAt),
        endAt: new Date(SWIM_TIME.endAt),
      })
      .returning()
    const { token } = await tokenFor(PAID, BLOCKER)
    expect((await askBlocker(token)).status).toBe(HTTP_OK)
    const refused = await ask(token, event!.id)
    expect(refused.status).toBe(HTTP_UNAUTHORIZED)
    expect(await refused.json()).toEqual({
      error: { code: 'unauthorized', message: 'Sign in again' },
    })
    expect(await db.select().from(checkIns)).toEqual([])
    expect(await db.select().from(events)).toEqual([event])
    // The app's own token gets an answer to the very same request.
    const app = await tokenFor(PAID)
    expect((await ask(app.token, event!.id)).status).toBe(HTTP_OK)
    await db.delete(checkIns)
    await db.delete(events)
    await db.delete(eventSeries)
  })

  it('its refresh asks for nothing wider, and no other client can use it', async () => {
    const pair = await pairOf(await exchange(await approve()))
    const changes: readonly Record<string, string>[] = [
      { scope: 'cybond.read' },
      { scope: `${APP_SCOPE} cybond.read` },
      { resource: MCP_RESOURCE },
      { client_id: EXTENSION_CLIENT_ID },
      { client_id: 'dcr_pg-api-other-client' },
    ]
    for (const change of changes) {
      expect((await refresh(pair.refresh_token, change)).status).toBe(HTTP_BAD_REQUEST)
    }
    expect(await askApi(pair.access_token)).toBe(HTTP_OK)
  })
})
