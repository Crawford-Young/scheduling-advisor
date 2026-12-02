import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CLIENT_ERROR_ENDPOINT,
  MAX_REPORTS_PER_PAGE,
  createClientErrorHandler,
  isIgnoredClientError,
  sendClientError,
  toClientErrorReport,
} from '@/lib/client-error'
import {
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
    const report = toClientErrorReport(rejectionEvent(reason), '/feed')
    expect(report).toEqual({
      kind: 'unhandledrejection',
      message: 'rejected',
      stack: reason.stack,
      page: '/feed',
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
})

describe('createClientErrorHandler', () => {
  it('sends each distinct error once', () => {
    const send = vi.fn()
    const handle = createClientErrorHandler(send, () => '/calendar')
    handle(errorEvent({ message: 'a' }))
    handle(errorEvent({ message: 'a' }))
    handle(errorEvent({ message: 'b' }))
    expect(send).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenNthCalledWith(1, { kind: 'error', message: 'a', page: '/calendar' })
  })

  it('drops benign browser noise without spending the cap', () => {
    const send = vi.fn()
    const handle = createClientErrorHandler(send, () => '/')
    handle(errorEvent({ message: 'ResizeObserver loop completed with undelivered notifications.' }))
    handle(errorEvent({ message: 'Script error.' }))
    expect(send).not.toHaveBeenCalled()
  })

  it('stops after MAX_REPORTS_PER_PAGE distinct errors', () => {
    const send = vi.fn()
    const handle = createClientErrorHandler(send, () => '/')
    for (let i = 0; i < MAX_REPORTS_PER_PAGE + 5; i += 1) handle(errorEvent({ message: `e${i}` }))
    expect(send).toHaveBeenCalledTimes(MAX_REPORTS_PER_PAGE)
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
