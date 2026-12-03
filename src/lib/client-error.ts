import {
  CLIENT_ERROR_DIGEST_MAX,
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_STACK_MAX,
  CLIENT_ERROR_URL_MAX,
  type ClientErrorReport,
} from '@/lib/schemas/client-error'

export const CLIENT_ERROR_ENDPOINT = '/api/client-errors'

/** Per page load: a render loop throwing every frame must not become a request flood. */
export const MAX_REPORTS_PER_PAGE = 10

const FALLBACK_MESSAGE = 'Unknown error'

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

interface DescribedError {
  readonly message: string
  readonly stack?: string
}

/**
 * Benign browser noise that is not an app bug: the ResizeObserver loop notice
 * (the fab position hook observes the sidebar) and opaque cross-origin script
 * errors, which carry no message, file or stack to act on.
 */
const IGNORED_MESSAGES: readonly RegExp[] = [/^ResizeObserver loop/, /^Script error\.?$/]

export function isIgnoredClientError(message: string): boolean {
  return IGNORED_MESSAGES.some((pattern) => pattern.test(message))
}

function describeReason(reason: unknown): DescribedError {
  if (reason instanceof Error) return { message: reason.message, stack: reason.stack }
  try {
    return { message: String(reason) }
  } catch {
    // An object whose toString throws, or a null-prototype object.
    return { message: FALLBACK_MESSAGE }
  }
}

/** Maps a window `error` or `unhandledrejection` event onto the report the route accepts. */
export function toClientErrorReport(
  event: ErrorEvent | PromiseRejectionEvent,
  page: string,
): ClientErrorReport {
  const isRejection = 'reason' in event
  const described = isRejection
    ? describeReason(event.reason)
    : event.error instanceof Error
      ? { message: event.message || event.error.message, stack: event.error.stack }
      : { message: event.message }

  const report: ClientErrorReport = {
    kind: isRejection ? 'unhandledrejection' : 'error',
    message: truncate(described.message || FALLBACK_MESSAGE, CLIENT_ERROR_MESSAGE_MAX),
    page: truncate(page, CLIENT_ERROR_URL_MAX),
  }
  if (described.stack) report.stack = truncate(described.stack, CLIENT_ERROR_STACK_MAX)
  if (!isRejection) {
    if (event.filename) report.source = truncate(event.filename, CLIENT_ERROR_URL_MAX)
    if (event.lineno) report.line = event.lineno
    if (event.colno) report.column = event.colno
  }
  return report
}

export type ClientErrorSender = (report: ClientErrorReport) => void

/** Fire-and-forget POST. A failed send is dropped, never reported, so the reporter cannot loop. */
export const sendClientError: ClientErrorSender = (report) => {
  try {
    fetch(CLIENT_ERROR_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
      keepalive: true,
    }).catch(() => undefined)
  } catch {
    // A missing or patched `fetch` throws at once. Inside the window `error`
    // listener that throw would be reported as a new error, and so on.
  }
}

/**
 * Per-page-load report state, shared by every reporting path (window events
 * and route boundaries), so the cap is one budget and an error reported on
 * one path is never reported again on another. Errors are also remembered by
 * identity, because a window event and a boundary describe the same Error with
 * different kinds and messages ("Uncaught Error: x" vs "x").
 */
const sentKeys = new Set<string>()
const sentErrors = new WeakSet<object>()

function forwardOnce(report: ClientErrorReport, cause: unknown, send: ClientErrorSender): void {
  if (sentKeys.size >= MAX_REPORTS_PER_PAGE) return
  if (isIgnoredClientError(report.message)) return
  const isObject = typeof cause === 'object' && cause !== null
  if (isObject && sentErrors.has(cause)) return
  // Production gives every Server Component render error the same message; the digest tells them apart.
  const key = `${report.kind}:${report.digest ?? ''}:${report.message}`
  if (sentKeys.has(key)) return
  sentKeys.add(key)
  if (isObject) sentErrors.add(cause)
  send(report)
}

/**
 * Returns a handler that forwards each distinct error once, up to
 * MAX_REPORTS_PER_PAGE across every reporting path, then goes quiet for the
 * rest of the page load.
 */
export function createClientErrorHandler(
  send: ClientErrorSender,
  getPage: () => string,
): (event: ErrorEvent | PromiseRejectionEvent) => void {
  return (event) => {
    const cause = 'reason' in event ? event.reason : event.error
    forwardOnce(toClientErrorReport(event, getPage()), cause, send)
  }
}

function digestOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('digest' in error)) return undefined
  return typeof error.digest === 'string' ? error.digest : undefined
}

/** Maps a render error caught by a route `error.tsx` or `global-error.tsx` onto a report. */
export function toBoundaryReport(error: unknown, page: string): ClientErrorReport {
  const described = describeReason(error)
  const report: ClientErrorReport = {
    kind: 'boundary',
    message: truncate(described.message || FALLBACK_MESSAGE, CLIENT_ERROR_MESSAGE_MAX),
    page: truncate(page, CLIENT_ERROR_URL_MAX),
  }
  if (described.stack) report.stack = truncate(described.stack, CLIENT_ERROR_STACK_MAX)
  const digest = digestOf(error)
  if (digest) report.digest = truncate(digest, CLIENT_ERROR_DIGEST_MAX)
  return report
}

/**
 * Forwards a boundary-caught error under the same dedupe and cap as window
 * errors. Never throws: a boundary's effect that throws would escalate to the
 * next boundary up, which would report and throw again.
 */
export function reportBoundaryError(error: unknown, page: string, send: ClientErrorSender): void {
  try {
    forwardOnce(toBoundaryReport(error, page), error, send)
  } catch {
    // Reporting is best-effort; a failed report is dropped, never rethrown.
  }
}
