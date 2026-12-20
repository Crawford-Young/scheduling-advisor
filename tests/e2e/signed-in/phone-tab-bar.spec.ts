import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { TAB_BAR_HEIGHT_REM } from '@/lib/tab-bar'

// Owner phone QA: "can scroll under the bottom navigation ... are we using px
// instead of something more industry standard?" The tab bar's height is one
// rem-sized custom property (--tab-bar-height in globals.css) that the bar and
// the shell's bottom inset both read, so main's scroll region ends exactly at
// the bar's top at any viewport and any reader font size, and no editable
// control is small enough for iOS Safari to zoom the page on focus (it does so
// below a 16px font, and a zoomed page leaves the fixed bar behind).

interface PhoneCase {
  readonly name: string
  readonly viewport: { readonly width: number; readonly height: number }
  /** A reader's larger default font size, applied as the root font size. */
  readonly rootFontPx?: number
}

const DEFAULT_ROOT_FONT_PX = 16
const LARGE_TEXT_ROOT_FONT_PX = 20
const CASES: readonly PhoneCase[] = [
  { name: '375x667', viewport: { width: 375, height: 667 } },
  { name: '390x844', viewport: { width: 390, height: 844 } },
  {
    name: '375x667, large text',
    viewport: { width: 375, height: 667 },
    rootFontPx: LARGE_TEXT_ROOT_FONT_PX,
  },
]
// The bar is 4rem tall (plus the safe-area inset, zero in Chromium).
const BAR_HEIGHT_REM = TAB_BAR_HEIGHT_REM
// iOS Safari zooms the page when an editable control's font is under 16px.
const MIN_EDITABLE_FONT_PX = 16
// Layout rounds edges to fractions of a pixel; a whole pixel is a real overlap.
const SUBPIXEL_PX = 0.5
// Titles must not carry the date: a run that crosses midnight UTC would give
// each worker a different title, and Playwright then finds no such test.
const WEEK_ROUTE = '/calendar?view=week'
const ROUTES = [WEEK_ROUTE, '/events', '/settings', '/me']
const EDITABLE_ROUTES = ['/events', '/settings']

const TAB_BAR = 'nav[aria-label="Main"]'

/** The URL to open for a route; the week view is pinned to today, read at run time. */
function urlFor(route: string): string {
  if (route !== WEEK_ROUTE) return route
  return `${WEEK_ROUTE}&date=${new Date().toISOString().slice(0, 10)}`
}

interface Layout {
  readonly innerHeight: number
  readonly documentScrollHeight: number
  readonly rootFontPx: number
  readonly navTop: number
  readonly navBottom: number
  readonly navHeight: number
  readonly mainBottom: number
  readonly clippedLabels: number
}

async function measure(page: Page): Promise<Layout> {
  return page.evaluate((selector) => {
    const nav = document.querySelector(selector)!
    const main = document.querySelector('main')!
    const navBox = nav.getBoundingClientRect()
    return {
      innerHeight: window.innerHeight,
      documentScrollHeight: document.documentElement.scrollHeight,
      rootFontPx: parseFloat(getComputedStyle(document.documentElement).fontSize),
      navTop: navBox.top,
      navBottom: navBox.bottom,
      navHeight: navBox.height,
      mainBottom: main.getBoundingClientRect().bottom,
      clippedLabels: [...nav.querySelectorAll('a')].filter(
        (link) => link.scrollHeight > link.clientHeight,
      ).length,
    }
  }, TAB_BAR)
}

for (const phone of CASES) {
  test.describe(`phone ${phone.name}`, () => {
    test.use({ viewport: phone.viewport })

    for (const route of ROUTES) {
      test(`${route}: main's scroll region ends at the tab bar's top`, async ({ page }) => {
        await page.goto(urlFor(route))
        await expect(page.locator(TAB_BAR)).toBeVisible()
        if (phone.rootFontPx !== undefined) {
          await page.addStyleTag({ content: `html { font-size: ${phone.rootFontPx}px; }` })
        }
        const layout = await measure(page)
        const rootFontPx = phone.rootFontPx ?? DEFAULT_ROOT_FONT_PX
        expect(layout.rootFontPx).toBe(rootFontPx)
        // The document itself never scrolls: main is the only scroller.
        expect(layout.documentScrollHeight).toBeLessThanOrEqual(layout.innerHeight)
        // The bar sits on the viewport bottom and grows with the font size.
        expect(Math.abs(layout.navBottom - layout.innerHeight)).toBeLessThanOrEqual(SUBPIXEL_PX)
        expect(layout.navHeight).toBeGreaterThanOrEqual(BAR_HEIGHT_REM * rootFontPx - SUBPIXEL_PX)
        expect(layout.clippedLabels).toBe(0)
        // main clips its content, so ending at the bar's top keeps it all above.
        expect(layout.mainBottom).toBeLessThanOrEqual(layout.navTop + SUBPIXEL_PX)
      })
    }
  })
}

test.describe('phone 375x667 editable controls', () => {
  test.use({ viewport: { width: 375, height: 667 } })

  for (const route of EDITABLE_ROUTES) {
    test(`${route}: no control is small enough for iOS to zoom the page on focus`, async ({
      page,
    }) => {
      await page.goto(route)
      await expect(page.locator(TAB_BAR)).toBeVisible()
      const sizes = await page.evaluate(() =>
        [...document.querySelectorAll('input, textarea, select')]
          .filter((el) => el.getClientRects().length > 0)
          .map((el) => parseFloat(getComputedStyle(el).fontSize)),
      )
      expect(sizes.length).toBeGreaterThan(0)
      expect(Math.min(...sizes)).toBeGreaterThanOrEqual(MIN_EDITABLE_FONT_PX)
    })
  }
})
