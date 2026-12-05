import { createRequire } from 'node:module'
import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { seedAccessibilityFixtures } from '../support/database'
import { SIGNED_IN_ENABLED } from '../support/e2e-config'

// cybond-specs#11 WP4: the status tones moved from raw palette classes to the
// library's tone-as-text tokens. jsdom/happy-dom compute no contrast, so the
// proof is axe in a real browser, on each touched view, in BOTH themes.
const ROUTES = [
  { path: '/habits', ready: 'E2E completed errand' },
  { path: '/reflections', ready: 'Planning the week' },
  { path: '/tokens', ready: 'Cy chat' },
  { path: '/settings', ready: 'Show intro animation' },
] as const
const THEMES = ['light', 'dark'] as const
const WCAG_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']
// A first visit to a route the setup does not warm compiles it on the dev server.
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// Tall enough that the habit dialog's sticky footer never covers the day pills.
const TALL_VIEWPORT = { width: 1280, height: 1100 }
const PILL_PX = 32

// axe-core ships with jest-axe (a dev dependency already), resolved from there
// because pnpm does not hoist it to the root.
const fromJestAxe = createRequire(createRequire(import.meta.url).resolve('jest-axe'))
const AXE_SOURCE = fromJestAxe.resolve('axe-core/axe.min.js')

interface AxeViolation {
  readonly id: string
  readonly nodes: readonly { readonly target: readonly string[] }[]
}

async function axeViolations(page: Page): Promise<string[]> {
  if (!(await page.evaluate(() => 'axe' in window))) await page.addScriptTag({ path: AXE_SOURCE })
  const violations = await page.evaluate(async (tags) => {
    const axe = (window as unknown as { axe: { run: (...args: unknown[]) => Promise<unknown> } })
      .axe
    const result = (await axe.run(document, { runOnly: { type: 'tag', values: tags } })) as {
      violations: AxeViolation[]
    }
    return result.violations.map((v) => ({
      id: v.id,
      nodes: v.nodes.map((n) => ({ target: n.target })),
    }))
  }, WCAG_AA_TAGS)
  return violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(' ')}`))
}

// Signed out (no E2E_PG_URL) the fixture skips every test; there is no database to seed.
test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedAccessibilityFixtures()
})

for (const theme of THEMES) {
  for (const { path, ready } of ROUTES) {
    test(`${path} has no WCAG AA axe violations, contrast included, in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      // Seed the theme explicitly for both sides; never rely on the app default.
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto(path)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(page.getByText(ready, { exact: true }).first()).toBeVisible()
      // Retried briefly: an element still mid reveal-fade reads as low contrast
      // (seen once on /habits); a real violation persists and fails.
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }

  // The Save confirmation only exists after a save: it was emerald-400 text,
  // 1.8:1 on the light card.
  test(`/settings "Profile saved." meets WCAG AA contrast in the ${theme} theme`, async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto('/settings')
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    const bio = page.getByLabel('Bio')
    // Retried: a fill before hydration is overwritten by the client render.
    await expect(async () => {
      await bio.fill(`Bio for the ${theme} contrast check`)
      await expect(page.getByRole('button', { name: 'Save profile' })).toBeEnabled({
        timeout: 1_000,
      })
    }).toPass()
    await page.getByRole('button', { name: 'Save profile' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Profile saved.' })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}

// The weekday pills stay 32px circles; a centred 40px ::after takes the
// pointer 4px past each edge, and the 8px gap means neighbours never overlap:
// 3px left of Monday is Monday, 5px left is Sunday's overhang.
test('the Repeat day pills take a tap up to 4px outside their circle', async ({ page }) => {
  await page.setViewportSize(TALL_VIEWPORT)
  await page.goto('/habits')
  await page.getByRole('button', { name: 'New habit' }).click()
  const monday = page.getByRole('group', { name: 'Repeat days' }).getByRole('button', {
    name: 'Monday',
  })
  await monday.scrollIntoViewIfNeeded()
  const box = await monday.boundingBox()
  if (box === null) throw new Error('Monday pill has no box')
  expect(box.width).toBe(PILL_PX)
  const labelAt = (dx: number): Promise<string | null | undefined> =>
    page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label'),
      { x: box.x + dx, y: box.y + box.height / 2 },
    )
  expect(await labelAt(-3)).toBe('Monday')
  expect(await labelAt(PILL_PX + 3)).toBe('Monday')
  expect(await labelAt(-5)).toBe('Sunday')
})
