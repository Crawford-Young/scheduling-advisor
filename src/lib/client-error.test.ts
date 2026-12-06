import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CLIENT_ERROR_ENDPOINT,
  MAX_REPORTS_PER_PAGE,
  isIgnoredClientError,
  sendClientError,
  toBoundaryReport,
  toClientErrorReport,
} from '@/lib/client-error'
import {
  CLIENT_ERROR_DIGEST_MAX,
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_STACK_MAX,
  CLIENT_ERROR_URL_MAX,
  clientErrorReportSchema,
} from '@/lib/schemas/client-error'

function errorEvent(init: ErrorEventInit): ErrorEvent {
  return new ErrorEvent('error', init)
}

function rejectionEvent(reason: unknown): PromiseRejectionEvent {
  // happy-dom has no PromiseRejectionEvent constructor; the mapper only reads `reason`.
  return { type: 'unhandledrejection', reason } as unknown as PromiseRejectionEvent
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('toClientErrorReport', () => {
  it('maps an error event with an Error, its location and stack', () => {
    const error = new Error('kaboom')
    const report = toClientErrorReport(
      errorEvent({
        message: 'Uncaught Error: kaboom',
        error,
        filename: 'https://x/a.js',
        lineno: 4,
        colno: 7,
      }),
      '/calendar',
    )
    expect(report).toEqual({
      kind: 'error',
      message: 'Uncaught Error: kaboom',
      stack: error.stack,
      source: 'https://x/a.js',
      line: 4,
      column: 7,
      page: '/calendar',
    })
    expect(clientErrorReportSchema.safeParse(report).success).toBe(true)
  })

  it("falls back to the Error's own message when the event has none", () => {
    const report = toClientErrorReport(errorEvent({ error: new Error('inner') }), '/')
    expect(report.message).toBe('inner')
  })

  it('maps an error event with no Error object (e.g. a cross-origin script error)', () => {
    const report = toClientErrorReport(errorEvent({ message: 'Script error.' }), '/')
    expect(report).toEqual({ kind: 'error', message: 'Script error.', page: '/' })
  })

  it('uses a fallback message when the event carries none', () => {
    expect(toClientErrorReport(errorEvent({}), '/').message).toBe('Unknown error')
  })

  it('maps a rejection with an Error reason', () => {
    const reason = new Error('rejected')
    const report = toClientErrorReport(rejectionEvent(reason), '/friends')
    expect(report).toEqual({
      kind: 'unhandledrejection',
      message: 'rejected',
      stack: reason.stack,
      page: '/friends',
    })
  })

  it('stringifies a non-Error rejection reason', () => {
    expect(toClientErrorReport(rejectionEvent(42), '/').message).toBe('42')
  })

  it('survives a reason that cannot be stringified', () => {
    const report = toClientErrorReport(rejectionEvent(Object.create(null)), '/')
    expect(report.message).toBe('Unknown error')
  })

  it('truncates every field to the schema caps so the route never rejects it', () => {
    const error = new Error('m'.repeat(CLIENT_ERROR_MESSAGE_MAX + 50))
    error.stack = 's'.repeat(CLIENT_ERROR_STACK_MAX + 50)
    const long = 'u'.repeat(CLIENT_ERROR_URL_MAX + 50)
    const report = toClientErrorReport(errorEvent({ error, filename: long }), long)
    expect(report.message).toHaveLength(CLIENT_ERROR_MESSAGE_MAX)
    expect(report.stack).toHaveLength(CLIENT_ERROR_STACK_MAX)
    expect(report.source).toHaveLength(CLIENT_ERROR_URL_MAX)
    expect(report.page).toHaveLength(CLIENT_ERROR_URL_MAX)
    expect(clientErrorReportSchema.safeParse(report).success).toBe(true)
  })
})

describe('sendClientError', () => {
  const report = { kind: 'error', message: 'boom', page: '/' } as const

  it('POSTs the report as JSON with keepalive', () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    sendClientError(report)
    expect(fetchMock).toHaveBeenCalledWith(CLIENT_ERROR_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
      keepalive: true,
    })
  })

  it('swallows a failed send', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'))
    vi.stubGlobal('fetch', fetchMock)
    expect(() => sendClientError(report)).not.toThrow()
    await expect(fetchMock.mock.results[0]?.value).rejects.toThrow('offline')
  })

  it('swallows a fetch that throws at once', () => {
    const fetchMock = vi.fn(() => {
      throw new TypeError('fetch is not available')
    })
    vi.stubGlobal('fetch', fetchMock)
    expect(() => sendClientError(report)).not.toThrow()
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

/** The dedupe and cap are module state shared by every reporting path, so each test starts fresh. */
async function freshModule(): Promise<typeof import('@/lib/client-error')> {
  vi.resetModules()
  return import('@/lib/client-error')
}

describe('createClientErrorHandler', () => {
  it('sends each distinct error once', async () => {
    const { createClientErrorHandler } = await freshModule()
    const send = vi.fn()
    const handle = createClientErrorHandler(send, () => '/calendar')
    handle(errorEvent({ message: 'a' }))
    handle(errorEvent({ message: 'a' }))
    handle(errorEvent({ message: 'b' }))
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenNthCalledWith(1, { kind: 'error', message: 'a', page: '/calendar' })
  })

  it('drops benign browser noise without spending the cap', async () => {
    const { createClientErrorHandler } = await freshModule()
    const send = vi.fn()
    const handle = createClientErrorHandler(send, () => '/')
    handle(errorEvent({ message: 'ResizeObserver loop completed with undelivered notifications.' }))
    handle(errorEvent({ message: 'Script error.' }))
    expect(send).not.toHaveBeenCalled()
  })

  it('stops after MAX_REPORTS_PER_PAGE distinct errors', async () => {
    const { createClientErrorHandler } = await freshModule()
    const send = vi.fn()
    const handle = createClientErrorHandler(send, () => '/')
    for (let i = 0; i < MAX_REPORTS_PER_PAGE + 5; i += 1) handle(errorEvent({ message: `e${i}` }))
    expect(send).toHaveBeenCalledTimes(MAX_REPORTS_PER_PAGE)
  })

  it('shares its dedupe with every other handler on the page', async () => {
    const { createClientErrorHandler } = await freshModule()
    const send = vi.fn()
    createClientErrorHandler(send, () => '/')(errorEvent({ message: 'a' }))
    createClientErrorHandler(send, () => '/')(errorEvent({ message: 'a' }))
    expect(send).toHaveBeenCalledOnce()
  })
})

describe('toBoundaryReport', () => {
  it("maps a boundary-caught error with its stack and Next's digest", () => {
    const error = Object.assign(new Error('render failed'), { digest: '1234567890' })
    const report = toBoundaryReport(error, '/calendar')
    expect(report).toEqual({
      kind: 'boundary',
      message: 'render failed',
      stack: error.stack,
      digest: '1234567890',
      page: '/calendar',
    })
    expect(clientErrorReportSchema.safeParse(report).success).toBe(true)
  })

  it('omits a missing or non-string digest', () => {
    const error = new Error('plain')
    error.stack = ''
    expect(toBoundaryReport(error, '/')).toEqual({ kind: 'boundary', message: 'plain', page: '/' })
    const numeric = Object.assign(new Error('n'), { digest: 42 })
    expect(toBoundaryReport(numeric, '/')).not.toHaveProperty('digest')
  })

  it('maps a thrown non-Error value', () => {
    expect(toBoundaryReport('oops', '/')).toEqual({ kind: 'boundary', message: 'oops', page: '/' })
    expect(toBoundaryReport(null, '/').message).toBe('null')
  })

  it('uses a fallback message for an Error with none', () => {
    expect(toBoundaryReport(new Error(''), '/').message).toBe('Unknown error')
  })

  it('truncates every field to the schema caps so the route never rejects it', () => {
    const long = 'u'.repeat(CLIENT_ERROR_URL_MAX + 50)
    const error = Object.assign(new Error('m'.repeat(CLIENT_ERROR_MESSAGE_MAX + 50)), {
      digest: 'd'.repeat(CLIENT_ERROR_DIGEST_MAX + 50),
    })
    error.stack = 's'.repeat(CLIENT_ERROR_STACK_MAX + 50)
    const report = toBoundaryReport(error, long)
    expect(report.message).toHaveLength(CLIENT_ERROR_MESSAGE_MAX)
    expect(report.stack).toHaveLength(CLIENT_ERROR_STACK_MAX)
    expect(report.digest).toHaveLength(CLIENT_ERROR_DIGEST_MAX)
    expect(report.page).toHaveLength(CLIENT_ERROR_URL_MAX)
    expect(clientErrorReportSchema.safeParse(report).success).toBe(true)
  })
})

describe('reportBoundaryError', () => {
  it('sends a boundary report once per error', async () => {
    const { reportBoundaryError } = await freshModule()
    const send = vi.fn()
    const error = Object.assign(new Error('render failed'), { digest: 'abc' })
    reportBoundaryError(error, '/friends', send)
    reportBoundaryError(error, '/friends', send)
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'boundary', message: 'render failed', digest: 'abc' }),
    )
  })

  it('posts server render errors that share a message but differ by digest', async () => {
    const { reportBoundaryError } = await freshModule()
    const send = vi.fn()
    // Production hides a Server Component error's message; only the digest tells them apart.
    const generic = 'An error occurred in the Server Components render.'
    reportBoundaryError(Object.assign(new Error(generic), { digest: '111' }), '/', send)
    reportBoundaryError(Object.assign(new Error(generic), { digest: '222' }), '/', send)
    reportBoundaryError(Object.assign(new Error(generic), { digest: '222' }), '/', send)
    expect(send.mock.calls.map(([report]) => (report as { digest?: string }).digest)).toEqual([
      '111',
      '222',
    ])
  })

  it('counts an error already reported from window once', async () => {
    const { createClientErrorHandler, reportBoundaryError } = await freshModule()
    const send = vi.fn()
    const error = new Error('kaboom')
    createClientErrorHandler(
      send,
      () => '/',
    )(errorEvent({ message: 'Uncaught Error: kaboom', error }))
    reportBoundaryError(error, '/', send)
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }))
  })

  it('counts a boundary-reported error that later reaches window once', async () => {
    const { createClientErrorHandler, reportBoundaryError } = await freshModule()
    const send = vi.fn()
    const reason = new Error('rejected')
    reportBoundaryError(reason, '/', send)
    const handle = createClientErrorHandler(send, () => '/')
    handle({ type: 'unhandledrejection', reason } as unknown as PromiseRejectionEvent)
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'boundary' }))
  })

  it('shares the page cap with window errors', async () => {
    const { createClientErrorHandler, reportBoundaryError } = await freshModule()
    const send = vi.fn()
    const handle = createClientErrorHandler(send, () => '/')
    for (let i = 0; i < MAX_REPORTS_PER_PAGE; i += 1) handle(errorEvent({ message: `e${i}` }))
    reportBoundaryError(new Error('one too many'), '/', send)
    expect(send).toHaveBeenCalledTimes(MAX_REPORTS_PER_PAGE)
  })

  it('drops benign noise', async () => {
    const { reportBoundaryError } = await freshModule()
    const send = vi.fn()
    reportBoundaryError(new Error('ResizeObserver loop limit exceeded'), '/', send)
    expect(send).not.toHaveBeenCalled()
  })

  it('never throws, even when sending does', async () => {
    const { reportBoundaryError } = await freshModule()
    const send = vi.fn(() => {
      throw new Error('fetch is gone')
    })
    expect(() => reportBoundaryError(new Error('x'), '/', send)).not.toThrow()
  })
})

describe('isIgnoredClientError', () => {
  it.each([
    'ResizeObserver loop limit exceeded',
    'ResizeObserver loop completed with undelivered notifications.',
    'Script error.',
    'Script error',
  ])('ignores %s', (message) => {
    expect(isIgnoredClientError(message)).toBe(true)
  })

  it.each(['TypeError: x is undefined', 'Script error in my code', 'Uncaught ResizeObserver loop'])(
    'keeps %s',
    (message) => {
      expect(isIgnoredClientError(message)).toBe(false)
    },
  )
})
