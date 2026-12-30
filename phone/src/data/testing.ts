/** For tests only: a phone with its real sign-in and data code, a made-up browser and servers. */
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
import type { Profile } from '@/pure/types'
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

export interface FakePhone {
  readonly server: FakeTokenServer
  /** The keychain. */
  readonly secure: BreakableStore
  /** The phone's plain storage. */
  readonly store: BreakableStore
  /** What the API answers to a token that works, by path. The query goes to the function. */
  readonly answers: Map<string, (query: URLSearchParams) => FetchResponse>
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

  async function api(url: string, init: FetchInit): Promise<FetchResponse> {
    const token = (init.headers.Authorization ?? '').replace('Bearer ', '')
    const [path = '', query] = url.replace(API_BASE_URL, '').split('?')
    const { body } = init
    const other = body === undefined ? undefined : phone.onSave?.(path, token, body)
    const answer = !server.accepts(token)
      ? reply(401)
      : body !== undefined
        ? (other ?? saved(body))
        : (answers.get(path)?.(new URLSearchParams(query)) ?? reply(404))
    await gate
    return answer
  }

  const phone: FakePhone = {
    onSave: null,
    server,
    secure,
    store,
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
      return createSignedIn({ auth: { session, tokens }, store, fetch: api })
    },
  }
  return phone
}
