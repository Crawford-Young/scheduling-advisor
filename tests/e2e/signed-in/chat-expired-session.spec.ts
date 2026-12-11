import type { Page, Request, Response, Route } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import {
  CHAT_FIXTURE_ID,
  CHAT_FIXTURE_TITLE,
  deleteSession,
  seedChatFixtures,
} from '../support/database'
import { SIGNED_IN_ENABLED } from '../support/e2e-config'

// #461: a session that ends while the chat is open. The next message is
// answered 401 (by the proxy, or by the route's own auth()), the row offers
// sign-in instead of Retry, and sign-in is asked to come back to this chat.
const CHAT_PATH = `/chat/${CHAT_FIXTURE_ID}`
const MESSAGE = 'Are you there?'

// Each step has its own bound, so a regression fails at the step that broke,
// by name, instead of as the whole test's timeout (#488).
// The first load and its refresh, on a route the signed-in setup has warmed.
const FIRST_LOAD_TIMEOUT_MS = 20_000
// The session-bound requests already in the air when the session is due to end.
const DRAIN_TIMEOUT_MS = 10_000
// From the first try at a send to the signed-out row.
const SEND_TIMEOUT_MS = 20_000
// One try at a send that may have beaten hydration, before it is repeated.
const SEND_PROBE_TIMEOUT_MS = 1_000
// /login is not a warmed route: the same cold-compile allowance as the other signed-in specs.
const LOGIN_COMPILE_TIMEOUT_MS = 90_000
// The 'Sign in again' click, so a missing button fails here, not at the test timeout.
const CLICK_TIMEOUT_MS = 10_000
// The steps above, plus room for the few that keep the default expect timeout.
const DEFAULT_STEPS_ALLOWANCE_MS = 20_000
const TEST_TIMEOUT_MS =
  FIRST_LOAD_TIMEOUT_MS +
  DRAIN_TIMEOUT_MS +
  SEND_TIMEOUT_MS +
  CLICK_TIMEOUT_MS +
  LOGIN_COMPILE_TIMEOUT_MS +
  DEFAULT_STEPS_ALLOWANCE_MS

/** The origin the app is served from: the project's `baseURL`. */
function appOrigin(baseURL: string | undefined): string {
  if (baseURL === undefined) throw new Error('The signed-in project needs a baseURL.')
  return new URL(baseURL).origin
}

/**
 * A request the session decides: this page's own address (a refresh, a server
 * action) or the API, on the app's own origin.
 */
function isSessionBound(url: URL, origin: string): boolean {
  return url.origin === origin && (url.pathname === CHAT_PATH || url.pathname.startsWith('/api/'))
}

/**
 * The refresh that ends a browser's first load: the app shell stores the
 * browser's zone in the `tz` cookie, then re-reads this page once
 * (`ViewerTimeZoneSync`). It is the page's only `fetch` GET of its own address
 * (the document is a navigation, a server action is a POST).
 */
function isFirstLoadRefresh(response: Response, origin: string): boolean {
  const request = response.request()
  const url = new URL(response.url())
  return (
    request.method() === 'GET' &&
    request.resourceType() === 'fetch' &&
    url.origin === origin &&
    url.pathname === CHAT_PATH &&
    response.ok()
  )
}

interface SessionGate {
  /**
   * Ends the session between requests, never under one. The app shell keeps
   * calling server actions after load (reminders, the stored zone), and a
   * session that ends under one already past the proxy is a different case:
   * its re-render redirects to a bare /login from the app layout. So new
   * requests are held in the browser, the ones in the air are awaited, the
   * session row goes, and the held requests then meet the proxy signed out.
   */
  readonly endSessionAtRest: (sessionToken: string) => Promise<void>
}

/**
 * Sees every session-bound request from the first load on. Registered before
 * `goto` and passing everything through until the session is due to end, so
 * no request can start in a gap between watching and holding.
 */
async function gateSessionBoundRequests(page: Page, origin: string): Promise<SessionGate> {
  const bound = (url: URL): boolean => isSessionBound(url, origin)
  const inFlight = new Set<Request>()
  const held = new Set<Request>()
  // Null while the gate is open; once armed, every new request waits for it.
  let ended: Promise<void> | null = null
  page.on('request', (request) => {
    if (bound(new URL(request.url()))) inFlight.add(request)
  })
  page.on('requestfinished', (request) => inFlight.delete(request))
  page.on('requestfailed', (request) => inFlight.delete(request))
  await page.route(bound, async (route: Route) => {
    if (ended !== null) {
      held.add(route.request())
      await ended
    }
    await route.continue()
  })
  return {
    async endSessionAtRest(sessionToken: string): Promise<void> {
      let release = (): void => undefined
      ended = new Promise<void>((resolve) => {
        release = resolve
      })
      try {
        await expect
          .poll(() => [...inFlight].filter((request) => !held.has(request)).map((r) => r.url()), {
            message: 'Session-bound requests still in the air (URLs below) when it was to end',
            timeout: DRAIN_TIMEOUT_MS,
          })
          .toEqual([])
        await deleteSession(sessionToken)
      } finally {
        // Held requests always go on, so a failed drain never leaves the page hung.
        release()
      }
    },
  }
}

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedChatFixtures()
})

test('an expired session sends the chat to /login and back to this chat', async ({
  page,
  sessionToken,
  baseURL,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS)
  const origin = appOrigin(baseURL)
  const gate = await gateSessionBoundRequests(page, origin)
  // The session ends only once the first load's refresh is answered. A refresh
  // the proxy sees signed out is itself sent to /login, which took the page
  // there before the row below could be read or pressed.
  await Promise.all([
    page.waitForResponse((response) => isFirstLoadRefresh(response, origin), {
      timeout: FIRST_LOAD_TIMEOUT_MS,
    }),
    page.goto(CHAT_PATH, { timeout: FIRST_LOAD_TIMEOUT_MS }),
  ])
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(CHAT_FIXTURE_TITLE)

  await gate.endSessionAtRest(sessionToken)
  const composer = page.getByRole('textbox', { name: 'Message Cy' })
  // Scoped to main: Next's route announcer is a second, empty alert.
  const signedOut = page.getByRole('main').getByRole('alert')
  let pressed = false
  await expect(async () => {
    // An Enter that beats hydration is dropped and leaves the text in the
    // composer; a send that went through has cleared it and is never repeated.
    // Emptied first, so the retyped text is a change the composer hears.
    if (!pressed || (await composer.inputValue()) !== '') {
      await composer.fill('')
      await composer.fill(MESSAGE)
      await composer.press('Enter')
      pressed = true
    }
    await expect(signedOut).toHaveText('You are signed out.', { timeout: SEND_PROBE_TIMEOUT_MS })
  }).toPass({ timeout: SEND_TIMEOUT_MS })
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Sign in again' }).click({ timeout: CLICK_TIMEOUT_MS })

  await expect(page).toHaveURL(/\/login\?callbackUrl=/, { timeout: LOGIN_COMPILE_TIMEOUT_MS })
  await expect(page.locator('input[name="callbackUrl"]')).toHaveValue(CHAT_PATH)
})
