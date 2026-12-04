import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'

// #129: the seeded user has no plan, so People, Habits and Reflections end
// with one AdSense unit and its loader; other pages carry neither. Google is
// blocked here so the spec is hermetic: what it checks is our markup, the
// one push per mount (dev runs StrictMode) and the unfilled collapse.
const AD_SLOT = 'ins.adsbygoogle'
const LOADER = 'script[src*="pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"]'
const CYBOND_SLOT = '2520849293'
// Each page's h1: once it shows, the streamed page has replaced its loading
// state (until then the content waits in a hidden streaming container).
const HEADINGS: Readonly<Record<string, string>> = {
  '/feed': 'People',
  '/habits': 'Habits',
  '/reflections': 'Reflections',
  '/calendar': 'Calendar',
}

async function openPage(page: Page, path: string): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { level: 1, name: HEADINGS[path] })).toBeVisible()
}

test.beforeEach(async ({ page }) => {
  await page.route(/googlesyndication\.com|doubleclick\.net|googletagservices\.com/, (route) =>
    route.abort(),
  )
})

for (const path of ['/feed', '/habits', '/reflections']) {
  test(`${path}: a free member gets one ad unit and the loader`, async ({ page }) => {
    await openPage(page, path)
    const slot = page.locator(AD_SLOT)
    await expect(slot).toHaveCount(1)
    await expect(slot).toHaveAttribute('data-ad-slot', CYBOND_SLOT)
    await expect(page.locator(LOADER)).toHaveCount(1)
    await expect
      .poll(() => page.evaluate(() => (window.adsbygoogle as unknown[] | undefined)?.length))
      .toBe(1)
  })
}

test('a unit takes no space until filled, and the section gap comes with the ad', async ({
  page,
}) => {
  await openPage(page, '/habits')
  const slot = page.locator(AD_SLOT)
  await expect(slot).toHaveCount(1)
  const box = (): Promise<{ height: number; marginTop: string; marginBottom: string }> =>
    slot.evaluate((ins) => ({
      height: ins.getBoundingClientRect().height,
      marginTop: getComputedStyle(ins).marginTop,
      marginBottom: getComputedStyle(ins).marginBottom,
    }))
  // The loader is blocked, as an ad blocker would: no dead space is left behind.
  expect(await box()).toEqual({ height: 0, marginTop: '0px', marginBottom: '0px' })
  await slot.evaluate((ins) => ins.setAttribute('data-ad-status', 'filled'))
  // 80 px below a filled ad keeps the floating Cy button (56 px + 24 px inset) off it.
  const filled = await box()
  expect(filled.marginTop).toBe('40px')
  expect(filled.marginBottom).toBe('80px')
})

test('an unfilled unit collapses to nothing', async ({ page }) => {
  await openPage(page, '/habits')
  const slot = page.locator(AD_SLOT)
  await expect(slot).toHaveCount(1)
  await slot.evaluate((ins) => ins.setAttribute('data-ad-status', 'unfilled'))
  await expect(slot).toBeHidden()
})

test('/calendar carries no ad unit and no loader', async ({ page }) => {
  await openPage(page, '/calendar')
  await expect(page.locator(AD_SLOT)).toHaveCount(0)
  await expect(page.locator(LOADER)).toHaveCount(0)
})
