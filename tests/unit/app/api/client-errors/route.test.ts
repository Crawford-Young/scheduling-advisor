import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { CLIENT_ERROR_BODY_MAX_BYTES } from '@/lib/schemas/client-error'

const { mockRatelimit, mockReportError } = vi.hoisted(() => ({
  mockRatelimit: { limit: vi.fn() },
  mockReportError: vi.fn(),
}))

vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn() },
  clientErrorsRatelimit: mockRatelimit,
}))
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

/**
 * The route must log TEXT: Next's server reprints a logged Error from its name,
 * message and parseable frames only, which drops the header and gutter lines.
 */
function loggedStack(): string | undefined {
  const logged: unknown = mockReportError.mock.calls[0]?.[0]
  return typeof logged === 'string' ? logged : undefined
}

describe('POST /api/client-errors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRatelimit.limit.mockResolvedValue({ success: true })
  })

  it('logs a valid report through reportError and returns 204', async () => {
    const res = await POST(request(JSON.stringify(report)))
    expect(res.status).toBe(204)
    expect(mockReportError).toHaveBeenCalledExactlyOnceWith(
      'BrowserError [error] on /calendar: boom',
    )
  })

  it('puts the source location in the header and prefixes each browser frame', async () => {
    const full = {
      ...report,
      source: 'https://x/a.js',
      line: 4,
      column: 7,
      stack: 'Error: boom\n    at f (a.js:4:7)',
    }
    await POST(request(JSON.stringify(full)))
    expect(loggedStack()).toBe(
      'BrowserError [error] on /calendar (https://x/a.js:4:7): boom\n' +
        '    | Error: boom\n' +
        '    |     at f (a.js:4:7)',
    )
  })

  it("puts a boundary report's kind and Next digest in the header", async () => {
    await POST(request(JSON.stringify({ ...report, kind: 'boundary', digest: '1234567890' })))
    expect(loggedStack()).toBe('BrowserError [boundary] on /calendar [digest 1234567890]: boom')
  })

  it.each([
    ['a newline', '\n'],
    ['a carriage return', '\r'],
    ['U+2028 LINE SEPARATOR', String.fromCharCode(0x2028)],
    ['U+2029 PARAGRAPH SEPARATOR', String.fromCharCode(0x2029)],
    ['U+202E RIGHT-TO-LEFT OVERRIDE', String.fromCharCode(0x202e)],
    ['U+2066 LEFT-TO-RIGHT ISOLATE', String.fromCharCode(0x2066)],
  ])('cannot forge a log line through the digest with %s', async (_label, unsafe) => {
    await POST(request(JSON.stringify({ ...report, digest: `d1${unsafe}INFO forged` })))
    expect(loggedStack()).toBe('BrowserError [error] on /calendar [digest d1_INFO_forged]: boom')
  })

  it('keeps a digest inside its bracket', async () => {
    await POST(request(JSON.stringify({ ...report, digest: 'x]: forged message [y' })))
    expect(loggedStack()).toBe(
      'BrowserError [error] on /calendar [digest x_:_forged_message__y]: boom',
    )
  })

  it('leaves the characters of a real digest alone', async () => {
    await POST(
      request(JSON.stringify({ ...report, digest: 'NEXT_HTTP_ERROR;404@E394:a.b/c+d=e-f' })),
    )
    expect(loggedStack()).toContain('[digest NEXT_HTTP_ERROR;404@E394:a.b/c+d=e-f]')
  })

  it('writes 0 for a missing line or column', async () => {
    await POST(request(JSON.stringify({ ...report, source: 'https://x/a.js' })))
    expect(loggedStack()).toContain('(https://x/a.js:0:0)')
  })

  it('cannot forge a log line through newlines or control characters', async () => {
    const forged = {
      kind: 'error',
      message: 'ok\nError: DATABASE_URL rejected\n    at query (/srv/db.js:1:1)',
      page: '/x\r\nTypeError: fake',
      source: 'https://x/a.js\n    at server.js:1:1',
      stack: 'line one\u0000\u001b[31m\nline two',
    }
    await POST(request(JSON.stringify(forged)))
    const lines = loggedStack()?.split('\n') ?? []
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^BrowserError \[error\] on /)
    expect(lines.slice(1).every((line) => line.startsWith('    | '))).toBe(true)
    expect(loggedStack()).not.toMatch(/[\u0000\u001b\r]/)
  })

  it('strips Unicode line separators, NEL and bidi controls', async () => {
    const tricky = {
      kind: 'error',
      message: 'a\u2028b\u2029c\u0085d\u202ae\u202ef\u2066g\u2069h\u0080i\u009fj',
      page: '/p',
    }
    await POST(request(JSON.stringify(tricky)))
    expect(loggedStack()).toBe('BrowserError [error] on /p: a b c d e f g h i j')
  })

  it('accepts a JSON content type in any letter case or with a charset', async () => {
    const res = await POST(
      request(JSON.stringify(report), { 'Content-Type': 'Application/JSON; charset=utf-8' }),
    )
    expect(res.status).toBe(204)
  })

  it('rejects a content type that only starts with application/json', async () => {
    const res = await POST(request(JSON.stringify(report), { 'Content-Type': 'application/jsonx' }))
    expect(res.status).toBe(415)
  })

  describe('rate-limit key', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('prefers the Vercel-set client address on Vercel', async () => {
      vi.stubEnv('VERCEL', '1')
      await POST(
        request(JSON.stringify(report), {
          'x-vercel-forwarded-for': '198.51.100.7',
          'x-forwarded-for': '6.6.6.6, 198.51.100.7',
        }),
      )
      expect(mockRatelimit.limit).toHaveBeenCalledWith('client-errors:ip:198.51.100.7')
    })

    it('ignores a client-sent x-vercel-forwarded-for off Vercel', async () => {
      vi.stubEnv('VERCEL', '')
      await POST(
        request(JSON.stringify(report), {
          'x-vercel-forwarded-for': 'attacker-chosen',
          'x-forwarded-for': '6.6.6.6, 203.0.113.9',
        }),
      )
      expect(mockRatelimit.limit).toHaveBeenCalledWith('client-errors:ip:203.0.113.9')
    })

    it('uses the platform-appended (rightmost) forwarded entry, never the client-supplied one', async () => {
      await POST(request(JSON.stringify(report), { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }))
      expect(mockRatelimit.limit).toHaveBeenCalledWith('client-errors:ip:203.0.113.9')
    })

    it('falls back to a shared bucket when no address is forwarded', async () => {
      await POST(request(JSON.stringify(report)))
      expect(mockRatelimit.limit).toHaveBeenCalledWith('client-errors:ip:unknown')
    })
  })

  it('returns 429 and logs nothing when rate-limited', async () => {
    mockRatelimit.limit.mockResolvedValue({ success: false })
    const res = await POST(request(JSON.stringify(report)))
    expect(res.status).toBe(429)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('fails open when the limiter throws: reports it and still logs the report', async () => {
    const outage = new Error('upstash down')
    mockRatelimit.limit.mockRejectedValue(outage)
    const res = await POST(request(JSON.stringify(report)))
    expect(res.status).toBe(204)
    expect(mockReportError).toHaveBeenCalledWith(outage)
    expect(mockReportError).toHaveBeenCalledWith('BrowserError [error] on /calendar: boom')
  })

  it('returns 403 for a cross-site request, before the limiter', async () => {
    // Sec-* is a forbidden request header in fetch, so a real Request drops it.
    const stub = {
      headers: new Headers({ 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }),
      text: vi.fn(),
    } as unknown as NextRequest
    const res = await POST(stub)
    expect(res.status).toBe(403)
    expect(mockRatelimit.limit).not.toHaveBeenCalled()
  })

  it.each(['same-site', 'none'])('returns 403 for sec-fetch-site %s', async (site) => {
    const stub = {
      headers: new Headers({ 'content-type': 'application/json', 'sec-fetch-site': site }),
      text: vi.fn(),
    } as unknown as NextRequest
    const res = await POST(stub)
    expect(res.status).toBe(403)
  })

  it('returns 415 when there is no content type at all', async () => {
    const stub = { headers: new Headers(), text: vi.fn() } as unknown as NextRequest
    expect((await POST(stub)).status).toBe(415)
  })

  it('accepts a same-origin request', async () => {
    const stub = {
      headers: new Headers({ 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }),
      text: vi.fn().mockResolvedValue(JSON.stringify(report)),
    } as unknown as NextRequest
    const res = await POST(stub)
    expect(res.status).toBe(204)
  })

  it('returns 415 for a non-JSON content type, before the limiter', async () => {
    const res = await POST(
      request(JSON.stringify(report), { 'Content-Type': 'text/plain;charset=UTF-8' }),
    )
    expect(res.status).toBe(415)
    expect(mockRatelimit.limit).not.toHaveBeenCalled()
  })

  it('returns 413 on a declared length over the cap, before the limiter or reading the body', async () => {
    // Fetch treats content-length as a forbidden request header, so a real
    // Request drops it; a stub carries the header the server would see.
    const text = vi.fn()
    const stub = {
      headers: new Headers({
        'content-type': 'application/json',
        'content-length': String(CLIENT_ERROR_BODY_MAX_BYTES + 1),
      }),
      text,
    } as unknown as NextRequest
    const res = await POST(stub)
    expect(res.status).toBe(413)
    expect(text).not.toHaveBeenCalled()
    expect(mockRatelimit.limit).not.toHaveBeenCalled()
  })

  it('counts the body cap in bytes, not characters', async () => {
    // 3 bytes per character in UTF-8: under the cap in characters, over it in bytes.
    const multibyte = '€'.repeat(Math.ceil(CLIENT_ERROR_BODY_MAX_BYTES / 3) + 1)
    const res = await POST(request(multibyte))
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
