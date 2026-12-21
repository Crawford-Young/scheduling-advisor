import type { ConsoleMessage, Frame, Page, Request, Response } from '@playwright/test'

// A failure log for a signed-in spec (#822): what the page did while the test
// ran, so a CI failure names its cause without the trace (the artifact host is
// out of reach from agent sessions). Every line is stamped with the ms since
// the watch began.
const TEXT_MAX = 300
const MAX_LINES = 1_000
const ELLIPSIS = '…'

function cut(text: string): string {
  return text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}${ELLIPSIS}` : text
}

/** What a request is: a server action (its id), a router fetch, a prefetch, or other. */
function kindOf(request: Request): string {
  const headers = request.headers()
  const actionId = headers['next-action']
  if (actionId !== undefined) return `action ${actionId}`
  if (headers['rsc'] === undefined) return 'other'
  return headers['next-router-prefetch'] === undefined ? 'rsc' : 'rsc-prefetch'
}

/** `<method> <kind> <path?query>`, then a server action's arguments, cut short. */
export function requestLabel(request: Request): string {
  const url = new URL(request.url())
  const label = `${request.method()} ${kindOf(request)} ${url.pathname}${url.search}`
  const body = request.headers()['next-action'] === undefined ? null : request.postData()
  return body === null ? label : `${label} ${cut(body)}`
}

/**
 * A server action or a router fetch (a navigation or refresh, not a
 * prefetch): Next's router runs these one at a time, so one still in flight
 * holds back a drop's move action until it ends.
 */
export function isRouterQueued(request: Request): boolean {
  const kind = kindOf(request)
  return kind.startsWith('action ') || kind === 'rsc'
}

/** A server action whose arguments name `id`: the move a drop sends. */
export function isActionNaming(request: Request, id: string): boolean {
  return (
    request.method() === 'POST' &&
    request.headers()['next-action'] !== undefined &&
    (request.postData() ?? '').includes(id)
  )
}

export interface PageWatch {
  /** Labels of the router-queued requests sent and not yet finished or failed. */
  readonly inFlight: () => readonly string[]
  readonly note: (line: string) => void
  /** The log so far, then what is still in flight. */
  readonly report: () => string
}

/**
 * Watches `page` from now on: logs main-frame navigations and document loads,
 * every failed request, each router-queued request and its status, console
 * errors and page errors, and keeps what is in flight.
 */
export function watchPage(page: Page, now: () => number = Date.now): PageWatch {
  const began = now()
  const lines: string[] = []
  let dropped = 0
  const pending = new Set<Request>()

  const log = (line: string): void => {
    if (lines.length < MAX_LINES) lines.push(`+${now() - began}ms ${line}`)
    else dropped += 1
  }

  page.on('framenavigated', (frame: Frame) => {
    if (frame !== page.mainFrame()) return
    log(`framenavigated ${frame.url()}`)
  })
  page.on('domcontentloaded', () => {
    log(`domcontentloaded ${page.mainFrame().url()}`)
  })
  page.on('request', (request: Request) => {
    if (!isRouterQueued(request)) return
    pending.add(request)
    log(`request ${requestLabel(request)}`)
  })
  page.on('response', (response: Response) => {
    if (isRouterQueued(response.request())) {
      log(`response ${response.status()} ${requestLabel(response.request())}`)
    }
  })
  page.on('requestfinished', (request: Request) => pending.delete(request))
  page.on('requestfailed', (request: Request) => {
    pending.delete(request)
    log(`requestfailed ${requestLabel(request)} ${request.failure()?.errorText ?? ''}`.trimEnd())
  })
  page.on('console', (message: ConsoleMessage) => {
    if (message.type() === 'error') log(`console.error ${cut(message.text())}`)
  })
  page.on('pageerror', (error: Error) => log(`pageerror ${cut(error.message)}`))

  const inFlight = (): readonly string[] => [...pending].map(requestLabel)
  return {
    inFlight,
    note: (line) => log(`note ${line}`),
    report: () => {
      const open = inFlight()
      return [
        ...lines,
        ...(dropped > 0 ? [`${ELLIPSIS} ${dropped} more lines dropped`] : []),
        ...(open.length === 0 ? ['in flight: none'] : ['in flight:', ...open.map((l) => `  ${l}`)]),
      ].join('\n')
    },
  }
}
