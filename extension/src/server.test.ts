import { beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { EXTENSION_REDIRECT_URI } from '@/server/oauth/extension-client'
import { FakeCybond } from './test-support/fake-cybond'
import { at, listOf, windowOf } from './test-support/lists'
import { createServer, signInRequest, type Server } from './server'

const NOW = at('10:00')
const LIST = listOf(
  [{ domain: 'video.example', titles: ['Gym'] }],
  [windowOf('12:00', '13:00', 'Gym')],
)

let cybond: FakeCybond
let server: Server

beforeEach(() => {
  cybond = new FakeCybond()
  cybond.list = LIST
  server = createServer(cybond.fetch, () => NOW)
})

const json = (status: number, body: unknown) => () => Response.json(body, { status })
const answers = (path: string, answer: () => Response | Promise<Response>) =>
  cybond.overrides.set(path, answer)

describe('readList', () => {
  it('sends the token in a header and nothing else', async () => {
    expect(await server.readList(cybond.accessToken)).toEqual({ kind: 'read', list: LIST })
    const [request] = cybond.seen
    expect(request?.path).toBe('/api/site-blocking')
    expect(request?.init).toMatchObject({
      headers: { authorization: 'Bearer access-1' },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    })
    expect(request?.init.body).toBeUndefined()
    expect(request?.init.signal).toBeInstanceOf(AbortSignal)
  })

  it.each([
    ['signIn', json(401, {})],
    ['plan', json(403, { error: 'plan_inactive' })],
    ['server', json(403, { error: 'other' })],
    ['busy', json(429, {})],
    ['server', json(500, {})],
    ['server', json(503, {})],
    ['server', json(400, {})],
    ['server', json(200, { rules: 'none' })],
    ['server', () => new Response('<h1>Hello</h1>')],
    ['offline', () => Promise.reject(new TypeError('Failed to fetch'))],
  ] as const)('tells %s apart', async (problem, answer) => {
    answers('/api/site-blocking', answer)
    expect(await server.readList('a')).toEqual({ kind: 'failed', problem })
  })
})

describe('refresh', () => {
  it('posts the refresh token in the body and answers the new pair', async () => {
    expect(await server.refresh('refresh-1')).toEqual({
      kind: 'issued',
      tokens: { accessToken: 'access-2', refreshToken: 'refresh-2', expiresAt: at('10:30') },
    })
    const [request] = cybond.seen
    expect(request?.init.method).toBe('POST')
    expect(Object.fromEntries(request!.form)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: 'cybond-site-blocker',
      resource: 'https://cybond.crawfordyoung.dev/api/site-blocking',
    })
  })

  it.each([
    ['signIn', json(400, { error: 'invalid_grant' })],
    ['signIn', json(401, { error: 'invalid_client' })],
    ['plan', json(400, { error: 'invalid_grant', error_description: 'Cybond plan not active' })],
    ['server', json(400, { error: 'invalid_request' })],
    ['busy', json(429, { error: 'slow_down' })],
    ['server', json(503, { error: 'temporarily_unavailable' })],
    ['server', json(200, { access_token: 'a' })],
    [
      'server',
      json(200, { access_token: 'a', refresh_token: 'r', expires_in: 1, token_type: 'mac' }),
    ],
    ['offline', () => Promise.reject(new TypeError('Failed to fetch'))],
  ] as const)('tells %s apart', async (problem, answer) => {
    answers('/api/oauth/token', answer)
    expect(await server.refresh('r')).toEqual({ kind: 'failed', problem })
  })
})

describe('revoke', () => {
  it('posts the token in the body and says whether Cybond heard it', async () => {
    expect(await server.revoke('refresh-1')).toBe(true)
    expect(Object.fromEntries(cybond.seen[0]!.form)).toEqual({
      token: 'refresh-1',
      token_type_hint: 'refresh_token',
      client_id: 'cybond-site-blocker',
    })
    answers('/api/oauth/revoke', json(500, {}))
    expect(await server.revoke('refresh-1')).toBe(false)
    answers('/api/oauth/revoke', () => Promise.reject(new TypeError('Failed to fetch')))
    expect(await server.revoke('refresh-1')).toBe(false)
  })
})

describe('signing in', () => {
  it('asks for one code for the one scope, with a fresh challenge and state each time', async () => {
    const first = await signInRequest(EXTENSION_REDIRECT_URI)
    const second = await signInRequest(EXTENSION_REDIRECT_URI)
    const url = new URL(first.url)
    const query = Object.fromEntries(url.searchParams)
    expect(`${url.origin}${url.pathname}`).toBe('https://cybond.crawfordyoung.dev/oauth/authorize')
    expect(query).toEqual({
      response_type: 'code',
      client_id: 'cybond-site-blocker',
      redirect_uri: EXTENSION_REDIRECT_URI,
      scope: 'blocker:read',
      resource: 'https://cybond.crawfordyoung.dev/api/site-blocking',
      state: first.state,
      code_challenge: createHash('sha256').update(first.verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })
    expect(first.verifier).toMatch(/^[\w-]{43}$/)
    expect(first.state).toMatch(/^[\w-]{43}$/)
    expect(second.verifier).not.toBe(first.verifier)
    expect(second.state).not.toBe(first.state)
  })

  const ISS = 'https://cybond.crawfordyoung.dev'
  const back = (values: Record<string, string>) =>
    `${EXTENSION_REDIRECT_URI}?${new URLSearchParams(values).toString()}`

  it('trades the code that came back for the first pair', async () => {
    const request = await signInRequest(EXTENSION_REDIRECT_URI)
    const answer = back({ code: 'c1', state: request.state, iss: ISS })
    expect(await server.exchange(request, answer)).toMatchObject({ kind: 'issued' })
    expect(Object.fromEntries(cybond.seen[0]!.form)).toEqual({
      grant_type: 'authorization_code',
      code: 'c1',
      code_verifier: request.verifier,
      redirect_uri: EXTENSION_REDIRECT_URI,
      client_id: 'cybond-site-blocker',
      resource: 'https://cybond.crawfordyoung.dev/api/site-blocking',
    })
  })

  it.each([
    ['another state', { code: 'c1', state: 'other', iss: ISS }],
    ['no state', { code: 'c1', iss: ISS }],
    ['another issuer', { code: 'c1', iss: 'https://other.example' }],
    ['no code', { iss: ISS }],
    ['a refusal', { error: 'access_denied', iss: ISS }],
  ] as [string, Record<string, string>][])('sends no code on for %s', async (name, values) => {
    const request = await signInRequest(EXTENSION_REDIRECT_URI)
    const answer = name.includes('state') ? values : { ...values, state: request.state }
    expect(await server.exchange(request, back(answer))).toBeNull()
    expect(cybond.seen).toEqual([])
  })
})
