import { describe, expect, it, onTestFinished, vi } from 'vitest'

// The /api/mcp route file is thin: POST hands the request to handleMcp, and
// OPTIONS answers 405 so Next never auto-answers a preflight with 204 (design
// §10: no CORS, no browser clients). GET and DELETE are not exported, so Next
// answers them 405 (stateless: there is no session stream to open or end).
// The route is also where a schedule read's Google sync is wired in (#412):
// the MCP files never load it, so their import boundary stays as it is.
const handleMcp = vi.hoisted(() => vi.fn())
const syncAfterRead = vi.hoisted(() => vi.fn())

vi.mock('@/server/mcp/endpoint', () => ({ handleMcp }))
vi.mock('@/server/google-import/on-read', () => ({ syncAfterRead }))

const HTTP_OK = 200
const HTTP_METHOD_NOT_ALLOWED = 405
const MAX_DURATION_SECONDS = 30

const route = await import('@/app/api/mcp/route')

describe('/api/mcp route', () => {
  it('hands POST to handleMcp, with the on-read sync for schedule reads, and returns its answer', async () => {
    const answer = new Response('{}', { status: HTTP_OK })
    handleMcp.mockResolvedValueOnce(answer)
    const request = new Request('https://cybond.test/api/mcp', { method: 'POST' })
    await expect(route.POST(request)).resolves.toBe(answer)
    expect(handleMcp).toHaveBeenCalledExactlyOnceWith(request, {
      onScheduleRead: expect.any(Function),
    })
    expect(syncAfterRead).not.toHaveBeenCalled()
  })

  // #407 review: the function dies at maxDuration counted from the request's
  // start, so a schedule read's sync takes the request's start, measured before
  // the request is handled, and this route's maxDuration as its lifetime.
  it("passes a schedule read's sync this request's start and maxDuration", async () => {
    const REQUEST_START = new Date('2027-01-05T12:00:00Z')
    const HANDLED_AFTER_MS = 4_000
    vi.useFakeTimers({ now: REQUEST_START })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    handleMcp.mockImplementationOnce(
      async (_req: Request, hooks: { onScheduleRead: (userId: string) => void }) => {
        vi.advanceTimersByTime(HANDLED_AFTER_MS)
        hooks.onScheduleRead('user-1')
        return new Response('{}', { status: HTTP_OK })
      },
    )
    await route.POST(new Request('https://cybond.test/api/mcp', { method: 'POST' }))
    expect(syncAfterRead).toHaveBeenCalledExactlyOnceWith('user-1', {
      startedMs: REQUEST_START.getTime(),
      maxDurationS: MAX_DURATION_SECONDS,
    })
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
