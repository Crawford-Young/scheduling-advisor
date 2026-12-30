import { API_BASE_URL } from '@/config'
import type { FetchLike } from '@/api/transport'

import {
  authorizeUrl,
  createOAuthClient,
  ISSUER,
  parseCallback,
  REDIRECT_URI,
  REVOKE_URL,
  TOKEN_URL,
} from './oauth'
import { reply } from './testing'

const NOW = Date.parse('2027-01-05T18:00:00.000Z')
const GRANT = {
  access_token: 'secret-access',
  token_type: 'Bearer',
  expires_in: 1800,
  refresh_token: 'secret-refresh',
  scope: 'app:use',
}

function setup(answer: () => Promise<ReturnType<typeof reply>>) {
  const fetch = jest.fn<ReturnType<FetchLike>, Parameters<FetchLike>>(answer)
  return { fetch, oauth: createOAuthClient({ fetch, now: () => NOW }) }
}

const bodyOf = (init: { readonly body?: string }) =>
  Object.fromEntries(new URLSearchParams(init.body))

it('uses the addresses of the published server', () => {
  expect(ISSUER).toBe('https://cybond.crawfordyoung.dev')
  expect(TOKEN_URL).toBe('https://cybond.crawfordyoung.dev/api/oauth/token')
  expect(REVOKE_URL).toBe('https://cybond.crawfordyoung.dev/api/oauth/revoke')
  expect(REDIRECT_URI).toBe('dev.crawfordyoung.cybond:/oauth/callback')
  expect(API_BASE_URL).toBe(`${ISSUER}/api/v1`)
})

it('asks for sign-in with the challenge and state, and nothing secret', () => {
  const url = new URL(authorizeUrl({ state: 'st', challenge: 'ch' }))
  expect(url.origin + url.pathname).toBe('https://cybond.crawfordyoung.dev/oauth/authorize')
  expect([...url.searchParams]).toEqual([
    ['response_type', 'code'],
    ['client_id', 'cybond-phone-app'],
    ['redirect_uri', 'dev.crawfordyoung.cybond:/oauth/callback'],
    ['scope', 'app:use'],
    ['resource', 'https://cybond.crawfordyoung.dev/api/v1'],
    ['state', 'st'],
    ['code_challenge', 'ch'],
    ['code_challenge_method', 'S256'],
  ])
})

describe('the callback', () => {
  const iss = encodeURIComponent(ISSUER)

  it('reads a code', () => {
    expect(parseCallback(`${REDIRECT_URI}?code=c%2B1&state=s+1&iss=${iss}#frag`)).toEqual({
      state: 's 1',
      iss: ISSUER,
      code: 'c+1',
      error: null,
    })
  })

  it('reads an error, and ignores a parameter it does not know', () => {
    expect(parseCallback(`${REDIRECT_URI}?error=access_denied&state=s&iss=${iss}&x`)).toEqual({
      state: 's',
      iss: ISSUER,
      code: null,
      error: 'access_denied',
    })
  })

  it.each([
    ['another address', `https://example.com/oauth/callback?code=c&state=s&iss=${iss}`],
    ['a longer path', `${REDIRECT_URI}s?code=c&state=s&iss=${iss}`],
    ['a repeated parameter', `${REDIRECT_URI}?code=c&code=d&state=s&iss=${iss}`],
    ['a repeated state', `${REDIRECT_URI}?code=c&state=s&state=s&iss=${iss}`],
    ['a repeated name in disguise', `${REDIRECT_URI}?state=s&st%61te=t`],
    ['broken escapes', `${REDIRECT_URI}?code=%E0%A4%A&state=s`],
  ])('refuses %s', (_, url) => {
    expect(parseCallback(url)).toBeNull()
  })

  it('reads one without parameters as empty', () => {
    const nothing = { state: null, iss: null, code: null, error: null }
    expect(parseCallback(REDIRECT_URI)).toEqual(nothing)
    expect(parseCallback(`${REDIRECT_URI}?code=&state=`)).toEqual(nothing)
  })
})

describe('the requests', () => {
  it('trades a code for tokens, in the body only', async () => {
    const { fetch, oauth } = setup(async () => reply(200, GRANT))
    expect(await oauth.exchangeCode({ code: 'c&1', verifier: 'v' })).toEqual({
      ok: true,
      tokens: {
        accessToken: 'secret-access',
        refreshToken: 'secret-refresh',
        expiresAt: NOW + 1_800_000,
      },
    })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(TOKEN_URL)
    expect(init.method).toBe('POST')
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded')
    expect(bodyOf(init)).toEqual({
      grant_type: 'authorization_code',
      client_id: 'cybond-phone-app',
      code: 'c&1',
      code_verifier: 'v',
      redirect_uri: 'dev.crawfordyoung.cybond:/oauth/callback',
    })
  })

  it('refreshes', async () => {
    const { fetch, oauth } = setup(async () => reply(200, GRANT))
    expect(await oauth.refresh('old')).toMatchObject({ ok: true })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(TOKEN_URL)
    expect(bodyOf(init)).toEqual({
      grant_type: 'refresh_token',
      client_id: 'cybond-phone-app',
      refresh_token: 'old',
    })
  })

  it('revokes, and says whether the server did', async () => {
    const { fetch, oauth } = setup(async () => reply(200))
    expect(await oauth.revoke('old')).toBe(true)
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(REVOKE_URL)
    expect(bodyOf(init)).toEqual({ token: 'old', client_id: 'cybond-phone-app' })

    expect(await setup(async () => reply(503)).oauth.revoke('old')).toBe(false)
    expect(await setup(() => Promise.reject(new Error('no'))).oauth.revoke('old')).toBe(false)
  })
})

describe('failures', () => {
  it.each([
    [400, { error: 'invalid_grant' }, {}, { kind: 'invalid_grant' }],
    [400, { error: 'invalid_request' }, {}, { kind: 'unexpected' }],
    [500, { error: 'invalid_grant' }, {}, { kind: 'busy' }],
    [429, { error: 'slow_down' }, { 'Retry-After': '60' }, { kind: 'busy', retryAfterSec: 60 }],
    [503, '<html>', {}, { kind: 'busy' }],
    [400, '<html>', {}, { kind: 'unexpected' }],
    [403, { error: 'invalid_grant' }, {}, { kind: 'unexpected' }],
    [200, '<html>', {}, { kind: 'unexpected' }],
    [200, { ...GRANT, refresh_token: '' }, {}, { kind: 'unexpected' }],
    [200, { ...GRANT, expires_in: 0 }, {}, { kind: 'unexpected' }],
  ])('reads a %i %j', async (status, body, headers, error) => {
    const { oauth } = setup(async () => reply(status, body, headers))
    expect(await oauth.refresh('old')).toEqual({ ok: false, error })
  })

  it('is offline without a network, and repeats nothing secret', async () => {
    const { oauth } = setup(() => Promise.reject(new Error('sent secret-refresh')))
    expect(await oauth.refresh('secret-refresh')).toEqual({ ok: false, error: { kind: 'offline' } })
  })

  it.each([
    ['refresh', 15_000],
    ['revoke', 5_000],
  ] as const)('gives up on a %s after %i ms', async (call, limit) => {
    jest.useFakeTimers()
    const fetch: FetchLike = (_, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Aborted')))
      })
    const settled = jest.fn()
    const done = createOAuthClient({ fetch })[call]('old').then(settled)
    await jest.advanceTimersByTimeAsync(limit - 1)
    expect(settled).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    await done
    expect(settled).toHaveBeenCalledWith(
      call === 'revoke' ? false : { ok: false, error: { kind: 'offline' } },
    )
    jest.useRealTimers()
  })
})
