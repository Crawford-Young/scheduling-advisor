// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/env', () => ({ env: { TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64') } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
const isGoogleAccountHeld = vi.hoisted(() => vi.fn())
vi.mock('./store', () => ({ isGoogleAccountHeld }))

import { logger } from '@/lib/logger'
import { encryptToken } from '@/lib/token-crypto'
import { returnGrant, revokeAtGoogle } from './google-revoke'

const TOKEN = 'a-live-token'
const send = vi.fn()
const refused = { providerAccountId: 'google-1', token: TOKEN }
const logged = (): string => JSON.stringify(vi.mocked(logger.error).mock.calls)

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', send)
  send.mockResolvedValue({ ok: true, status: 200 })
  isGoogleAccountHeld.mockResolvedValue(false)
})

/** The one request sent, in either shape fetch takes it. */
async function sent(): Promise<{ url: string; method: string; body: string }> {
  expect(send).toHaveBeenCalledOnce()
  const [input, init] = send.mock.lastCall! as [string | Request, RequestInit?]
  const request = new Request(input, init)
  return { url: request.url, method: request.method, body: await request.text() }
}

describe('revokeAtGoogle', () => {
  it.each([
    ['as stored', () => encryptToken(TOKEN)],
    ['in the clear', () => TOKEN],
  ])('sends a token given %s in the POST body, never the address', async (_case, token) => {
    expect(await revokeAtGoogle('user-1', token())).toBe(true)
    expect(await sent()).toEqual({
      url: 'https://oauth2.googleapis.com/revoke',
      method: 'POST',
      body: `token=${TOKEN}`,
    })
  })

  it('is false, and logs the status alone, when Google refuses', async () => {
    send.mockResolvedValue({ ok: false, status: 503 })
    expect(await revokeAtGoogle('user-1', TOKEN)).toBe(false)
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { status: 503, userId: 'user-1' },
      'Google refused a token revoke',
    )
  })

  it('is false, never thrown, when Google does not answer or the token cannot be read', async () => {
    send.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'))
    expect(await revokeAtGoogle('user-1', TOKEN)).toBe(false)
    expect(await revokeAtGoogle('user-1', 'v1:AAAA:AAAA:AAAA')).toBe(false)
    expect(send).toHaveBeenCalledOnce()
    expect(logged()).not.toMatch(/a-live-token|AAAA/)
  })
})

describe('returnGrant', () => {
  it('revokes a refused grant when nobody holds that Google account', async () => {
    await returnGrant('user-1', refused)
    expect(isGoogleAccountHeld).toHaveBeenCalledExactlyOnceWith('google-1')
    expect((await sent()).body).toBe(`token=${TOKEN}`)
  })

  it('leaves it when anyone does', async () => {
    isGoogleAccountHeld.mockResolvedValue(true)
    await returnGrant('user-1', refused)
    expect(send).not.toHaveBeenCalled()
  })

  it('leaves it when that cannot be told, and never throws', async () => {
    isGoogleAccountHeld.mockRejectedValue(new Error('down'))
    await expect(returnGrant('user-1', refused)).resolves.toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledOnce()
    expect(logged()).not.toContain(TOKEN)
  })

  it('never throws when the revoke fails', async () => {
    send.mockRejectedValue(new Error('network'))
    await expect(returnGrant('user-1', refused)).resolves.toBeUndefined()
  })
})
