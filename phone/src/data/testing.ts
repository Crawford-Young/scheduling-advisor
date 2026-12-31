/** For tests only: a phone with its real sign-in and data code, a made-up browser and servers. */
import type { FriendsSource } from './friends-source'
import type { FetchInit, FetchResponse } from '@/api/transport'
import { createAttempts } from '@/auth/attempts'
import { createOAuthClient, ISSUER, REDIRECT_URI } from '@/auth/oauth'
import { createSession, type OpenBrowser } from '@/auth/session'
import {
  createBreakableStore,
  createFakeTokenServer,
  createTestCrypto,
  reply,
  type BreakableStore,
  type FakeTokenServer,
} from '@/auth/testing'
import { createTokenStore } from '@/auth/token-store'
import { createTokens } from '@/auth/tokens'
import { API_BASE_URL } from '@/config'
import { createFakeNotifications, type FakeNotifications } from '@/features/reminders/testing'
import { localDateOf } from '@/pure/days'
import type { EventDetail, Profile, ScheduleEvent } from '@/pure/types'
import type { KeyValueStore } from '@/storage/key-value'

import { createSignedIn, type SignedIn } from './signed-in'

export const PROFILE: Profile = {
  name: 'Sam',
  timeZone: 'Etc/UTC',
  massUnit: 'kg',
  distanceUnit: 'km',
  use24h: true,
}

/** From now on each call of the store takes that long before it does anything. */
export function slowDown(store: KeyValueStore, ms: number): void {
  const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
  const real = { ...store }
  store.getItem = (key) => wait().then(() => real.getItem(key))
  store.setItem = (key, value) => wait().then(() => real.setItem(key, value))
  store.removeItem = (key) => wait().then(() => real.removeItem(key))
}

/** A create, an edit, a delete or a series preview that reached the API. */
export interface ApiWrite {
  readonly method: FetchInit['method']
  readonly path: string
  readonly query: Record<string, string>
  readonly body: unknown
}

const SERIES_PREVIEW = '/series-delete-preview'
const NOT_IN_SERIES = { error: { code: 'not_in_series', message: 'No series' } }

/** The events of `hold`, and what the write endpoints make of them. All in UTC. */
function createFakeCalendar() {
  const events = new Map<string, EventDetail>()
  const eventOf = (path: string): EventDetail | undefined =>
    events.get(decodeURIComponent(path.split('/')[2] ?? ''))

  function listed({ description: _, plan: _plan, ...event }: EventDetail): ScheduleEvent {
    const startAt = event.startAt!
    return { ...event, startAt, localDate: localDateOf(startAt, 'Etc/UTC') }
  }

  return {
    hold(held: readonly ScheduleEvent[]): void {
      for (const { localDate: _, ...event } of held) {
        events.set(event.id, { ...event, description: null, plan: null })
      }
    },
    schedule(query: URLSearchParams): FetchResponse {
      const [from, to] = [query.get('from')!, query.get('to')!]
      const found = [...events.values()]
        .map(listed)
        .filter(({ localDate }) => localDate >= from && localDate <= to)
      return reply(200, { timeZone: 'Etc/UTC', from, to, events: found, truncated: false })
    },
    read(path: string): FetchResponse | undefined {
      const event = eventOf(path)
      const isEvent = event !== undefined && path === `/events/${encodeURIComponent(event.id)}`
      return isEvent ? reply(200, event) : undefined
    },
    write({ method, path, body }: ApiWrite): FetchResponse {
      if (method === 'POST' && path === '/events') {
        const event: EventDetail = {
          ...listed({ startAt: (body as EventDetail).startAt } as EventDetail),
          ...{ endAt: null, allDay: false, status: 'pending', fixed: false, tracked: false },
          ...{ seriesId: null, location: null, description: null, plan: null, hasPlan: false },
          ...{ checkIn: null, color: null, colorHex: null },
          ...(body as Pick<EventDetail, 'id' | 'title' | 'startAt'>),
        }
        events.set(event.id, event)
        return reply(200, { event })
      }
      const held = eventOf(path)
      if (held === undefined) return reply(404)
      if (method === 'PATCH') {
        const { scope: _scope, timeSeen: _seen, ...changes } = body as Record<string, unknown>
        const event = { ...held, ...changes }
        events.set(held.id, event)
        return reply(200, { outcome: 'saved', event })
      }
      if (method === 'DELETE') {
        events.delete(held.id)
        return reply(200, { outcome: 'deleted' })
      }
      if (!path.endsWith(SERIES_PREVIEW)) return reply(404)
      const { seriesId, title, fixed } = held
      if (seriesId === null) return reply(409, NOT_IN_SERIES)
      const kept = { keptSessions: 0, keptAddedEvents: 0 }
      return reply(200, { seriesId, title, fixed, ...kept })
    },
  }
}

export interface FakePhone {
  readonly server: FakeTokenServer
  /** The keychain. */
  readonly secure: BreakableStore
  /** The phone's plain storage. */
  readonly store: BreakableStore
  readonly notifications: FakeNotifications
  /** What the API answers to a token that works, by path. The query goes to the function. */
  readonly answers: Map<string, (query: URLSearchParams) => FetchResponse>
  /**
   * From now on the API has these events: it lists them, and creates, changes and deletes them.
   * A path in `answers` still comes first.
   */
  hold(events: readonly ScheduleEvent[]): void
  /** The writes and series previews that came with a token that works, in order. */
  readonly writes: ApiWrite[]
  /**
   * Told of each check-in that reaches the API. One with a token that works is kept, unless this
   * gives another answer; when it throws, there is no network.
   */
  onSave:
    | ((
        path: string,
        token: string,
        body: string,
      ) => FetchResponse | Promise<FetchResponse> | undefined)
    | null
  /** What comes back from the browser. At first, the person allows it. */
  readonly browser: { open: OpenBrowser }
  /** The addresses the browser was sent to. */
  readonly pages: URL[]
  /** The redirect after the person allowed it on this page. */
  allow(page: URL): string
  /** The API's answers wait until the returned function is called. */
  holdApi(): () => void
  /** The app, started on this phone. */
  start(): SignedIn
}

export function createFakePhone(): FakePhone {
  const server = createFakeTokenServer()
  const secure = createBreakableStore()
  const store = createBreakableStore()
  const notifications = createFakeNotifications()
  const answers: FakePhone['answers'] = new Map([['/profile', () => reply(200, PROFILE)]])
  const pages: URL[] = []
  let gate: Promise<void> = Promise.resolve()

  const allow = (page: URL): string => {
    const answer = new URLSearchParams({
      code: server.issueCode(page.searchParams.get('code_challenge')!),
      state: page.searchParams.get('state')!,
      iss: ISSUER,
    })
    return `${REDIRECT_URI}?${answer.toString()}`
  }
  const browser: FakePhone['browser'] = {
    open: (url) => Promise.resolve({ type: 'success', url: allow(new URL(url)) }),
  }

  /** Every check-in made with this phone is a yes or no. */
  function saved(body: string): FetchResponse {
    const checkIn = { note: null, ...(JSON.parse(body) as object) }
    return reply(200, { outcome: 'saved', checkIn })
  }

  const calendar = createFakeCalendar()
  const writes: ApiWrite[] = []

  async function api(url: string, init: FetchInit): Promise<FetchResponse> {
    const token = (init.headers.Authorization ?? '').replace('Bearer ', '')
    const [path = '', query] = url.replace(API_BASE_URL, '').split('?')
    const { body, method } = init
    const isCheckIn = method === 'PUT'
    const other = isCheckIn ? phone.onSave?.(path, token, body!) : undefined
    const isRead = method === 'GET' && !path.endsWith(SERIES_PREVIEW)

    function write(): FetchResponse {
      const made: ApiWrite = {
        method,
        path,
        query: Object.fromEntries(new URLSearchParams(query)),
        body: body === undefined ? undefined : JSON.parse(body),
      }
      writes.push(made)
      return calendar.write(made)
    }

    const answer = !server.accepts(token)
      ? reply(401)
      : isCheckIn
        ? (other ?? saved(body!))
        : isRead
          ? (answers.get(path)?.(new URLSearchParams(query)) ?? calendar.read(path) ?? reply(404))
          : write()
    await gate
    return answer
  }

  const phone: FakePhone = {
    onSave: null,
    writes,
    hold(events) {
      calendar.hold(events)
      answers.set('/schedule', (query) => calendar.schedule(query))
    },
    server,
    secure,
    store,
    notifications,
    answers,
    browser,
    pages,
    allow,
    holdApi() {
      let release!: () => void
      gate = new Promise((resolve) => {
        release = resolve
      })
      return release
    },
    start() {
      const oauth = createOAuthClient({ fetch: server.fetch })
      const tokens = createTokens({ store: createTokenStore(secure), oauth })
      const attempts = createAttempts({ items: secure, crypto: createTestCrypto() })
      const openBrowser: OpenBrowser = (url, redirectUri) => {
        pages.push(new URL(url))
        return browser.open(url, redirectUri)
      }
      const browserTakesAnyLink = false
      const session = createSession({ tokens, attempts, oauth, openBrowser, browserTakesAnyLink })
      return createSignedIn({ auth: { session, tokens }, store, fetch: api, notifications })
    },
  }
  return phone
}

/** For a hand-written source in a test that never opens Friends. */
export const friendsNotAsked: jest.Mocked<FriendsSource> = {
  getFriends: jest.fn(),
  acceptFriendRequest: jest.fn(),
  declineFriendRequest: jest.fn(),
  removeFriend: jest.fn(),
  getFriendWeek: jest.fn(),
}
