import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'

// cybond-specs#35: the top bar's left flank shows one quote at a time from sm
// up, and a tap shows the next. Happy-dom does no layout, so whether it shows,
// stays on one line and leaves search centred is measured here.
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const PHONE_VIEWPORT = { width: 375, height: 812 }
const NEXT_QUOTE = /\(Next quote\)$/
// Sub-pixel layout rounding allowance when comparing centres and edges.
const EDGE_TOLERANCE_PX = 1
const THEMES = ['light', 'dark'] as const
const AXE_SETTLE_TIMEOUT_MS = 10_000

function calendarUrl(): string {
  return `/calendar?view=week&date=${new Date().toISOString().slice(0, 10)}`
}

/** The quote button, once hydrated: its line turns opaque only after the session's rotation is in. */
async function hydratedQuote(page: Page): Promise<Locator> {
  const quote = page.getByRole('banner').getByRole('button', { name: NEXT_QUOTE })
  await expect(quote.locator('span')).toHaveClass(/\bopacity-100\b/)
  return quote
}

async function headerOverflows(page: Page): Promise<boolean> {
  return page.getByRole('banner').evaluate((header) => header.scrollWidth > header.clientWidth + 1)
}

test.describe('desktop', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('shows one whole quote on a single line, beside a centred search', async ({ page }) => {
    await page.goto(calendarUrl())
    const quote = await hydratedQuote(page)
    await expect(quote).toBeVisible()

    const name = (await quote.getAttribute('aria-label')) ?? ''
    expect(await quote.getAttribute('title')).toBe(name.replace(/ \(Next quote\)$/, ''))
    const line = quote.locator('span')
    const lineHeight = await line.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight))
    expect((await line.boundingBox())?.height ?? 0).toBeLessThanOrEqual(
      lineHeight + EDGE_TOLERANCE_PX,
    )

    const banner = page.getByRole('banner')
    const header = await banner.boundingBox()
    // The middle grid cell, which holds search (its input starts after an icon).
    const search = await banner.locator(':scope > :nth-child(2)').boundingBox()
    if (!header || !search) throw new Error('header or search has no box')
    await expect(
      banner.locator(':scope > :nth-child(2)').getByRole('combobox', { name: 'Global search' }),
    ).toBeVisible()
    // Equal 1fr flanks put the middle cell's centre on the header's centre.
    const headerCentre = header.x + header.width / 2
    expect(Math.abs(search.x + search.width / 2 - headerCentre)).toBeLessThanOrEqual(
      EDGE_TOLERANCE_PX * 2,
    )
    const quoteBox = await quote.boundingBox()
    expect((quoteBox?.x ?? 0) + (quoteBox?.width ?? 0)).toBeLessThanOrEqual(
      search.x + EDGE_TOLERANCE_PX,
    )
    expect(await headerOverflows(page)).toBe(false)
  })

  test('a tap shows the next quote', async ({ page }) => {
    await page.goto(calendarUrl())
    const quote = await hydratedQuote(page)
    const before = await quote.getAttribute('aria-label')

    await quote.click()
    await expect(quote).not.toHaveAttribute('aria-label', before ?? '')
    await expect(quote).toHaveAccessibleName(NEXT_QUOTE)
  })

  for (const theme of THEMES) {
    test(`the top bar has no axe violations in the ${theme} theme`, async ({ page }) => {
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto(calendarUrl())
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await hydratedQuote(page)
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: AXE_SETTLE_TIMEOUT_MS,
      })
    })
  }
})

test.describe('phone', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('hides the quote, so search keeps the bar', async ({ page }) => {
    await page.goto(calendarUrl())
    await expect(page.getByRole('combobox', { name: 'Global search' })).toBeVisible()
    await expect(page.getByRole('button', { name: NEXT_QUOTE })).toBeHidden()
    expect(await headerOverflows(page)).toBe(false)
  })
})
