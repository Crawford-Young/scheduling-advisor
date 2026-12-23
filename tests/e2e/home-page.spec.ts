import { test, expect } from '@playwright/test'
import { axeViolations } from './support/axe'

// A link press navigates to /login, a route `next dev` may compile for the first time
// right then: the 5 s default for an expectation is shorter than that compile.
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const

test.describe('Home page', () => {
  test('signed-out visitor gets the public home page at /', async ({ page, request }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    expect((await request.get('/', { maxRedirects: 0 })).status()).toBe(200)
    await page.goto('/')
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('heading', { name: 'Cybond', level: 1 })).toBeVisible()
    await expect(page.getByRole('heading', { name: /google calendar/i, level: 2 })).toBeVisible()
    await expect(page.getByRole('link', { name: /privacy/i })).toHaveAttribute('href', '/privacy')
    await expect(page.getByRole('link', { name: /terms/i })).toHaveAttribute('href', '/terms')
    await page.getByRole('link', { name: /sign in/i }).click()
    await expect(page).toHaveURL(/\/login/, { timeout: COLD_ROUTE_TIMEOUT_MS })
  })

  for (const theme of ['light', 'dark'] as const) {
    for (const viewport of VIEWPORTS) {
      test(`/ fits and has no axe violations at ${viewport.width}px in the ${theme} theme`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport)
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        await page.goto('/')
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        await expect(page.getByRole('link', { name: 'Continue with Google' })).toBeInViewport()
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        )
        expect(overflow).toBe(0)
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  }

  for (const path of ['/', '/login']) {
    test(`the theme button on ${path} switches the theme and a reload keeps it`, async ({
      page,
    }) => {
      await page.goto(path)
      const html = page.locator('html')
      await expect(html).toHaveClass(/\bdark\b/)
      // Pressed until it takes: before hydration the button is there but does nothing.
      await expect(async () => {
        await page.getByRole('button', { name: 'Toggle theme' }).click()
        await expect(html).toHaveClass(/\blight\b/, { timeout: 1_000 })
      }).toPass({ timeout: SETTLE_TIMEOUT_MS })
      await page.reload()
      await expect(html).toHaveClass(/\blight\b/)
    })
  }

  test('unauthenticated user redirected to login from /friends', async ({ page }) => {
    await page.goto('/friends')
    await expect(page).toHaveURL(/\/login/)
  })

  test('unauthenticated user redirected to login from /calendar', async ({ page }) => {
    await page.goto('/calendar')
    await expect(page).toHaveURL(/\/login/)
  })

  test('unauthenticated user redirected to login from a session page', async ({ page }) => {
    await page.goto('/sessions/00000000-0000-0000-0000-000000000000')
    await expect(page).toHaveURL(/\/login/)
  })

  test('unauthenticated user redirected to login from /events', async ({ page }) => {
    await page.goto('/events')
    await expect(page).toHaveURL(/\/login/)
  })

  // /activities became /habits (habits slice 2), which became /events
  // (cybond-specs#30): permanent redirects that keep the query, so an old
  // ?edit= deep link still lands on the series editor.
  for (const path of ['/habits', '/activities']) {
    test(`${path} permanently redirects to /events, keeping the query`, async ({ request }) => {
      const response = await request.get(`${path}?edit=abc`, { maxRedirects: 0 })
      expect(response.status()).toBe(308)
      expect(response.headers()['location']).toBe('/events?edit=abc')
    })
  }

  // Goals/Tasks were unified into /activities (Wave 2), since renamed /habits
  // and then /events (which is why neither is in this list). /goals is a real
  // route again since cybond-specs#39 (signed-in, behind the proxy), so only
  // /tasks stays removed. These used to
  // assert a redirect to /login, because the auth proxy's catch-all matcher
  // swallowed every unrouted path and a 404 was genuinely unobservable — the
  // assertion was encoding that soft-404 bug as the expected behavior. The
  // AdSense compliance wave narrowed the matcher to an allow-list, so a removed
  // route now reaches Next's own 404 handler and this can assert removal
  // directly instead of standing in for it.
  for (const route of ['/tasks']) {
    test(`removed route ${route} returns a real 404`, async ({ request }) => {
      expect((await request.get(route)).status()).toBe(404)
    })
  }

  test('unauthenticated user redirected to login from /settings', async ({ page }) => {
    await page.goto('/settings')
    await expect(page).toHaveURL(/\/login/)
  })

  test('unauthenticated user redirected to login from /tokens', async ({ page }) => {
    await page.goto('/tokens')
    await expect(page).toHaveURL(/\/login/)
  })

  test('unauthenticated user redirected to login from /upgrade', async ({ page }) => {
    await page.goto('/upgrade')
    await expect(page).toHaveURL(/\/login/)
  })

  test('login page shows app name and Google sign-in', async ({ page }) => {
    await page.goto('/login')
    // The heading role is the stable handle for the app name.
    await expect(page.getByRole('heading', { name: 'Cybond' })).toBeVisible()
    await expect(page.getByRole('button', { name: /Continue with Google/i })).toBeVisible()
  })

  test('login page has no obvious accessibility violations', async ({ page }) => {
    await page.goto('/login')
    const main = page.locator('main')
    await expect(main).toBeVisible()
    // Ensure no elements with empty alt text on images
    const images = page.locator('img')
    for (const img of await images.all()) {
      const alt = await img.getAttribute('alt')
      expect(alt).not.toBeNull()
    }
  })
})
