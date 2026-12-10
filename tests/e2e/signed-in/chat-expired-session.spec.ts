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
const COLD_ROUTE_TIMEOUT_MS = 90_000
// One try at a send that may have beaten hydration, before it is repeated.
const SEND_PROBE_TIMEOUT_MS = 1_000
const MESSAGE = 'Are you there?'

/**
 * The refresh that ends a browser's first load: the app shell stores the
 * browser's zone in the `tz` cookie, then re-reads this page once
 * (`ViewerTimeZoneSync`). It is the page's only `fetch` GET of its own address
 * (the document is a navigation, a server action is a POST).
 */
function isFirstLoadRefresh(response: Response): boolean {
  const request = response.request()
  return (
    request.method() === 'GET' &&
    request.resourceType() === 'fetch' &&
    new URL(response.url()).pathname === CHAT_PATH &&
    response.ok()
  )
}

/** A request the session decides: this page's own address (a refresh, a server action) or the API. */
function isSessionBound(url: URL): boolean {
  return url.pathname === CHAT_PATH || url.pathname.startsWith('/api/')
}

/** The session-bound requests the page has sent and not yet had answered. */
function trackInFlight(page: Page): Set<Request> {
  const inFlight = new Set<Request>()
  page.on('request', (request) => {
    if (isSessionBound(new URL(request.url()))) inFlight.add(request)
  })
  page.on('requestfinished', (request) => inFlight.delete(request))
  page.on('requestfailed', (request) => inFlight.delete(request))
  return inFlight
}

/**
 * Ends the session between requests, never under one. The app shell keeps
 * calling server actions after load (reminders, the stored zone), and a
 * session that ends under one already past the proxy is a different case:
 * its re-render redirects to a bare /login from the app layout. So new
 * requests are held in the browser, the ones in the air are awaited, the
 * session row goes, and the held requests then meet the proxy signed out.
 */
async function endSessionAtRest(
  page: Page,
  inFlight: ReadonlySet<Request>,
  sessionToken: string,
): Promise<void> {
  const held = new Set<Request>()
  let release = (): void => undefined
  const ended = new Promise<void>((resolve) => {
    release = resolve
  })
  async function hold(route: Route): Promise<void> {
    held.add(route.request())
    await ended
    await route.continue()
  }
  await page.route(isSessionBound, hold)
  await expect.poll(() => [...inFlight].filter((request) => !held.has(request)).length).toBe(0)
  await deleteSession(sessionToken)
  release()
}

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedChatFixtures()
})

test('an expired session sends the chat to /login and back to this chat', async ({
  page,
  sessionToken,
}) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  const inFlight = trackInFlight(page)
  // The session ends only once the first load's refresh is answered. A refresh
  // the proxy sees signed out is itself sent to /login, which took the page
  // there before the row below could be read or pressed.
  await Promise.all([page.waitForResponse(isFirstLoadRefresh), page.goto(CHAT_PATH)])
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(CHAT_FIXTURE_TITLE)

  await endSessionAtRest(page, inFlight, sessionToken)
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
  }).toPass()
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Sign in again' }).click()

  // /login is not a warmed route, so its first compile can outlast the default wait.
  await expect(page).toHaveURL(/\/login\?callbackUrl=/, { timeout: COLD_ROUTE_TIMEOUT_MS })
  await expect(page.locator('input[name="callbackUrl"]')).toHaveValue(CHAT_PATH)
})
