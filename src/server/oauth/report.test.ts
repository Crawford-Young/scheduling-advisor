// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A store failure at an OAuth endpoint is reported without what the query
// carried: drizzle's error message and `params` hold token hashes and ids.

const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError }))

import { redactedError, reportRedacted } from './report'

const HASH = 'f'.repeat(64)

/** The shape drizzle throws: the query and its params in the message and as fields. */
function queryError(cause?: unknown): Error {
  const error = new Error(`Failed query: select 1 where token_hash = $1\nparams: ${HASH}`)
  Object.assign(error, { query: 'select 1 where token_hash = $1', params: [HASH], cause })
  return error
}

function pgError(code: string): Error {
  const error = new Error(`duplicate key value; Key (token_hash)=(${HASH}) already exists`)
  error.name = 'NeonDbError'
  return Object.assign(error, { code, detail: `Key (token_hash)=(${HASH})` })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('redactedError', () => {
  it('keeps the names and the SQLSTATE, never the message, query, params or cause', () => {
    const redacted = redactedError(queryError(pgError('23505')), 'token')
    expect(redacted).toBeInstanceOf(Error)
    expect(redacted.message).toBe('OAuth token failed: Error < NeonDbError (SQLSTATE 23505)')
    expect(JSON.stringify({ ...redacted, message: redacted.message })).not.toContain(HASH)
    expect(redacted).not.toHaveProperty('params')
    expect(redacted).not.toHaveProperty('query')
    expect(redacted.cause).toBeUndefined()
  })

  it('reads a SQLSTATE on the error itself, and drops a code that is not one', () => {
    expect(redactedError(pgError('40001'), 'revoke').message).toBe(
      'OAuth revoke failed: NeonDbError (SQLSTATE 40001)',
    )
    expect(redactedError(pgError(HASH), 'revoke').message).toBe('OAuth revoke failed: NeonDbError')
  })

  it('names a thrown non-Error by its type alone', () => {
    expect(redactedError(HASH, 'register').message).toBe('OAuth register failed: string')
    expect(redactedError(null, 'register').message).toBe('OAuth register failed: null')
  })

  it('drops a name that is not a plain identifier', () => {
    const error = new Error('x')
    error.name = `Bad ${HASH}`
    expect(redactedError(error, 'token').message).toBe('OAuth token failed: Error')
  })
})

describe('redactedError prefix', () => {
  it('names OAuth by default and the given source otherwise, redacting just as strictly', () => {
    expect(redactedError(pgError('40001'), 'bearer check', 'MCP').message).toBe(
      'MCP bearer check failed: NeonDbError (SQLSTATE 40001)',
    )
    const redacted = redactedError(queryError(pgError('23505')), 'request', 'MCP')
    expect(redacted.message).toBe('MCP request failed: Error < NeonDbError (SQLSTATE 23505)')
    expect(redacted.message).not.toContain(HASH)
  })
})

describe('reportRedacted', () => {
  it('reports under the given source', () => {
    reportRedacted(pgError('40001'), 'grant stamp', 'MCP')
    const [reported] = reportError.mock.lastCall as [Error]
    expect(reported.message).toBe('MCP grant stamp failed: NeonDbError (SQLSTATE 40001)')
  })

  it('defaults to the OAuth source', () => {
    reportRedacted(pgError('40001'), 'token')
    const [reported] = reportError.mock.lastCall as [Error]
    expect(reported.message).toBe('OAuth token failed: NeonDbError (SQLSTATE 40001)')
  })

  it('passes only the redacted error to the reporting seam', () => {
    reportRedacted(queryError(pgError('23505')), 'token')
    expect(reportError).toHaveBeenCalledOnce()
    const [reported] = reportError.mock.lastCall as [Error]
    expect(reported.message).not.toContain(HASH)
    expect(reported).not.toHaveProperty('params')
  })
})
