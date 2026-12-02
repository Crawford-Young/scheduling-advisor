import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { CLIENT_ERROR_BODY_MAX_BYTES } from '@/lib/schemas/client-error'

const { mockAuth, mockRatelimit, mockReportError } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRatelimit: { limit: vi.fn() },
  mockReportError: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/redis', () => ({ ratelimit: mockRatelimit }))
vi.mock('@/lib/report-error', () => ({ reportError: mockReportError }))

const { POST } = await import('@/app/api/client-errors/route')

const report = { kind: 'error', message: 'boom', page: '/calendar' }

function request(body: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest('http://localhost/api/client-errors', {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

describe('POST /api/client-errors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth.mockResolvedValue(null)
    mockRatelimit.limit.mockResolvedValue({ success: true })
  })

  it('logs a valid report through reportError and returns 204', async () => {
    const res = await POST(request(JSON.stringify(report)))
    expect(res.status).toBe(204)
    expect(mockReportError).toHaveBeenCalledTimes(1)
    const logged = mockReportError.mock.calls[0]?.[0] as Error
    expect(logged).toBeInstanceOf(Error)
    expect(logged.name).toBe('BrowserError')
    expect(logged.message).toBe('boom')
    expect(logged.stack).toBe('BrowserError [error] on /calendar: boom')
  })

  it('puts the source location in the header and keeps the browser stack below it', async () => {
    const full = {
      ...report,
      source: 'https://x/a.js',
      line: 4,
      column: 7,
      stack: 'at f (a.js:4:7)',
    }
    await POST(request(JSON.stringify(full)))
    const logged = mockReportError.mock.calls[0]?.[0] as Error
    expect(logged.stack).toBe(
      'BrowserError [error] on /calendar (https://x/a.js:4:7): boom\nat f (a.js:4:7)',
    )
  })

  it('writes 0 for a missing line or column', async () => {
    await POST(request(JSON.stringify({ ...report, source: 'https://x/a.js' })))
    const logged = mockReportError.mock.calls[0]?.[0] as Error
    expect(logged.stack).toContain('(https://x/a.js:0:0)')
  })

  it('rate-limits a signed-out caller by the first forwarded IP', async () => {
    await POST(request(JSON.stringify(report), { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }))
    expect(mockRatelimit.limit).toHaveBeenCalledWith('client-errors:ip:203.0.113.9')
  })

  it('falls back to a shared bucket when no IP is forwarded', async () => {
    await POST(request(JSON.stringify(report)))
    expect(mockRatelimit.limit).toHaveBeenCalledWith('client-errors:ip:unknown')
  })

  it('rate-limits a signed-in caller by user id', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'user-1' } })
    await POST(request(JSON.stringify(report), { 'x-forwarded-for': '203.0.113.9' }))
    expect(mockRatelimit.limit).toHaveBeenCalledWith('client-errors:user:user-1')
  })

  it('returns 429 and logs nothing when rate-limited', async () => {
    mockRatelimit.limit.mockResolvedValue({ success: false })
    const res = await POST(request(JSON.stringify(report)))
    expect(res.status).toBe(429)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('returns 413 on a declared length over the cap, before touching auth or the limiter', async () => {
    // Fetch treats content-length as a forbidden request header, so a real
    // Request drops it; a stub carries the header the server would see.
    const text = vi.fn()
    const stub = {
      headers: new Headers({ 'content-length': String(CLIENT_ERROR_BODY_MAX_BYTES + 1) }),
      text,
    } as unknown as NextRequest
    const res = await POST(stub)
    expect(text).not.toHaveBeenCalled()
    expect(res.status).toBe(413)
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockRatelimit.limit).not.toHaveBeenCalled()
  })

  it('returns 413 on an actual body over the cap', async () => {
    const res = await POST(request('x'.repeat(CLIENT_ERROR_BODY_MAX_BYTES + 1)))
    expect(res.status).toBe(413)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('returns 400 on malformed JSON', async () => {
    const res = await POST(request('{not json'))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Invalid JSON' })
  })

  it('returns 400 with field errors on an invalid report', async () => {
    const res = await POST(request(JSON.stringify({ ...report, kind: 'warning' })))
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { fieldErrors: Record<string, unknown> } }
    expect(body.error.fieldErrors).toHaveProperty('kind')
    expect(mockReportError).not.toHaveBeenCalled()
  })
})
