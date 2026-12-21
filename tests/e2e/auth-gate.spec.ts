import { test, expect } from '@playwright/test'

// #461: what the proxy answers a signed-out visitor, through the real Auth.js
// wrapper and Next (the unit suites stub the wrapper). An API call gets 401
// JSON it can act on, never the login page's HTML behind a redirect; a
// server-action call gets a plain-text 401 (#485); a page
// request is sent to /login and carries the address it asked for, which the
// login page honours only as a same-origin path to a page. Signed out and
// needing no database: no request here carries a session cookie, so none
// reaches a session lookup or a route handler.
const HTTP_UNAUTHORIZED = 401
const HTTP_TEMPORARY_REDIRECT = 307
const CALENDAR_WEEK = '/calendar?view=week&date=2026-12-10'

const GUARDED_API_CALLS = [
  ['POST', '/api/chat'],
  ['POST', '/api/calendar/events'],
  ['POST', '/api/feedback'],
  ['POST', '/api/stripe/checkout'],
  ['POST', '/api/stripe/portal'],
  ['GET', '/api/chat'],
  ['GET', '/api/no-such-route'],
] as const

for (const [method, path] of GUARDED_API_CALLS) {
  test(`signed-out ${method} ${path} answers 401 JSON, not a redirect`, async ({ request }) => {
    const response = await request.fetch(path, {
      method,
      ...(method === 'POST' ? { data: {} } : {}),
      maxRedirects: 0,
    })
    expect(response.status()).toBe(HTTP_UNAUTHORIZED)
    expect(response.headers()['location']).toBeUndefined()
    expect(response.headers()['cache-control']).toBe('no-store')
    expect(response.headers()['content-type']).toContain('application/json')
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })
}

test('a signed-out page request is redirected to /login with its address as callbackUrl', async ({
  request,
  baseURL,
}) => {
  const response = await request.get(CALENDAR_WEEK, { maxRedirects: 0 })
  expect(response.status()).toBe(HTTP_TEMPORARY_REDIRECT)
  const location = new URL(response.headers()['location'] ?? '', baseURL)
  expect(location.origin).toBe(new URL(baseURL ?? '').origin)
  expect(location.pathname).toBe('/login')
  expect(location.searchParams.get('callbackUrl')).toBe(CALENDAR_WEEK)
})

// #485: a server-action call gets a 401 its client can read, not the redirect
// Next's client cannot follow. Exactly `text/plain`, because only that content
// type reaches the caller as the error message (`SIGNED_OUT_ACTION_MESSAGE`).
test('a signed-out server-action call answers a plain-text 401, not a redirect', async ({
  request,
}) => {
  const response = await request.fetch(CALENDAR_WEEK, {
    method: 'POST',
    headers: { 'next-action': '7f3a9c', 'content-type': 'text/plain;charset=UTF-8' },
    data: '[]',
    maxRedirects: 0,
  })
  expect(response.status()).toBe(HTTP_UNAUTHORIZED)
  expect(response.headers()['location']).toBeUndefined()
  expect(response.headers()['cache-control']).toBe('no-store')
  expect(response.headers()['content-type']).toBe('text/plain')
  expect(await response.text()).toBe('Unauthorized')
})

test('a page address the login page would refuse is not carried', async ({ request, baseURL }) => {
  // An encoded backslash in the path survives every client's URL serialising,
  // unlike a raw `//` in the query, which is re-serialised (percent-encoded)
  // into a harmless query the login page accepts (the unit tests hold that case).
  const response = await request.get('/calendar/a%5Cb', { maxRedirects: 0 })
  expect(response.status()).toBe(HTTP_TEMPORARY_REDIRECT)
  const location = new URL(response.headers()['location'] ?? '', baseURL)
  expect(location.pathname).toBe('/login')
  expect(location.search).toBe('')
})

test('the login page keeps the page a visitor was sent from', async ({ page }) => {
  await page.goto(CALENDAR_WEEK)
  await expect(page).toHaveURL(/\/login\?callbackUrl=/)
  await expect(page.locator('input[name="callbackUrl"]')).toHaveValue(CALENDAR_WEEK)
})

for (const unsafe of [
  'https://evil.example/calendar',
  '//evil.example/calendar',
  '/\\evil.example/calendar',
  'javascript:alert(1)',
  '/calendar?next=https://evil.example',
  '/api/auth/signout',
  '/login?callbackUrl=%2Fcalendar',
]) {
  test(`the login page drops the callbackUrl ${unsafe}`, async ({ page }) => {
    await page.goto(`/login?${new URLSearchParams({ callbackUrl: unsafe }).toString()}`)
    await expect(page.locator('input[name="callbackUrl"]')).toHaveValue('/')
  })
}
