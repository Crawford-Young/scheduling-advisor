import { beforeEach, describe, expect, it, vi } from 'vitest'

// cybond-specs#37, design note §2.3: GET /oauth/authorize is a thin wire over
// handleAuthorize (tested in src/server/oauth/authorize.test.ts). This pins the
// wiring: the request URL, the auth() user (never a request parameter), the
// fail-closed limiter, the CIMD-ready client seam and the AUTH_SECRET key.

const SECRET = 'a-test-secret-that-is-at-least-32-characters'
const NOW_MS = 1_765_000_000_500

const { mockHandle, mockAuth } = vi.hoisted(() => ({
  mockHandle: vi.fn(),
  mockAuth: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/env', () => ({ env: { AUTH_SECRET: SECRET } }))
vi.mock('@/server/oauth/authorize', () => ({ handleAuthorize: mockHandle }))
vi.mock('@/server/oauth/authorize-seams', () => ({
  resolveAuthorizeClient: vi.fn(),
  limitAuthorize: vi.fn(),
  limitAuthorizePage: vi.fn(),
}))

const routeModule = await import('@/app/oauth/authorize/route')
const { GET } = routeModule
const { limitAuthorize, limitAuthorizePage, resolveAuthorizeClient } =
  await import('@/server/oauth/authorize-seams')
const { consentKey } = await import('@/server/oauth/consent-cookie')
type Deps = import('@/server/oauth/authorize').AuthorizeDeps

const URL_IN = 'https://cybond.crawfordyoung.dev/oauth/authorize?client_id=dcr_abc&state=s'

async function callGet(): Promise<{ readonly response: Response; readonly deps: Deps }> {
  const response = await GET(new Request(URL_IN))
  const [url, deps] = mockHandle.mock.lastCall as [URL, Deps]
  expect(url).toBeInstanceOf(URL)
  expect(url.href).toBe(URL_IN)
  return { response, deps }
}

describe('GET /oauth/authorize', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockHandle.mockResolvedValue(new Response(null, { status: 303 }))
  })

  it('answers whatever handleAuthorize answers for the request URL', async () => {
    const answer = new Response('page', { status: 400 })
    mockHandle.mockResolvedValue(answer)
    const { response } = await callGet()
    expect(response).toBe(answer)
    expect(mockHandle).toHaveBeenCalledOnce()
  })

  it('resolves clients through the CIMD-ready seam', async () => {
    const { deps } = await callGet()
    vi.mocked(resolveAuthorizeClient).mockResolvedValue(null)
    await expect(deps.resolveClient('dcr_abc')).resolves.toBeNull()
    expect(resolveAuthorizeClient).toHaveBeenCalledWith('dcr_abc', 'unknown')
  })

  it("passes the caller's IP from the client-ip helper to the client seam", async () => {
    await GET(
      new Request(URL_IN, { headers: { 'x-forwarded-for': '10.0.0.1, 203.0.113.9, 35.191.0.1' } }),
    )
    const [, deps] = mockHandle.mock.lastCall as [URL, Deps]
    await deps.resolveClient('https://client.example/meta.json')
    expect(resolveAuthorizeClient).toHaveBeenCalledWith(
      'https://client.example/meta.json',
      '203.0.113.9',
    )
  })

  // Never per user: a cross-site page could navigate a signed-in person here
  // until their consent bucket ran dry. The consent POST spends that one.
  it("limits the page on the caller's IP through the fail-closed seam, never per user", async () => {
    await GET(
      new Request(URL_IN, { headers: { 'x-forwarded-for': '10.0.0.1, 203.0.113.9, 35.191.0.1' } }),
    )
    const [, deps] = mockHandle.mock.lastCall as [URL, Deps]
    vi.mocked(limitAuthorizePage).mockResolvedValue('limited')
    await expect(deps.rateLimit()).resolves.toBe('limited')
    expect(limitAuthorizePage).toHaveBeenCalledWith('203.0.113.9')
    expect(limitAuthorize).not.toHaveBeenCalled()
  })

  it('signs the consent cookie with the key derived from AUTH_SECRET', async () => {
    const { deps } = await callGet()
    expect(deps.consentKey.equals(consentKey(SECRET))).toBe(true)
  })

  it('takes the user from auth(), and null when signed out', async () => {
    const { deps } = await callGet()
    mockAuth.mockResolvedValueOnce({ user: { id: 'user-1' } })
    await expect(deps.sessionUserId()).resolves.toBe('user-1')
    mockAuth.mockResolvedValueOnce(null)
    await expect(deps.sessionUserId()).resolves.toBeNull()
    mockAuth.mockResolvedValueOnce({ user: {} })
    await expect(deps.sessionUserId()).resolves.toBeNull()
  })

  it('reads the clock in whole seconds', async () => {
    const { deps } = await callGet()
    vi.spyOn(Date, 'now').mockReturnValue(NOW_MS)
    expect(deps.nowSeconds()).toBe(Math.floor(NOW_MS / 1000))
    vi.mocked(Date.now).mockRestore()
  })

  // Next answers 405 for any method a route file does not export.
  it('exports GET alone, so every other method is refused', () => {
    expect(Object.keys(routeModule).sort()).toEqual(['GET'])
  })
})
