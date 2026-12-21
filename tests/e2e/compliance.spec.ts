import { test, expect } from '@playwright/test'

import { ADSENSE_PUBLISHER_ID } from '@/lib/adsense'
import { SITE_URL } from '@/lib/site-routes'

const PUBLISHER_LINE = 'google.com, pub-4628379278051632, DIRECT, f08c47fec0942fa0'

test('ads.txt serves the publisher line as plain text', async ({ request }) => {
  const response = await request.get('/ads.txt')
  expect(response.status()).toBe(200)
  expect(response.headers()['content-type']).toContain('text/plain')
  expect(await response.text()).toContain(PUBLISHER_LINE)
})

test('robots.txt is served and references the sitemap', async ({ request }) => {
  const response = await request.get('/robots.txt')
  expect(response.status()).toBe(200)
  expect(await response.text()).toContain('Sitemap:')
})

test('robots.txt keeps crawlers out of the authenticated app', async ({ request }) => {
  const body = await (await request.get('/robots.txt')).text()
  for (const segment of ['/calendar', '/settings', '/friends', '/api/']) {
    expect(body).toContain(`Disallow: ${segment}`)
  }
})

test('sitemap.xml is served and lists the public home and privacy pages', async ({ request }) => {
  const response = await request.get('/sitemap.xml')
  expect(response.status()).toBe(200)
  const body = await response.text()
  expect(body).toContain('/privacy')
  expect(body).toContain(`<loc>${SITE_URL}/</loc>`)
})

test('sitemap.xml never advertises an authenticated route', async ({ request }) => {
  const body = await (await request.get('/sitemap.xml')).text()
  expect(body).not.toContain('/calendar')
  expect(body).not.toContain('/friends')
})

test('privacy page is reachable', async ({ page }) => {
  await page.goto('/privacy')
  await expect(page.getByRole('heading', { name: /privacy policy/i, level: 1 })).toBeVisible()
})

test('terms page is reachable', async ({ page }) => {
  await page.goto('/terms')
  await expect(page.getByRole('heading', { name: /terms of service/i, level: 1 })).toBeVisible()
})

// The policy pages must be reachable by following links, not only by typing the
// URL — AdSense review crawls the live site. A signed-out visitor can reach
// both / (the public home) and /login, and each carries these links.
test('the policy pages are reachable from the public home page', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveURL(/\/$/)
  await page.getByRole('link', { name: /privacy/i }).click()
  await expect(page).toHaveURL('/privacy')

  await page.goto('/')
  await expect(page).toHaveURL(/\/$/)
  await page.getByRole('link', { name: /terms/i }).click()
  await expect(page).toHaveURL('/terms')
})

test('the policy pages are reachable from the login page', async ({ page }) => {
  await page.goto('/login')
  await page.getByRole('link', { name: 'Privacy', exact: true }).click()
  await expect(page).toHaveURL('/privacy')

  await page.goto('/login')
  await page.getByRole('link', { name: 'Terms', exact: true }).click()
  await expect(page).toHaveURL('/terms')
})

// The two regression guards for the narrowed proxy matcher. Before it, every
// path returned HTTP 200 and served the app shell — an infinite soft-404
// surface, and no reachable ads.txt. This test fails if a future wave widens
// the matcher back into a catch-all.
test('unknown paths return a real 404 status', async ({ request }) => {
  expect((await request.get('/definitely-not-a-real-page')).status()).toBe(404)
})

// ...and this one fails if it is narrowed so far that authenticated surfaces leak.
test('protected routes still redirect to login', async ({ page }) => {
  await page.goto('/calendar')
  await expect(page).toHaveURL(/\/login/)
})

// Expected values are built from SITE_URL, never from baseURL: the same spec
// runs against local dev and against production. Next renders the home page's
// URL as the bare origin, with no trailing slash.
interface PublicPage {
  readonly path: string
  readonly url: string
}

const PUBLIC_PAGES: readonly PublicPage[] = [
  { path: '/', url: SITE_URL },
  { path: '/login', url: `${SITE_URL}/login` },
  { path: '/privacy', url: `${SITE_URL}/privacy` },
  { path: '/terms', url: `${SITE_URL}/terms` },
]

for (const { path, url } of PUBLIC_PAGES) {
  test(`${path} declares its canonical URL and og:url on the canonical origin`, async ({
    page,
  }) => {
    await page.goto(path)
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', url)
    await expect(page.locator('meta[property="og:url"]')).toHaveAttribute('content', url)
    await expect(page.locator('meta[property="og:site_name"]')).toHaveAttribute('content', 'Cybond')
  })

  // Raw HTML from the request fixture: no JavaScript runs, so this is what a
  // verifier fetching the page reads.
  test(`${path} serves the site-verification tag in its raw HTML`, async ({ request }) => {
    const html = await (await request.get(path)).text()
    const tag = `<meta name="google-adsense-account" content="ca-${ADSENSE_PUBLISHER_ID}"/>`
    expect(html).toContain(tag)
    // A verifier reads the head only; streamed metadata can land in the body.
    expect(html.indexOf(tag)).toBeLessThan(html.indexOf('</head>'))
  })
}

test('the four public pages have pairwise distinct titles', async ({ page }) => {
  const titles: string[] = []
  for (const { path } of PUBLIC_PAGES) {
    await page.goto(path)
    titles.push(await page.title())
  }
  expect(new Set(titles).size).toBe(PUBLIC_PAGES.length)
})

test('an unknown path answers 404 with a link home', async ({ page }) => {
  const response = await page.goto('/no-such-page-anywhere')
  expect(response?.status()).toBe(404)
  await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Back to Cybond' })).toHaveAttribute('href', '/')
})

// The raw HTML, as a crawler reads it: the default 404 served two titles.
test('an unknown path serves exactly one title', async ({ request }) => {
  const response = await request.get('/no-such-page-anywhere')
  expect(response.status()).toBe(404)
  expect((await response.text()).match(/<title>/g)).toHaveLength(1)
})

// Without JavaScript nothing animates in, so a block served in a hidden initial
// state (opacity 0) would stay invisible: everything must be visible as served.
test('the login page is fully visible with JavaScript disabled', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false })
  const page = await context.newPage()
  await page.goto('/login')
  await expect(page.getByRole('heading', { level: 1, name: 'Cybond' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Privacy', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Terms', exact: true })).toBeVisible()
  // toBeVisible counts an opacity-0 element as visible, so check opacity itself.
  const transparent = await page
    .locator('main *')
    .evaluateAll(
      (elements) => elements.filter((element) => getComputedStyle(element).opacity === '0').length,
    )
  expect(transparent).toBe(0)
  await context.close()
})

// The spec runs against dev (http) in the gate and against production (https)
// afterwards, so the expectation follows the base URL's scheme (#484).
test('the CSP carries upgrade-insecure-requests only on an https origin (#484)', async ({
  request,
  baseURL,
}) => {
  const csp = (await request.get('/login')).headers()['content-security-policy'] ?? ''
  expect(csp).toContain("frame-ancestors 'none'")
  if (new URL(baseURL ?? SITE_URL).protocol === 'http:') {
    expect(csp).not.toContain('upgrade-insecure-requests')
  } else {
    expect(csp).toContain('upgrade-insecure-requests')
  }
})
