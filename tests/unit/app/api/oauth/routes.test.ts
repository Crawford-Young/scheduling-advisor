import { describe, expect, it, vi } from 'vitest'

// The route files are thin: each method hands the request to its endpoint
// handler, and OPTIONS answers 405 so Next never auto-answers a preflight with
// 204 (design §10: no CORS on the token, revoke and register endpoints).
const handlers = vi.hoisted(() => ({
  handleToken: vi.fn(),
  handleRevoke: vi.fn(),
  handleRegister: vi.fn(),
}))

vi.mock('@/server/oauth/token-endpoint', () => ({ handleToken: handlers.handleToken }))
vi.mock('@/server/oauth/revoke-endpoint', () => ({ handleRevoke: handlers.handleRevoke }))
vi.mock('@/server/oauth/register-endpoint', () => ({ handleRegister: handlers.handleRegister }))

const HTTP_OK = 200
const HTTP_METHOD_NOT_ALLOWED = 405

const routes = [
  ['token', await import('@/app/api/oauth/token/route'), handlers.handleToken],
  ['revoke', await import('@/app/api/oauth/revoke/route'), handlers.handleRevoke],
  ['register', await import('@/app/api/oauth/register/route'), handlers.handleRegister],
] as const

describe.each(routes)('/api/oauth/%s route', (name, route, handler) => {
  it('hands POST to its endpoint handler and returns its answer', async () => {
    const answer = new Response('{}', { status: HTTP_OK })
    handler.mockResolvedValueOnce(answer)
    const request = new Request(`https://cybond.test/api/oauth/${name}`, { method: 'POST' })
    await expect(route.POST(request)).resolves.toBe(answer)
    expect(handler).toHaveBeenCalledWith(request)
  })

  it('answers OPTIONS with 405 and Allow: POST', () => {
    const response = route.OPTIONS()
    expect(response.status).toBe(HTTP_METHOD_NOT_ALLOWED)
    expect(response.headers.get('Allow')).toBe('POST')
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })

  it('exports POST and OPTIONS only', () => {
    expect(Object.keys(route).sort()).toEqual(['OPTIONS', 'POST'])
  })
})
