import type { Page, Response } from '@playwright/test'

/** What the refresh must look like: the page's own path, on the app's origin when named. */
export interface FirstLoadTarget {
  readonly origin?: string
  readonly pathname: string
}

export interface FirstLoadOptions {
  /** The app's origin; any origin counts when left out. */
  readonly origin?: string
  readonly timeoutMs?: number
}

const FIRST_LOAD_TIMEOUT_MS = 60_000
// The bound of each settled wait once the refresh body has landed, when only the commit is left:
// a missing one fails here and not on the caller's first-load budget.
const SETTLE_TIMEOUT_MS = 10_000
// Set on <html> by `ViewerTimeZoneSync` once its refresh has committed.
export const SETTLED_SELECTOR = 'html[data-tz-sync="settled"]'
const PLACEHOLDER_ORIGIN = 'http://localhost'

/**
 * The refresh that ends a browser's first load: the app shell stores the
 * browser's zone in the `tz` cookie, then re-reads the page once
 * (`ViewerTimeZoneSync`, an effect, so it runs only once hydrated). Before any
 * pick it is the page's only `fetch` GET of its own address (the document is a
 * navigation, a server action a POST, a prefetch says so in its header).
 */
export function isFirstLoadRefresh(response: Response, target: FirstLoadTarget): boolean {
  const request = response.request()
  const url = new URL(response.url())
  return (
    request.method() === 'GET' &&
    request.resourceType() === 'fetch' &&
    request.headers()['next-router-prefetch'] === undefined &&
    (target.origin === undefined || url.origin === target.origin) &&
    url.pathname === target.pathname &&
    response.ok()
  )
}

/**
 * `Response.finished()` resolves to null once the body is read and to an Error
 * when it failed, which a bare `await` would let pass as a landed refresh.
 */
export function assertRefreshBodyLanded(failure: Error | null, pathname: string): void {
  if (failure !== null) {
    throw new Error(`The first-load refresh of ${pathname} failed: ${failure.message}`)
  }
}

/**
 * Resolves once a loaded page's time-zone refresh has COMMITTED (at once when
 * none was needed) and no view transition is running.
 *
 * `ViewerTimeZoneSync` sets `data-tz-sync="settled"` on `<html>` from an
 * effect, after its refresh transition has committed, so waiting for it is
 * waiting for the commit. A view transition the commit starts has begun by
 * then, so `activeViewTransition == null` afterwards is a true idle check: no
 * press hits `<html>` (#822).
 *
 * `timeout` bounds each of the two waits. The caller here has read the refresh
 * body first; one that has not waits for the round trip too, so it names a
 * first load's bound.
 */
export async function waitForFirstLoadSettled(page: Page, timeout: number): Promise<void> {
  await page.waitForSelector(SETTLED_SELECTOR, { state: 'attached', timeout })
  await page.waitForFunction(
    () => (document as { activeViewTransition?: unknown }).activeViewTransition == null,
    undefined,
    { timeout },
  )
}

/**
 * Opens `url` (a first load of a fresh context, the only one that refreshes)
 * and resolves once the time-zone refresh has COMMITTED and no view
 * transition is running.
 *
 * Reading the response body (`refresh.finished()`) is before React commits the
 * refresh, and `networkidle` does not re-arm on the same document, so neither
 * says the refresh is on screen: `waitForFirstLoadSettled` does.
 */
export async function openAfterFirstLoad(
  page: Page,
  url: string,
  options: FirstLoadOptions = {},
): Promise<void> {
  const timeout = options.timeoutMs ?? FIRST_LOAD_TIMEOUT_MS
  const target: FirstLoadTarget = {
    origin: options.origin,
    pathname: new URL(url, PLACEHOLDER_ORIGIN).pathname,
  }
  const [refresh] = await Promise.all([
    page.waitForResponse((response) => isFirstLoadRefresh(response, target), { timeout }),
    page.goto(url, { timeout }),
  ])
  assertRefreshBodyLanded(await refresh.finished(), target.pathname)
  await waitForFirstLoadSettled(page, SETTLE_TIMEOUT_MS)
}
