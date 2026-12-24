import type { Locator, Page } from '@playwright/test'
import { settle } from '../support/settle'
import { test, expect } from '../support/signed-in'

// #129: the seeded user has no plan, so Events and Reflections end
// with one AdSense unit and its loader; other pages carry neither. The ad hosts
// are blocked for every signed-in spec (support/test.ts), so this one is
// hermetic: what it checks is our markup, the one push per mount (dev runs
// StrictMode) and the unfilled collapse.
const AD_SLOT = 'ins.adsbygoogle'
const LOADER = 'script[src*="pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"]'
const CYBOND_SLOT = '2520849293'
const PHONE = { width: 375, height: 667 } as const
// Each page's h1: once it shows, the streamed page has replaced its loading
// state (until then the content waits in a hidden streaming container).
const HEADINGS: Readonly<Record<string, string>> = {
  '/events': 'Events',
  '/reflections': 'Reflections',
  '/calendar': 'Calendar',
}

async function openPage(page: Page, path: string): Promise<void> {
  await page.goto(path)
  await expect(page.getByRole('heading', { level: 1, name: HEADINGS[path] })).toBeVisible()
}

// What a tap on the centre of the slot's iframe would land on.
function hitAtFrameCentre(
  slot: Locator,
): Promise<{ readonly frame: boolean; readonly slot: boolean }> {
  return slot.evaluate((ins) => {
    const frame = ins.querySelector('iframe')!
    // globals.css scrolls smoothly; the hit test needs the final position.
    frame.scrollIntoView({ block: 'center', behavior: 'instant' })
    const box = frame.getBoundingClientRect()
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
    return { frame: hit === frame, slot: hit === ins }
  })
}

for (const path of ['/events', '/reflections']) {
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

// Pixel geometry read off the real layout once the page column is scrolled to
// its end. Measured, not read from classes: only a real browser lays out where
// the scroll ends. The slot is the last child of the (app) shell's content
// wrapper, whose bottom padding (`md:pb-24`) is the space under it.
interface ScrollEndGeometry {
  readonly contentBottom: number
  readonly adTop: number
  readonly adBottom: number
  readonly unitHeight: number
  readonly scrollerBottom: number
  readonly viewportBottom: number
  readonly cyButtonTop: number
}

const TALL_CONTENT_PX = 3000
// A filled responsive unit is at least this tall; the spec stands in for Google.
const FILLED_AD_PX = 90
// The floating Cy button: 56 px tall, 24 px above the viewport's bottom edge.
const CY_BUTTON_CLEARANCE_PX = 80
const SECTION_GAP_PX = 40
// The shell's own bottom padding from md: the button's 80 px plus a 16 px gap.
const SHELL_BOTTOM_PX = 96

// Makes the page longer than the viewport (as a member with many events would
// see it), optionally stands in for AdSense's verdict, scrolls the page column
// to its end and measures.
async function measureAtScrollEnd(
  page: Page,
  adStatus: 'filled' | 'unfilled' | null,
): Promise<ScrollEndGeometry> {
  return page.evaluate(
    ({ status, tallPx, adPx }) => {
      const ins = document.querySelector<HTMLElement>('ins.adsbygoogle')
      const scroller = ins?.closest('main')
      const cyButton = document.querySelector('button[aria-label="Open Cy"]')
      if (!ins || !scroller || !cyButton) throw new Error('page shape changed')
      const tall = document.createElement('div')
      tall.style.height = `${tallPx}px`
      ins.before(tall)
      if (status) ins.setAttribute('data-ad-status', status)
      if (status === 'filled') ins.style.height = `${adPx}px`
      // globals.css scrolls smoothly; the measurement needs the end at once.
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'instant' })
      const ad = ins.getBoundingClientRect()
      return {
        contentBottom: tall.getBoundingClientRect().bottom,
        adTop: ad.top,
        adBottom: ad.bottom,
        unitHeight: ins.getBoundingClientRect().height,
        scrollerBottom: scroller.getBoundingClientRect().bottom,
        viewportBottom: window.innerHeight,
        cyButtonTop: cyButton.getBoundingClientRect().top,
      }
    },
    { status: adStatus, tallPx: TALL_CONTENT_PX, adPx: FILLED_AD_PX },
  )
}

test('a unit the loader never reached leaves no space at the end of a long page', async ({
  page,
}) => {
  await openPage(page, '/events')
  await expect(page.locator(AD_SLOT)).toHaveCount(1)
  // The loader is blocked, as an ad blocker would: no dead space is left behind,
  // only the shell's own bottom padding.
  const end = await measureAtScrollEnd(page, null)
  expect(end.unitHeight).toBe(0)
  expect(Math.abs(end.scrollerBottom - end.contentBottom - SHELL_BOTTOM_PX)).toBeLessThanOrEqual(1)
})

test('a filled unit at the end of a long page scrolls clear of the Cy button', async ({ page }) => {
  await openPage(page, '/events')
  await expect(page.locator(AD_SLOT)).toHaveCount(1)
  const end = await measureAtScrollEnd(page, 'filled')
  expect(end.adBottom - end.adTop).toBe(FILLED_AD_PX)
  // The section gap arrives with the ad.
  expect(end.adTop - end.contentBottom).toBe(SECTION_GAP_PX)
  expect(end.viewportBottom - end.adBottom).toBeGreaterThanOrEqual(CY_BUTTON_CLEARANCE_PX)
  expect(end.scrollerBottom - end.adBottom).toBeGreaterThanOrEqual(CY_BUTTON_CLEARANCE_PX)
  expect(end.cyButtonTop).toBeGreaterThanOrEqual(end.adBottom)
})

test('an unfilled unit at the end of a long page leaves no space', async ({ page }) => {
  await openPage(page, '/events')
  await expect(page.locator(AD_SLOT)).toHaveCount(1)
  const end = await measureAtScrollEnd(page, 'unfilled')
  expect(end.unitHeight).toBe(0)
  expect(Math.abs(end.scrollerBottom - end.contentBottom - SHELL_BOTTOM_PX)).toBeLessThanOrEqual(1)
})

// #152: once the loader runs, AdSense writes `height: auto !important` on every
// fixed-height ancestor of its slot, and `min-height: 0px !important` on one
// that has a min-height (measured live), which shrank the shell to its content
// and stopped `main` being the scroller. The spec stands in for both writes.
interface ShellGeometry {
  readonly rootHeight: number
  readonly mainBottom: number
  readonly mainScrolls: boolean
  readonly documentScrolls: boolean
  readonly viewportHeight: number
}

async function measureShellAfterAdSenseRewrite(
  page: Page,
  extraPx: number,
): Promise<ShellGeometry> {
  await openPage(page, '/events')
  await expect(page.locator(AD_SLOT)).toHaveCount(1)
  return page.evaluate((px) => {
    const ins = document.querySelector<HTMLElement>('ins.adsbygoogle')
    const main = ins?.closest('main')
    const root = main?.parentElement?.parentElement
    if (!ins || !main || !root) throw new Error('page shape changed')
    for (let el = ins.parentElement; el && el !== document.body; el = el.parentElement) {
      el.style.setProperty('height', 'auto', 'important')
      el.style.setProperty('min-height', '0px', 'important')
    }
    const extra = document.createElement('div')
    extra.style.height = `${px}px`
    ins.before(extra)
    return {
      rootHeight: root.getBoundingClientRect().height,
      mainBottom: main.getBoundingClientRect().bottom,
      mainScrolls: main.scrollHeight > main.clientHeight,
      documentScrolls: document.documentElement.scrollHeight > window.innerHeight,
      viewportHeight: window.innerHeight,
    }
  }, extraPx)
}

test('the shell keeps the viewport height after AdSense rewrites its ancestors', async ({
  page,
}) => {
  // The page as seeded: the shell shrank to its content here (698 of 800 px).
  const shell = await measureShellAfterAdSenseRewrite(page, 0)
  expect(shell.rootHeight).toBe(shell.viewportHeight)
  expect(shell.mainBottom).toBe(shell.viewportHeight)
  expect(shell.documentScrolls).toBe(false)
})

test('a long page still scrolls inside main after AdSense rewrites its ancestors', async ({
  page,
}) => {
  const shell = await measureShellAfterAdSenseRewrite(page, TALL_CONTENT_PX)
  expect(shell.rootHeight).toBe(shell.viewportHeight)
  expect(shell.mainBottom).toBe(shell.viewportHeight)
  expect(shell.mainScrolls).toBe(true)
  expect(shell.documentScrolls).toBe(false)
})

// The blank box in #152: AdSense sizes the slot (inline height plus a white
// iframe) about two seconds before it reports filled or unfilled.
test('a pending unit AdSense has sized but not filled shows nothing', async ({ page }) => {
  await openPage(page, '/events')
  const slot = page.locator(AD_SLOT)
  await expect(slot).toHaveCount(1)
  // The push comes from the slot's effect: the page has hydrated.
  await expect
    .poll(() => page.evaluate(() => (window.adsbygoogle as unknown[] | undefined)?.length))
    .toBe(1)
  await slot.evaluate((ins) => {
    ins.style.height = '280px'
  })
  await expect(slot).toHaveCSS('visibility', 'hidden')
  // The iframe sets itself visible, which undoes hidden but not opacity.
  await expect(slot).toHaveCSS('opacity', '0')
  await slot.evaluate((ins) => ins.setAttribute('data-ad-status', 'filled'))
  await expect(slot).toHaveCSS('visibility', 'visible')
  await expect(slot).toHaveCSS('opacity', '1')
})

// The iframe AdSense drops into a pending slot sets itself visible, so the
// invisible slot still took taps over an area that looks empty.
test.describe('phone 375 wide', () => {
  test.use({ viewport: PHONE })

  test('a pending unit takes no taps, whatever AdSense puts inside it', async ({ page }) => {
    await openPage(page, '/events')
    const slot = page.locator(AD_SLOT)
    await expect(slot).toHaveCount(1)
    // The push comes from the slot's effect, so the page has hydrated: an
    // iframe added earlier would be thrown away with the server's tree.
    await expect
      .poll(() => page.evaluate(() => (window.adsbygoogle as unknown[] | undefined)?.length))
      .toBe(1)
    await slot.evaluate((ins) => {
      ins.style.height = '280px'
      const frame = document.createElement('iframe')
      frame.style.cssText =
        'display: block; width: 300px; height: 280px; border: 0; visibility: visible; pointer-events: auto'
      ins.append(frame)
    })
    await settle(page)
    expect(await hitAtFrameCentre(slot)).toEqual({ frame: false, slot: false })
    await slot.evaluate((ins) => ins.setAttribute('data-ad-status', 'filled'))
    await expect.poll(() => hitAtFrameCentre(slot)).toEqual({ frame: true, slot: false })
  })
})

test('an unfilled unit collapses to nothing', async ({ page }) => {
  await openPage(page, '/events')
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
