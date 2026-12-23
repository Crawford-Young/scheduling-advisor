import { test, expect, type Locator } from '@playwright/test'
import { axeViolations } from './support/axe'

// cybond-specs#56: the public home in both themes at desktop and phone width,
// the app's own typeface, and full tap targets on the policy pages' way back.
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 375, height: 812 },
] as const
const SHORT_PHONE = { width: 320, height: 568 } as const
const THEMES = ['light', 'dark'] as const
const MIN_TAP_PX = 44
const SETTLE_TIMEOUT_MS = 10_000
// `next dev` may compile the route for the first time here.
const COLD_ROUTE_TIMEOUT_MS = 90_000

// Retried: MagneticButton remounts its link once it knows the pointer can hover,
// and a link measured in that moment has no box.
async function expectTapTarget(link: Locator): Promise<void> {
  await expect
    .poll(async () => (await link.boundingBox())?.height ?? 0)
    .toBeGreaterThanOrEqual(MIN_TAP_PX)
}

for (const viewport of VIEWPORTS) {
  for (const theme of THEMES) {
    test(`/ fits ${viewport.width}px with no axe violations in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.setViewportSize(viewport)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto('/')
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      const cta = page.getByRole('link', { name: 'Continue with Google' })
      await expect(cta).toBeInViewport()
      await expectTapTarget(cta)
      for (const name of ['Sign in', 'Privacy', 'Terms']) {
        await expectTapTarget(page.getByRole('link', { name, exact: true }))
      }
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
  test(`${path} switches theme from its toggle and keeps the choice`, async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    // Short enough that the /login column reaches up to its toggle.
    await page.setViewportSize(SHORT_PHONE)
    await page.addInitScript(() => {
      if (!window.localStorage.getItem('theme')) window.localStorage.setItem('theme', 'dark')
    })
    await page.goto(path)
    const toggle = page.getByRole('button', { name: 'Toggle theme' })
    await expectTapTarget(toggle)
    // The icon is drawn only after hydration, when a press works.
    await expect(toggle.locator('svg')).toBeVisible()
    await toggle.click()
    await expect(page.locator('html')).toHaveClass(/\blight\b/)
    await page.reload()
    await expect(page.locator('html')).toHaveClass(/\blight\b/)
  })
}

test('text is set in Geist, and font-mono in Geist Mono', async ({ page }) => {
  await page.goto('/login')
  const [sans, mono] = await page.evaluate(() => {
    const probe = document.createElement('code')
    probe.style.fontFamily = 'var(--font-mono)'
    document.body.append(probe)
    const families = [document.body, probe].map((node) => getComputedStyle(node).fontFamily)
    probe.remove()
    return families
  })
  expect(sans).toMatch(/^"?Geist"?,/)
  expect(mono).toMatch(/^"?Geist Mono"?,/)
})

for (const path of ['/privacy', '/terms']) {
  test(`${path} leads back home through a full tap target`, async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.goto(path)
    const back = page.getByRole('link', { name: 'Back to Cybond' })
    await expectTapTarget(back)
    await back.click()
    await expect(page).toHaveURL(/\/$/, { timeout: COLD_ROUTE_TIMEOUT_MS })
  })
}
