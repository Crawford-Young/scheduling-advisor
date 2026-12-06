import { test, expect, type Page } from '@playwright/test'

import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'

// The intro splash plays only on app pages (#128); the public pages and the
// 404 render in the root layout, which has no splash, so their content is the
// top element from the first paint (#117). Every test here runs in a fresh
// context: a first visit, the case where the <head> gate marks the load.

async function headingIsTopElement(page: Page): Promise<boolean> {
  return page
    .getByRole('heading', { level: 1 })
    .first()
    .evaluate((heading) => {
      const box = heading.getBoundingClientRect()
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      return top !== null && heading.contains(top)
    })
}

for (const path of ['/definitely-not-a-real-page', '/', '/login']) {
  test(`a first visit to ${path} is never covered by the intro`, async ({ page }) => {
    await page.goto(path)
    // The gate did mark this first load; the page simply has no splash.
    await expect(page.locator('html')).toHaveAttribute('data-intro', 'pending')
    await expect(page.locator('[data-intro-cover]')).toHaveCount(0)
    // One-shot evaluates are not retried, and the dev server can reload a page
    // it has just compiled, destroying their execution context: retry them.
    await expect(async () => {
      expect(await headingIsTopElement(page)).toBe(true)
      // Not used up here: the intro still plays on the first app page.
      expect(await page.evaluate((key) => localStorage.getItem(key), INTRO_STORAGE_KEY)).toBeNull()
    }).toPass()
  })
}

test('the gate never marks a load under prefers-reduced-motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/login')
  await expect(page.locator('html')).not.toHaveAttribute('data-intro', /.*/)
})

test('the gate leaves a repeat visit unmarked', async ({ page, context }) => {
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
  await page.goto('/login')
  await expect(page.locator('html')).not.toHaveAttribute('data-intro', /.*/)
})
