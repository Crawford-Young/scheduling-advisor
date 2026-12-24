// @vitest-environment node
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { error } = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error } }))
vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))

import { encryptToken } from '@/lib/token-crypto'
import { readGoogleToken, revokeGoogleGrant } from '@/server/google-revoke'
import { GOOGLE_REVOKE_URL } from '@/server/services/impl/google-api-root'
import { server } from '../../tests/mocks/server'

const USER = 'user-1'
const TOKEN = '1//refresh+token/plain='

/** Google's answer to every revoke of this test; returns the requests it got. */
function googleAnswers(answer: () => Response | Promise<Response>): Request[] {
  const seen: Request[] = []
  server.use(
    http.post(GOOGLE_REVOKE_URL, ({ request }) => {
      seen.push(request.clone())
      return answer()
    }),
  )
  return seen
}

const revoke = (): Promise<boolean> => revokeGoogleGrant(USER, TOKEN)

beforeEach(() => error.mockReset())
afterEach(() => vi.restoreAllMocks())

describe('revokeGoogleGrant', () => {
  it('posts the token in the body, never in the address', async () => {
    const seen = googleAnswers(() => HttpResponse.json({}))
    await expect(revoke()).resolves.toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(GOOGLE_REVOKE_URL)
    expect(seen[0]!.headers.get('content-type')).toContain('application/x-www-form-urlencoded')
    expect([...new URLSearchParams(await seen[0]!.text())]).toEqual([['token', TOKEN]])
    expect(error).not.toHaveBeenCalled()
  })

  it('is true for a token Google no longer knows, so a second run is no failure', async () => {
    googleAnswers(() =>
      HttpResponse.json(
        { error: 'invalid_token', error_description: 'Token expired or revoked' },
        { status: 400 },
      ),
    )
    await expect(revoke()).resolves.toBe(true)
    expect(error).not.toHaveBeenCalled()
  })

  it.each([
    ['another refusal', 400, JSON.stringify({ error: 'invalid_request' })],
    ['a 400 that is not JSON', 400, '<html>invalid_token</html>'],
    ['a 400 with no object in it', 400, 'null'],
    ['invalid_token under another status', 401, JSON.stringify({ error: 'invalid_token' })],
    ['an outage', 503, ''],
  ])('is false for %s, and logs the status alone', async (_, status, body) => {
    googleAnswers(() => new HttpResponse(body, { status }))
    await expect(revoke()).resolves.toBe(false)
    expect(error).toHaveBeenCalledExactlyOnceWith(
      { event: 'google_revoke_failed', userId: USER, status },
      expect.any(String),
    )
  })

  it('is false when Google cannot be reached, and logs the class name alone', async () => {
    googleAnswers(() => HttpResponse.error())
    await expect(revoke()).resolves.toBe(false)
    expect(error).toHaveBeenCalledExactlyOnceWith(
      { event: 'google_revoke_failed', userId: USER, errorName: 'TypeError' },
      expect.any(String),
    )
  })

  it('gives up after the time its caller set', async () => {
    const stop = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(stop.signal)
    googleAnswers(() => {
      stop.abort(new DOMException('The operation timed out', 'TimeoutError'))
      return new Promise<Response>(() => undefined)
    })
    await expect(revokeGoogleGrant(USER, TOKEN, { timeoutMs: 1234 })).resolves.toBe(false)
    expect(timeout).toHaveBeenCalledExactlyOnceWith(1234)
    expect(error.mock.calls[0]![0]).toMatchObject({ errorName: 'TimeoutError' })
  })

  it('sets no limit of its own', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    googleAnswers(() => HttpResponse.json({}))
    await revoke()
    expect(timeout).not.toHaveBeenCalled()
  })

  it('never logs the token', async () => {
    googleAnswers(() => HttpResponse.json({ error: TOKEN }, { status: 400 }))
    await revoke()
    expect(JSON.stringify(error.mock.calls)).not.toContain(TOKEN)
  })
})

describe('readGoogleToken', () => {
  it('decrypts a stored token', () => {
    expect(readGoogleToken(USER, encryptToken(TOKEN))).toBe(TOKEN)
    expect(error).not.toHaveBeenCalled()
  })

  it('answers null for one that cannot be decrypted, and logs the class name alone', () => {
    expect(readGoogleToken(USER, 'v1:AAAA:AAAA:AAAA')).toBeNull()
    expect(error).toHaveBeenCalledExactlyOnceWith(
      { event: 'google_revoke_failed', userId: USER, errorName: 'TokenDecryptError' },
      expect.any(String),
    )
  })
})
