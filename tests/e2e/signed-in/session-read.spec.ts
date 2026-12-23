import type { APIRequestContext } from '@playwright/test'
import { NEON_SHIM_PORT } from '../support/e2e-config'
import { test, expect } from '../support/signed-in'

// One session read per server render, counted at the database. Pages are
// fetched with `page.request`, which runs no script, so nothing but the one
// request reads the session: the proxy's read, then the render's. The render
// has its layout, page, queries and ad each calling auth().
const PROXY_AND_RENDER_READS = 2

async function sessionReads(request: APIRequestContext, token: string): Promise<number> {
  const response = await request.get(
    `http://127.0.0.1:${NEON_SHIM_PORT}/session-reads?token=${encodeURIComponent(token)}`,
  )
  const body = (await response.json()) as { readonly count: number }
  return body.count
}

test('a page render reads the session once, and the next request reads it again', async ({
  page,
  sessionToken,
}) => {
  for (const request of [1, 2]) {
    const response = await page.request.get('/events')
    expect(response.ok()).toBe(true)
    expect(new URL(response.url()).pathname).toBe('/events')
    await response.text()
    expect(await sessionReads(page.request, sessionToken)).toBe(request * PROXY_AND_RENDER_READS)
  }
})

test('each request to a route handler reads the session itself', async ({ page, sessionToken }) => {
  // The proxy's read and the handler's own, both times.
  for (const request of [1, 2]) {
    // An empty body: the handler calls auth(), then refuses it and writes nothing.
    const response = await page.request.post('/api/calendar/events', { data: {} })
    expect(response.status()).toBe(400)
    expect(await sessionReads(page.request, sessionToken)).toBe(request * PROXY_AND_RENDER_READS)
  }
})
