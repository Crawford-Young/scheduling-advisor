import type { Page } from '@playwright/test'

/**
 * Recording of the server actions a page calls. A Server Action is a POST
 * carrying a `Next-Action` header (its id), the arguments the JSON body.
 */

/**
 * Every server action the page calls from now on, as its argument list. The
 * returned array fills as calls are made.
 */
export function recordServerActions(page: Page): unknown[][] {
  const calls: unknown[][] = []
  page.on('request', (request) => {
    if (request.method() !== 'POST') return
    if (request.headers()['next-action'] === undefined) return
    calls.push(JSON.parse(request.postData() ?? '[]') as unknown[])
  })
  return calls
}
