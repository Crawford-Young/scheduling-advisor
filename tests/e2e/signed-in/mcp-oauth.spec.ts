import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { APIRequestContext, APIResponse, BrowserContext, Page } from '@playwright/test'
import { ISSUER, MCP_RESOURCE } from '@/server/oauth/config'
import { axeViolations } from '../support/axe'
import {
  createSession,
  deleteOAuthClient,
  deleteUser,
  seedConnectedApp,
  seedOAuthUser,
  type OAuthUser,
  type OAuthUserPlan,
} from '../support/database'
import { SESSION_COOKIE } from '../support/e2e-config'
import { expect, test } from '../support/signed-in'

// The hosted MCP connector end to end (cybond-specs#37, docs/agents/mcp-oauth.md):
// dynamic registration, authorize, consent, the code exchange, /api/mcp with the
// bearer, Disconnect in Settings, and axe on both new surfaces. Every test signs
// in as its own fresh user and registers its own client, so no test sees
// another's connection.

// A loopback redirect nothing listens on: the browser's navigation to it is
// answered by a route stub, and the test reads the code off its URL.
const STUB_ORIGIN = 'http://127.0.0.1:4665'
const REDIRECT_URI = `${STUB_ORIGIN}/callback`
const STUB_PAGE = '<!doctype html><title>Callback stub</title><p>Back in the app.</p>'
const PROTOCOL_VERSION = '2025-11-25'
const SCOPE_TITLES = [
  'See your calendar.',
  'Change your calendar.',
  'Log check-ins and day ratings.',
] as const
const THEMES = ['light', 'dark'] as const
const HTTP_OK = 200
const HTTP_CREATED = 201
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

interface RegisteredClient {
  readonly clientId: string
  readonly clientName: string
}

interface TokenPair {
  readonly accessToken: string
  readonly refreshToken: string
}

interface RpcReply {
  readonly result?: Record<string, unknown>
  readonly error?: { readonly code: number; readonly message: string }
}

function pkce(): Pkce {
  const verifier = randomBytes(PKCE_VERIFIER_BYTES).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/** Signs the browser context in as `userId`, replacing the fixture's seeded-user cookie. */
async function signInAs(context: BrowserContext, baseURL: string, userId: string): Promise<void> {
  const token = await createSession(userId)
  await context.addCookies([
    { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
}

/** Answers every navigation to the stub redirect, so the browser never leaves for a dead port. */
async function stubRedirect(context: BrowserContext): Promise<void> {
  await context.route(`${STUB_ORIGIN}/**`, (route) =>
    route.fulfill({ status: HTTP_OK, contentType: 'text/html', body: STUB_PAGE }),
  )
}

async function registerClient(request: APIRequestContext): Promise<RegisteredClient> {
  const clientName = `E2E Connector ${randomUUID().slice(0, 8)}`
  const response = await request.post('/api/oauth/register', {
    data: { client_name: clientName, redirect_uris: [REDIRECT_URI] },
  })
  expect(response.status()).toBe(HTTP_CREATED)
  const body = (await response.json()) as { client_id: string; token_endpoint_auth_method: string }
  expect(body.token_endpoint_auth_method).toBe('none')
  return { clientId: body.client_id, clientName }
}

function authorizePath(clientId: string, challenge: string, state: string): string {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    resource: MCP_RESOURCE,
  })
  return `/oauth/authorize?${query.toString()}`
}

/** Authorize, then the consent screen for `clientName`. */
async function openConsent(
  page: Page,
  client: RegisteredClient,
  challenge: string,
  state: string,
): Promise<void> {
  await page.goto(authorizePath(client.clientId, challenge, state))
  await expect(page).toHaveURL(/\/oauth\/consent$/)
  await expect(
    page.getByRole('heading', { name: `Connect “${client.clientName}” to Cybond?` }),
  ).toBeVisible()
}

/** The consent page names this person's account: the username `seedOAuthUser` gave them. */
async function expectAccountShown(page: Page, person: OAuthUser): Promise<void> {
  const username = `oauth_${person.id.slice(-8).replace(/-/g, '0')}`
  await expect(
    page.getByText(`Signed in as @${username} (e2e-oauth-${person.id}@example.test)`),
  ).toBeVisible()
}

/** Presses a consent button and returns the redirect the browser was sent to. */
async function decide(page: Page, button: 'Allow' | 'Deny' | 'Cancel'): Promise<URL> {
  await page.getByRole('button', { name: button, exact: true }).click()
  await page.waitForURL((url) => url.origin === STUB_ORIGIN)
  return new URL(page.url())
}

async function exchangeCode(
  request: APIRequestContext,
  clientId: string,
  code: string,
  verifier: string,
): Promise<TokenPair> {
  const response = await request.post('/api/oauth/token', {
    form: {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      resource: MCP_RESOURCE,
    },
  })
  expect(response.status()).toBe(HTTP_OK)
  const body = (await response.json()) as {
    access_token: string
    refresh_token: string
    token_type: string
  }
  expect(body.token_type.toLowerCase()).toBe('bearer')
  expect(body.access_token).toMatch(/^cyb_at_/)
  expect(body.refresh_token).toMatch(/^cyb_rt_/)
  return { accessToken: body.access_token, refreshToken: body.refresh_token }
}

/** The whole connect: register, authorize, Allow, exchange. */
async function connect(
  page: Page,
  request: APIRequestContext,
): Promise<RegisteredClient & TokenPair> {
  const client = await registerClient(request)
  const { verifier, challenge } = pkce()
  const state = randomUUID()
  await openConsent(page, client, challenge, state)
  const back = await decide(page, 'Allow')
  const code = back.searchParams.get('code')
  expect(code, 'Allow must land on the redirect with a code').toBeTruthy()
  return { ...client, ...(await exchangeCode(request, client.clientId, code!, verifier)) }
}

let rpcId = 0

function mcpPost(
  request: APIRequestContext,
  bearer: string,
  method: string,
  params: unknown,
): Promise<APIResponse> {
  rpcId += 1
  return request.post('/api/mcp', {
    headers: {
      authorization: `Bearer ${bearer}`,
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_VERSION,
    },
    data: { jsonrpc: '2.0', id: rpcId, method, params },
    maxRedirects: 0,
  })
}

/** The one JSON-RPC message of an answer, sent as JSON or as one SSE event. */
async function replyOf(response: APIResponse): Promise<RpcReply> {
  const text = await response.text()
  const data = text.split('\n').find((line) => line.startsWith('data: '))
  return JSON.parse(data === undefined ? text : data.slice('data: '.length)) as RpcReply
}

async function mcpResult(
  request: APIRequestContext,
  bearer: string,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  const response = await mcpPost(request, bearer, method, params)
  expect(response.status(), `${method} should answer 200`).toBe(HTTP_OK)
  const reply = await replyOf(response)
  expect(reply.error, `${method} should not answer a JSON-RPC error`).toBeUndefined()
  return reply.result!
}

function expectBearerChallenge(response: APIResponse): void {
  expect(response.status()).toBe(HTTP_UNAUTHORIZED)
  const challenge = response.headers()['www-authenticate'] ?? ''
  expect(challenge).toMatch(/^Bearer /)
  expect(challenge).toContain('resource_metadata=')
  expect(response.headers()['location']).toBeUndefined()
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

// Fresh users, fresh client per test; all deleted afterwards (grants, codes,
// tokens and activity cascade).
let userIds: string[] = []
let clientIds: string[] = []

async function asNewUser(
  plan: OAuthUserPlan,
  context: BrowserContext,
  baseURL: string,
): Promise<OAuthUser> {
  const user = await seedOAuthUser(plan)
  userIds.push(user.id)
  await signInAs(context, baseURL, user.id)
  await stubRedirect(context)
  return user
}

test.afterEach(async () => {
  for (const clientId of clientIds) await deleteOAuthClient(clientId)
  for (const id of userIds) await deleteUser(id)
  userIds = []
  clientIds = []
})

test.describe('MCP OAuth connect', () => {
  test.beforeEach(() => test.setTimeout(COLD_ROUTE_TIMEOUT_MS))

  test('authorize, consent, Allow, exchange, then /api/mcp answers with the bearer', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const me = await asNewUser('pro', context, baseURL!)
    const client = await registerClient(request)
    clientIds.push(client.clientId)
    const { verifier, challenge } = pkce()
    const state = randomUUID()

    await openConsent(page, client, challenge, state)
    for (const title of SCOPE_TITLES) await expect(page.getByText(title)).toBeVisible()
    await expect(page.getByText(new URL(REDIRECT_URI).host)).toBeVisible()

    const back = await decide(page, 'Allow')
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT_URI)
    expect(back.searchParams.get('state')).toBe(state)
    expect(back.searchParams.get('iss')).toBe(ISSUER)
    expect(back.searchParams.get('error')).toBeNull()
    const code = back.searchParams.get('code')
    expect(code).toBeTruthy()

    const { accessToken } = await exchangeCode(request, client.clientId, code!, verifier)

    const init = await mcpResult(request, accessToken, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'e2e-mcp-client', version: '1.0.0' },
    })
    expect(init).toHaveProperty('serverInfo')

    const listed = (await mcpResult(request, accessToken, 'tools/list', {})) as {
      tools: { name: string }[]
    }
    expect(listed.tools.map((tool) => tool.name)).toContain('get_schedule')

    const schedule = (await mcpResult(request, accessToken, 'tools/call', {
      name: 'get_schedule',
      arguments: { from: todayUtc(), to: todayUtc(), timeZone: 'UTC' },
    })) as { isError?: boolean; structuredContent: { events: { title: string }[] } }
    expect(schedule.isError).toBeFalsy()
    // The token reads its own user's calendar: the one event seeded for them.
    expect(schedule.structuredContent.events.map((event) => event.title)).toEqual([me.eventTitle])

    // The code is single use: a replay is refused.
    const replay = await request.post('/api/oauth/token', {
      form: {
        grant_type: 'authorization_code',
        code: code!,
        code_verifier: verifier,
        client_id: client.clientId,
        redirect_uri: REDIRECT_URI,
        resource: MCP_RESOURCE,
      },
    })
    expect(replay.status()).toBe(HTTP_BAD_REQUEST)
    expect(((await replay.json()) as { error: string }).error).toBe('invalid_grant')
  })

  test('"Not you?" brings the same request to the next person, and the grant is theirs', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    const first = await asNewUser('pro', context, baseURL!)
    const client = await registerClient(request)
    clientIds.push(client.clientId)
    const { verifier, challenge } = pkce()
    const state = `${randomUUID()}&a=b/c`

    await openConsent(page, client, challenge, state)
    await expectAccountShown(page, first)
    // A second tab, left open on the first person's page.
    const staleTab = await context.newPage()
    await openConsent(staleTab, client, pkce().challenge, randomUUID())
    await expectAccountShown(staleTab, first)

    await page.getByRole('button', { name: 'Not you? Use another account' }).click()
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible()
    const login = new URL(page.url())
    expect(login.pathname).toBe('/login')
    expect(login.searchParams.get('account')).toBe('choose')
    expect((await context.cookies()).map((cookie) => cookie.name)).not.toContain(SESSION_COOKIE)

    // Google's own page is not driven here: the next person's session is set, and
    // the login page takes them on to the address it was given.
    const second = await asNewUser('pro', context, baseURL!)
    await page.reload()
    await page.getByRole('link', { name: 'Continue', exact: true }).click()
    await expect(page).toHaveURL(/\/oauth\/consent$/)
    await expect(
      page.getByRole('heading', { name: `Connect “${client.clientName}” to Cybond?` }),
    ).toBeVisible()
    await expectAccountShown(page, second)

    await staleTab.getByRole('button', { name: 'Allow', exact: true }).click()
    await expect(staleTab.getByText("This request can't be completed.")).toBeVisible()
    await expect(staleTab).toHaveURL(/\/oauth\/consent$/)

    const back = await decide(page, 'Allow')
    expect(back.searchParams.get('state')).toBe(state)
    const code = back.searchParams.get('code')
    expect(code).toBeTruthy()
    const { accessToken } = await exchangeCode(request, client.clientId, code!, verifier)
    const schedule = (await mcpResult(request, accessToken, 'tools/call', {
      name: 'get_schedule',
      arguments: { from: todayUtc(), to: todayUtc(), timeZone: 'UTC' },
    })) as { structuredContent: { events: { title: string }[] } }
    expect(schedule.structuredContent.events.map((event) => event.title)).toEqual([
      second.eventTitle,
    ])
  })

  test('Deny sends the app back with access_denied and no code', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    await asNewUser('pro', context, baseURL!)
    const client = await registerClient(request)
    clientIds.push(client.clientId)
    const state = randomUUID()

    await openConsent(page, client, pkce().challenge, state)
    const back = await decide(page, 'Deny')

    expect(back.searchParams.get('error')).toBe('access_denied')
    expect(back.searchParams.get('code')).toBeNull()
    expect(back.searchParams.get('state')).toBe(state)
    expect(back.searchParams.get('iss')).toBe(ISSUER)
  })

  test('a lapsed plan sees the upgrade notice, no Allow, and the app gets no code', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    await asNewUser(null, context, baseURL!)
    const client = await registerClient(request)
    clientIds.push(client.clientId)

    await openConsent(page, client, pkce().challenge, randomUUID())
    await expect(page.getByText('Connecting apps needs a Cybond plan.')).toBeVisible()
    await expect(page.getByRole('link', { name: 'Upgrade' })).toHaveAttribute('href', '/upgrade')
    await expect(page.getByRole('button', { name: 'Allow' })).toHaveCount(0)
    for (const title of SCOPE_TITLES) await expect(page.getByText(title)).toHaveCount(0)

    const back = await decide(page, 'Cancel')
    expect(back.searchParams.get('error')).toBe('access_denied')
    expect(back.searchParams.get('code')).toBeNull()
  })

  test('Disconnect in Settings ends the access token and the refresh token', async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    await asNewUser('pro', context, baseURL!)
    const connected = await connect(page, request)
    clientIds.push(connected.clientId)
    // Live before the disconnect, so the 401 below is the disconnect's doing.
    await mcpResult(request, connected.accessToken, 'tools/list', {})

    await page.goto('/settings#connected-apps')
    const section = page.locator('#connected-apps')
    await expect(section.getByText(connected.clientName, { exact: true })).toBeVisible()
    await section.getByRole('button', { name: `Disconnect ${connected.clientName}` }).click()
    const dialog = page.getByRole('alertdialog', { name: `Disconnect ${connected.clientName}?` })
    await dialog.getByRole('button', { name: 'Disconnect', exact: true }).click()
    await expect(section.getByText('No apps are connected.')).toBeVisible()

    expectBearerChallenge(await mcpPost(request, connected.accessToken, 'tools/list', {}))

    const refreshed = await request.post('/api/oauth/token', {
      form: {
        grant_type: 'refresh_token',
        refresh_token: connected.refreshToken,
        client_id: connected.clientId,
        resource: MCP_RESOURCE,
      },
    })
    expect(refreshed.status()).toBe(HTTP_BAD_REQUEST)
    expect(((await refreshed.json()) as { error: string }).error).toBe('invalid_grant')
  })

  test('an unknown bearer gets 401 with a challenge, never a /login redirect', async ({
    page,
    request,
  }) => {
    const unknown = `cyb_at_${randomBytes(PKCE_VERIFIER_BYTES).toString('base64url')}`
    // Cookie-less, as a machine client calls it.
    const bare = await mcpPost(request, unknown, 'tools/list', {})
    expectBearerChallenge(bare)
    expect(bare.headers()['www-authenticate']).toContain('error="invalid_token"')
    // From a signed-in browser context too: the session cookie never stands in for the bearer.
    expectBearerChallenge(await mcpPost(page.request, unknown, 'tools/list', {}))
  })
})

test.describe('MCP OAuth surfaces have no axe violations', () => {
  test.beforeEach(() => test.setTimeout(COLD_ROUTE_TIMEOUT_MS))

  for (const theme of THEMES) {
    test(`/oauth/consent in the ${theme} theme`, async ({ page, context, request, baseURL }) => {
      await asNewUser('pro', context, baseURL!)
      const client = await registerClient(request)
      clientIds.push(client.clientId)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)

      await openConsent(page, client, pkce().challenge, randomUUID())
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })

    test(`Settings → Connected apps with activity open in the ${theme} theme`, async ({
      page,
      context,
      baseURL,
    }) => {
      const me = await asNewUser('pro', context, baseURL!)
      const seeded = await seedConnectedApp(me.id)
      clientIds.push(seeded.clientId)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)

      await page.goto('/settings#connected-apps')
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      const section = page.locator('#connected-apps')
      await expect(section.getByText(seeded.clientName, { exact: true })).toBeVisible()
      await section.getByRole('button', { name: 'Recent activity (2)' }).click()
      await expect(section.getByRole('list', { name: 'Recent activity' })).toBeVisible()
      await expect(section.getByText('create_event')).toBeVisible()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})
