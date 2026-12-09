import { describe, expect, it, vi } from 'vitest'

// The /api/mcp route file is thin: POST hands the request to handleMcp, and
// OPTIONS answers 405 so Next never auto-answers a preflight with 204 (design
// §10: no CORS, no browser clients). GET and DELETE are not exported, so Next
// answers them 405 (stateless: there is no session stream to open or end).
const handleMcp = vi.hoisted(() => vi.fn())

vi.mock('@/server/mcp/endpoint', () => ({ handleMcp }))

const HTTP_OK = 200
const HTTP_METHOD_NOT_ALLOWED = 405
const MAX_DURATION_SECONDS = 30

const route = await import('@/app/api/mcp/route')

describe('/api/mcp route', () => {
  it('hands POST to handleMcp and returns its answer', async () => {
    const answer = new Response('{}', { status: HTTP_OK })
    handleMcp.mockResolvedValueOnce(answer)
    const request = new Request('https://cybond.test/api/mcp', { method: 'POST' })
    await expect(route.POST(request)).resolves.toBe(answer)
    expect(handleMcp).toHaveBeenCalledWith(request)
  })

  it('answers OPTIONS with 405 and Allow: POST, with no CORS headers', () => {
    const response = route.OPTIONS()
    expect(response.status).toBe(HTTP_METHOD_NOT_ALLOWED)
    expect(response.headers.get('Allow')).toBe('POST')
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })

  it('caps a request at 30 seconds (maxDuration), so a stuck call cannot hold a function', () => {
    expect(route.maxDuration).toBe(MAX_DURATION_SECONDS)
  })

  it('exports POST, OPTIONS and the duration cap only', () => {
    expect(Object.keys(route).sort()).toEqual(['OPTIONS', 'POST', 'maxDuration'])
  })
})
