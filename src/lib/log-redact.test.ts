// @vitest-environment node
import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import { LOG_SERIALIZERS } from './log-error'
import { LOG_REDACT, REDACTED } from './log-redact'

// §11 "Log leakage": a token, code, verifier or Authorization header never
// reaches a log line. These run a REAL pino instance with the app logger's
// options, write to a stream, and read the line back.

const SECRET = 'cyb_at_SECRET-VALUE-THAT-MUST-NOT-LEAK'

function logLine(entry: Record<string, unknown>): string {
  const lines: string[] = []
  const logger = pino(
    { level: 'info', serializers: LOG_SERIALIZERS, redact: LOG_REDACT },
    { write: (line: string) => lines.push(line) },
  )
  logger.warn(entry, 'oauth event')
  return lines.join('')
}

describe('LOG_REDACT (log leakage, §11)', () => {
  it.each([
    'access_token',
    'refresh_token',
    'code_verifier',
    'token',
    'accessToken',
    'refreshToken',
    'codeVerifier',
    'authorization',
  ])('censors a top-level %s', (key) => {
    const line = logLine({ [key]: SECRET, userId: 'u1' })
    expect(line).not.toContain(SECRET)
    expect(JSON.parse(line)).toMatchObject({ [key]: REDACTED, userId: 'u1' })
  })

  it.each(['body', 'params', 'form', 'query'])('censors secrets inside %s', (holder) => {
    const line = logLine({
      [holder]: { code: SECRET, code_verifier: SECRET, refresh_token: SECRET, token: SECRET },
    })
    expect(line).not.toContain(SECRET)
  })

  it('censors an Authorization header in a request or a header map, any case', () => {
    const line = logLine({
      req: { headers: { authorization: `Bearer ${SECRET}` } },
      headers: { Authorization: `Bearer ${SECRET}` },
    })
    expect(line).not.toContain(SECRET)
  })

  it('censors token fields one level down, such as a token response', () => {
    const line = logLine({
      response: { access_token: SECRET, refresh_token: SECRET, scope: 'cybond.read' },
    })
    expect(line).not.toContain(SECRET)
    expect(JSON.parse(line)).toMatchObject({ response: { scope: 'cybond.read' } })
  })

  // #347: `code` is the authorization code only among a request's parameters.
  // Anywhere else it is an outcome or error code, and the log needs it.
  it('keeps a top-level code, such as an errno', () => {
    const line = logLine({ code: 'ECONNRESET', userId: 'u1' })
    expect(JSON.parse(line)).toMatchObject({ code: 'ECONNRESET', userId: 'u1' })
  })

  it.each(['body', 'params', 'form', 'query'])('censors the code inside %s', (holder) => {
    const line = logLine({ [holder]: { code: SECRET, client_id: 'dcr_abc' } })
    expect(line).not.toContain(SECRET)
    expect(JSON.parse(line)).toMatchObject({ [holder]: { code: REDACTED, client_id: 'dcr_abc' } })
  })

  it("keeps an error's code: errno and SQLSTATE stay in the log", () => {
    const error = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    const line = logLine({ err: error })
    expect(JSON.parse(line)).toMatchObject({ err: { code: 'ECONNREFUSED' } })
  })
})

describe('the app logger', () => {
  it('is built with LOG_REDACT', async () => {
    const pinoSpy = vi.fn(() => ({}))
    vi.resetModules()
    vi.doMock('pino', () => ({ default: pinoSpy }))
    await import('./logger')
    expect(pinoSpy).toHaveBeenCalledWith(expect.objectContaining({ redact: LOG_REDACT }))
    vi.doUnmock('pino')
  })
})
