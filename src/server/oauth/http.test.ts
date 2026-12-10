// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  OAUTH_BODY_MAX_BYTES,
  hasContentType,
  hasQuery,
  limitResponse,
  methodNotAllowed,
  oauthError,
  readCappedText,
  singleValuedParams,
} from './http'

// The HTTP plumbing every OAuth endpoint shares (design §2.4, §10).

function post(body: BodyInit | null, url = 'https://x.test/api/oauth/token', headers = {}) {
  return new Request(url, { method: 'POST', body, headers })
}

function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

describe('oauthError', () => {
  it('answers RFC 6749 error JSON, 400 by default, never cached', async () => {
    const res = oauthError('invalid_grant')
    expect(res.status).toBe(400)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('pragma')).toBe('no-cache')
    expect(await res.json()).toEqual({ error: 'invalid_grant' })
  })

  it('carries a status and a description when given', async () => {
    const res = oauthError('invalid_request', 413, 'Body too large')
    expect(res.status).toBe(413)
    expect(await res.json()).toEqual({
      error: 'invalid_request',
      error_description: 'Body too large',
    })
  })
})

describe('limitResponse', () => {
  it('answers 429 slow_down with Retry-After when limited', async () => {
    const res = limitResponse('limited')
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
    expect(await res.json()).toEqual({ error: 'slow_down' })
  })

  it('answers 503 temporarily_unavailable when the limiter is down', async () => {
    const res = limitResponse('unavailable')
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('60')
    expect(await res.json()).toEqual({ error: 'temporarily_unavailable' })
  })
})

describe('methodNotAllowed', () => {
  it('answers 405 with the allowed methods', () => {
    const res = methodNotAllowed('POST')
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('POST')
  })
})

describe('hasQuery', () => {
  it('is true for any query string, even an empty one', () => {
    expect(hasQuery(post(null, 'https://x.test/api/oauth/token?code=abc'))).toBe(true)
    expect(hasQuery(post(null, 'https://x.test/api/oauth/token?'))).toBe(true)
    expect(hasQuery(post(null))).toBe(false)
  })
})

describe('hasContentType', () => {
  const FORM = 'application/x-www-form-urlencoded'
  it.each([
    [FORM, true],
    [`${FORM}; charset=UTF-8`, true],
    ['Application/X-WWW-Form-Urlencoded', true],
    [`${FORM}x`, false],
    ['application/json', false],
    ['multipart/form-data; boundary=x', false],
  ])('%s → %s', (type, expected) => {
    expect(hasContentType(post('a=b', undefined, { 'content-type': type }), FORM)).toBe(expected)
  })

  it('is false with no content type', () => {
    expect(hasContentType(new Request('https://x.test', { method: 'POST' }), FORM)).toBe(false)
  })
})

describe('readCappedText (large bodies, §11)', () => {
  it('reads a body within the cap', async () => {
    expect(await readCappedText(post('a=b'), OAUTH_BODY_MAX_BYTES)).toBe('a=b')
  })

  it('reads an absent body as empty', async () => {
    expect(await readCappedText(post(null), OAUTH_BODY_MAX_BYTES)).toBe('')
  })

  it('reads exactly the cap', async () => {
    const body = 'a'.repeat(OAUTH_BODY_MAX_BYTES)
    expect(await readCappedText(post(body), OAUTH_BODY_MAX_BYTES)).toBe(body)
  })

  it('refuses a declared Content-Length over the cap without reading', async () => {
    const req = post('a=b', undefined, { 'content-length': String(OAUTH_BODY_MAX_BYTES + 1) })
    expect(await readCappedText(req, OAUTH_BODY_MAX_BYTES)).toBeNull()
    expect(req.bodyUsed).toBe(false)
  })

  it('refuses a streamed body that grows past the cap, counting bytes not characters', async () => {
    const half = 'é'.repeat(OAUTH_BODY_MAX_BYTES / 4)
    const req = new Request('https://x.test', {
      method: 'POST',
      body: streamOf([half, half, 'é']),
      duplex: 'half',
    } as RequestInit)
    expect(await readCappedText(req, OAUTH_BODY_MAX_BYTES)).toBeNull()
  })

  it('joins a body that arrives in chunks', async () => {
    const req = new Request('https://x.test', {
      method: 'POST',
      body: streamOf(['grant_type=', 'refresh_token']),
      duplex: 'half',
    } as RequestInit)
    expect(await readCappedText(req, OAUTH_BODY_MAX_BYTES)).toBe('grant_type=refresh_token')
  })
})

describe('singleValuedParams', () => {
  it('maps each parameter to its value', () => {
    expect(singleValuedParams('grant_type=authorization_code&code=a%2Bb')).toEqual(
      new Map([
        ['grant_type', 'authorization_code'],
        ['code', 'a+b'],
      ]),
    )
  })

  it('treats an empty value as omitted (RFC 6749 §3.1)', () => {
    expect(singleValuedParams('scope=&code=x')).toEqual(new Map([['code', 'x']]))
  })

  it('refuses a parameter sent twice (RFC 6749 §3.2)', () => {
    expect(singleValuedParams('code=a&code=b')).toBeNull()
    expect(singleValuedParams('code=&code=b')).toBeNull()
  })
})
