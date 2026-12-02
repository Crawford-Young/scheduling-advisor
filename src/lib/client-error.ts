import {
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
  fetch(CLIENT_ERROR_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(report),
    keepalive: true,
  }).catch(() => undefined)
}

/**
 * Returns a handler that forwards each distinct error once, up to
 * MAX_REPORTS_PER_PAGE, then goes quiet for the rest of the page load.
 */
export function createClientErrorHandler(
  send: ClientErrorSender,
  getPage: () => string,
): (event: ErrorEvent | PromiseRejectionEvent) => void {
  const seen = new Set<string>()
  return (event) => {
    if (seen.size >= MAX_REPORTS_PER_PAGE) return
    const report = toClientErrorReport(event, getPage())
    if (isIgnoredClientError(report.message)) return
    const key = `${report.kind}:${report.message}`
    if (seen.has(key)) return
    seen.add(key)
    send(report)
  }
}
