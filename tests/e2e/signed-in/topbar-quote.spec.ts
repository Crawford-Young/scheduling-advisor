import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { CHAT_FIXTURE_ID } from '../support/database'
import { SEEDED_SESSION_EVENT_ID } from '../support/e2e-config'

// cybond-specs#35: a slim quote line sits directly under the top bar on every
// main screen from md, and never on a phone or a focused flow. Happy-dom does no
// layout, so where it sits, how many lines a quote takes and whether a swap
// moves the page are measured here.
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
// md, where the strip first shows: the narrowest it gets, beside the sidebar.
const TABLET_VIEWPORT = { width: 768, height: 900 }
const PHONE_VIEWPORT = { width: 375, height: 812 }
const NEXT_QUOTE = /\(Next quote\)$/
// Sub-pixel layout rounding allowance when comparing edges.
const EDGE_TOLERANCE_PX = 1
// Measured at text-xs in the app's system-ui font stack: at 1280 every line fits on one; at 768, beside the sidebar, every line fits in two
// (QUOTE_LABEL_MAX_LENGTH in src/lib/quotes.ts keeps it so).
const DESKTOP_MAX_LINES = 1
const TABLET_MAX_LINES = 2
// Taps that walk the rotation while watching the page's top edge.
const TAPS_FOR_SHIFT_CHECK = 12
const THEMES = ['light', 'dark'] as const
const AXE_SETTLE_TIMEOUT_MS = 10_000

function calendarUrl(): string {
  return `/calendar?view=week&date=${new Date().toISOString().slice(0, 10)}`
}

/** The quote button, once hydrated: its line turns opaque only after the session's rotation is in. */
async function hydratedQuote(page: Page): Promise<Locator> {
  const quote = page.getByRole('button', { name: NEXT_QUOTE })
  await expect(quote.locator(':scope > span').last()).toHaveClass(/\bopacity-100\b/)
  return quote
}

async function top(locator: Locator): Promise<number> {
  return locator.evaluate((el) => el.getBoundingClientRect().top)
}

/** The tallest line any quote takes at this width, from the stacked sizer, in lines. */
async function mostLines(quote: Locator): Promise<number> {
  return quote.evaluate((button) => {
    const sizer = button.firstElementChild as HTMLElement
    const lineHeight = parseFloat(getComputedStyle(sizer).lineHeight)
    const heights = Array.from(sizer.children, (line) => line.getBoundingClientRect().height)
    return Math.round(Math.max(...heights) / lineHeight)
  })
}

/** Sits flush under the banner, spans the column, and the page starts below it. */
async function expectUnderTopBar(page: Page, quote: Locator): Promise<void> {
  const line = page.locator('[data-quote-line]')
  const banner = await page.getByRole('banner').boundingBox()
  const box = await line.boundingBox()
  const main = await page.getByRole('main').boundingBox()
  if (!banner || !box || !main) throw new Error('banner, quote line or main has no box')
  expect(Math.abs(box.y - (banner.y + banner.height))).toBeLessThanOrEqual(EDGE_TOLERANCE_PX)
  expect(Math.abs(box.x - banner.x)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX)
  expect(Math.abs(box.width - banner.width)).toBeLessThanOrEqual(EDGE_TOLERANCE_PX)
  expect(Math.abs(main.y - (box.y + box.height))).toBeLessThanOrEqual(EDGE_TOLERANCE_PX)
  // The whole quote and author is on show, not cut off.
  const clipped = await quote.evaluate((button) => {
    const shown = button.lastElementChild as HTMLElement
    return shown.scrollWidth > shown.clientWidth || shown.scrollHeight > shown.clientHeight + 1
  })
  expect(clipped).toBe(false)
}

/** Tapping through quotes never moves the page under the line. */
async function expectNoShift(page: Page, quote: Locator): Promise<void> {
  const main = page.getByRole('main')
  const before = await top(main)
  for (let tap = 0; tap < TAPS_FOR_SHIFT_CHECK; tap++) {
    const name = await quote.getAttribute('aria-label')
    await quote.click()
    await expect(quote).not.toHaveAttribute('aria-label', name ?? '')
    expect(await top(main)).toBe(before)
  }
}

async function headerOverflows(page: Page): Promise<boolean> {
  return page.getByRole('banner').evaluate((header) => header.scrollWidth > header.clientWidth + 1)
}

test.describe('desktop', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('shows the whole quote on one line under the top bar, which keeps its old layout', async ({
    page,
  }) => {
    await page.goto(calendarUrl())
    const quote = await hydratedQuote(page)
    await expect(quote).toBeVisible()
    await expectUnderTopBar(page, quote)
    expect(await mostLines(quote)).toBeLessThanOrEqual(DESKTOP_MAX_LINES)

    // The top bar is back to an empty left flank, a centred search and the chips.
    const banner = page.getByRole('banner')
    await expect(banner.getByRole('button', { name: NEXT_QUOTE })).toHaveCount(0)
    const header = await banner.boundingBox()
    const search = await banner.locator(':scope > :nth-child(2)').boundingBox()
    if (!header || !search) throw new Error('header or search has no box')
    expect(header.height).toBe(48)
    const headerCentre = header.x + header.width / 2
    expect(Math.abs(search.x + search.width / 2 - headerCentre)).toBeLessThanOrEqual(
      EDGE_TOLERANCE_PX * 2,
    )
    expect(await headerOverflows(page)).toBe(false)
  })

  test('a tap shows the next quote and the page never moves', async ({ page }) => {
    await page.goto('/events')
    const quote = await hydratedQuote(page)
    await expectNoShift(page, quote)
    await expect(quote).toHaveAccessibleName(NEXT_QUOTE)
  })

  for (const path of [`/chat/${CHAT_FIXTURE_ID}`, `/sessions/${SEEDED_SESSION_EVENT_ID}`]) {
    test(`stays out of the focused flow at ${path}`, async ({ page }) => {
      await page.goto(path)
      await expect(page.getByRole('combobox', { name: 'Global search' })).toBeVisible()
      await expect(page.getByRole('main')).toBeVisible()
      await expect(page.getByRole('button', { name: NEXT_QUOTE })).toHaveCount(0)
      await expect(page.locator('[data-quote-line]')).toHaveCount(0)
      // The page starts right under the top bar.
      const banner = await page.getByRole('banner').boundingBox()
      const main = await page.getByRole('main').boundingBox()
      if (!banner || !main) throw new Error('banner or main has no box')
      expect(Math.abs(main.y - (banner.y + banner.height))).toBeLessThanOrEqual(EDGE_TOLERANCE_PX)
    })
  }

  for (const theme of THEMES) {
    test(`the top bar and quote line have no axe violations in the ${theme} theme`, async ({
      page,
    }) => {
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

  test('hides the quote, so the page starts right under the top bar', async ({ page }) => {
    await page.goto(calendarUrl())
    await expect(page.getByRole('combobox', { name: 'Global search' })).toBeVisible()
    await expect(page.locator('[data-quote-line]')).toBeHidden()
    await expect(page.getByRole('button', { name: NEXT_QUOTE })).toHaveCount(0)
    const banner = await page.getByRole('banner').boundingBox()
    const main = await page.getByRole('main').boundingBox()
    if (!banner || !main) throw new Error('banner or main has no box')
    expect(Math.abs(main.y - (banner.y + banner.height))).toBeLessThanOrEqual(EDGE_TOLERANCE_PX)
    expect(await headerOverflows(page)).toBe(false)
  })
})

test.describe('tablet', () => {
  test.use({ viewport: TABLET_VIEWPORT })

  test('shows the whole quote under the top bar, wrapped, and search keeps the bar', async ({
    page,
  }) => {
    await page.goto(calendarUrl())
    await expect(page.getByRole('combobox', { name: 'Global search' })).toBeVisible()
    const quote = await hydratedQuote(page)
    await expect(quote).toBeVisible()
    await expectUnderTopBar(page, quote)
    expect(await mostLines(quote)).toBeLessThanOrEqual(TABLET_MAX_LINES)
    expect(await headerOverflows(page)).toBe(false)
    await expectNoShift(page, quote)
  })
})
