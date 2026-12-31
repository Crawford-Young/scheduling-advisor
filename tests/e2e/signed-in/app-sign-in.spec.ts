import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { APIRequestContext, APIResponse, BrowserContext, Page } from '@playwright/test'
import { APP_CLIENT_ID, APP_REDIRECT_URI } from '@/server/oauth/app-client'
import { API_RESOURCE, APP_SCOPE } from '@/server/oauth/config'
import { axeViolations } from '../support/axe'
import { createSession, deleteUser, seedOAuthUser, type OAuthUser } from '../support/database'
import { SESSION_COOKIE } from '../support/e2e-config'
import { waitForHydration } from '../support/hydration'
import { expect, test } from '../support/signed-in'

// The phone app's sign-in in a browser (cybond-specs#67, docs/agents/api-v1.md):
// the consent page for a person with no plan, the jump back to the app, the API
// with the token, and Disconnect in Settings. No app is installed here, so the
// jump is read off the page's own navigation and goes nowhere.

const APP_NAME = 'Cybond phone app'
const HEADING = 'Sign in to the Cybond phone app?'
const PHONE = { width: 390, height: 844 } as const
const THEMES = ['light', 'dark'] as const
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
// /oauth/consent and /settings may compile cold on the dev server.
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const PKCE_VERIFIER_BYTES = 32

interface Pkce {
  readonly verifier: string
  readonly challenge: string
}

interface TokenPair {
  readonly access_token: string
  readonly refresh_token: string
  readonly scope: string
}

function pkce(): Pkce {
  const verifier = randomBytes(PKCE_VERIFIER_BYTES).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

let user: OAuthUser | undefined

/** A fresh person with no plan, signed in to the browser. */
async function asFreeUser(context: BrowserContext, baseURL: string): Promise<OAuthUser> {
  user = await seedOAuthUser(null)
  const token = await createSession(user.id)
  await context.addCookies([
    { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  return user
}

test.afterEach(async () => {
  if (user) await deleteUser(user.id)
  user = undefined
})

async function openConsent(page: Page, challenge: string, state: string): Promise<void> {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: APP_CLIENT_ID,
    redirect_uri: APP_REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: APP_SCOPE,
    resource: API_RESOURCE,
    state,
  })
  await page.goto(`/oauth/authorize?${query}`)
  await expect(page).toHaveURL(/\/oauth\/consent$/)
  await expect(page.getByRole('heading', { name: HEADING })).toBeVisible()
}

/** Records where the page sends the browser when that is the app's own scheme. */
async function recordJumps(page: Page): Promise<string[]> {
  const jumps: string[] = []
  const scheme = new URL(APP_REDIRECT_URI).protocol
  await page.exposeFunction('recordJump', (url: string) => {
    if (url.startsWith(scheme)) jumps.push(url)
  })
  await page.addInitScript(() => {
    const seen = window as unknown as {
      navigation: EventTarget
      recordJump: (url: string) => void
    }
    seen.navigation.addEventListener('navigate', (event) => {
      seen.recordJump((event as Event & { destination: { url: string } }).destination.url)
    })
  })
  return jumps
}

function askToken(
  request: APIRequestContext,
  fields: Readonly<Record<string, string>>,
): Promise<APIResponse> {
  return request.post('/api/oauth/token', { form: { client_id: APP_CLIENT_ID, ...fields } })
}

function askApi(request: APIRequestContext, path: string, bearer: string): Promise<APIResponse> {
  return request.get(`/api/v1/${path}`, {
    headers: { authorization: `Bearer ${bearer}` },
    maxRedirects: 0,
  })
}

test.describe('Phone app sign-in', () => {
  test.beforeEach(() => test.setTimeout(COLD_ROUTE_TIMEOUT_MS))

  test('with no plan: consent, back to the app, the week, then Disconnect', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const me = await asFreeUser(context, baseURL!)
    const jumps = await recordJumps(page)
    const { verifier, challenge } = pkce()
    const state = randomUUID()

    await openConsent(page, challenge, state)
    const scope = page.getByRole('checkbox', { name: 'Use your calendar, check-ins and friends.' })
    await expect(scope).toBeChecked()
    await expect(scope).toBeDisabled()
    await waitForHydration(page, 'main button')
    await page.getByRole('button', { name: 'Allow', exact: true }).click()
    await expect(() => expect(jumps).toHaveLength(1)).toPass({ timeout: SETTLE_TIMEOUT_MS })
    expect(jumps[0]!.startsWith(`${APP_REDIRECT_URI}?`)).toBe(true)
    const back = new URL(jumps[0]!).searchParams
    expect(back.get('state')).toBe(state)

    const issued = await askToken(request, {
      grant_type: 'authorization_code',
      redirect_uri: APP_REDIRECT_URI,
      code: back.get('code')!,
      code_verifier: verifier,
    })
    expect(issued.status()).toBe(HTTP_OK)
    const pair = (await issued.json()) as TokenPair
    expect(pair.scope).toBe(APP_SCOPE)

    const today = new Date().toISOString().slice(0, 10)
    const week = `schedule?from=${today}&to=${today}&timeZone=UTC`
    const schedule = await askApi(request, week, pair.access_token)
    expect(schedule.status()).toBe(HTTP_OK)
    expect(schedule.headers()['cache-control']).toBe('no-store')
    const { events } = (await schedule.json()) as { events: { title: string }[] }
    expect(events.map(({ title }) => title)).toEqual([me.eventTitle])

    // A new tab: Chromium sends no mouse input to one that jumped to a scheme no app has claimed.
    const settings = await context.newPage()
    await settings.goto('/settings#connected-apps')
    const section = settings.locator('#connected-apps')
    await expect(section.getByText(APP_NAME, { exact: true })).toBeVisible()
    const button = `button[aria-label="Disconnect ${APP_NAME}"]`
    await waitForHydration(settings, `#connected-apps ${button}`)
    await section.locator(button).click()
    const dialog = settings.getByRole('alertdialog', { name: `Disconnect ${APP_NAME}?` })
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click()
    await expect(section.getByText('No apps are connected.')).toBeVisible()

    const refused = await askApi(request, week, pair.access_token)
    expect(refused.status()).toBe(HTTP_UNAUTHORIZED)
    expect(refused.headers()['location']).toBeUndefined()
    const refresh = { grant_type: 'refresh_token', refresh_token: pair.refresh_token }
    expect((await askToken(request, refresh)).status()).toBe(HTTP_BAD_REQUEST)
  })

  test('the signed-in cookie never stands in for the token', async ({ page, context, baseURL }) => {
    await asFreeUser(context, baseURL!)
    const answer = await page.request.get('/api/v1/profile', { maxRedirects: 0 })
    expect(answer.status()).toBe(HTTP_UNAUTHORIZED)
    expect(await answer.json()).toEqual({
      error: { code: 'unauthorized', message: 'Sign in again' },
    })
  })

  for (const theme of THEMES) {
    test(`the consent page on a phone, ${theme}: fits, no axe violations`, async ({
      page,
      context,
      baseURL,
    }, testInfo) => {
      await asFreeUser(context, baseURL!)
      await page.setViewportSize(PHONE)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await openConsent(page, pkce().challenge, randomUUID())
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
      const width = await page.evaluate(() => document.documentElement.scrollWidth)
      expect(width).toBeLessThanOrEqual(PHONE.width)
      await page.screenshot({ path: testInfo.outputPath(`consent-${theme}.png`), fullPage: true })
    })
  }
})
