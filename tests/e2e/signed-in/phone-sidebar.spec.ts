import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { TAB_BAR_HEIGHT_REM } from '@/lib/tab-bar'
import { KEPT_CHAT_PREFIXES } from '@/lib/chat/kept-chat'
import { CHAT_FIXTURE_ID, seedTokenHistory } from '../support/database'
import { SEEDED_SESSION_EVENT_ID } from '../support/e2e-config'
import { waitForHydration as waitForHydrated } from '../support/hydration'

// Issue #91 / #87, reshaped by company-ops#31 track 1b: below md the sidebar is
// gone and a 4rem tab bar at the bottom carries the five primary destinations.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const MIN_MAIN_WIDTH_PX = 343
// Default root font size 16px: the bar is TAB_BAR_HEIGHT_REM rem tall.
const TAB_BAR_HEIGHT_PX = TAB_BAR_HEIGHT_REM * 16
const MIN_TAP_TARGET_PX = 44
// Layout rounds to fractions of a pixel (a 44px box can measure 43.99998).
const SUBPIXEL_PX = 0.5
const TAB_COUNT = 5
const TAB_LABELS = ['Calendar', 'Events', 'Chat', 'Friends', 'Me']
// A client navigation can wait on a cold dev compile of the next route while
// other workers load the server: wait for the URL by state, with room.
const NAVIGATION_TIMEOUT_MS = 30_000
// Sub-pixel layout rounding allowance when comparing edges.
const EDGE_TOLERANCE_PX = 1
const OVERFLOW_ROUTES = [
  '/calendar',
  '/events',
  '/friends',
  '/reflections',
  '/me',
  '/settings',
  '/tokens',
  `/sessions/${SEEDED_SESSION_EVENT_ID}`,
]

const SIDEBAR = 'aside[aria-label="Main sidebar"]'
const TAB_BAR = 'nav[aria-label="Main"]'

test.use({ viewport: PHONE_VIEWPORT })

/**
 * Resolves once the page is hydrated: React's handlers are on the global search
 * and on every tab-bar link, so a press (a link's client navigation, Ctrl+K
 * focusing the search through its effect-registered listener) is not lost.
 * It waits on that state, not on a keypress retried against the clock.
 */
async function waitForHydration(page: Page): Promise<void> {
  await waitForHydrated(page, `input[aria-label="Global search"]`)
  await waitForHydrated(page, `${TAB_BAR} a`)
  const search = page.getByRole('combobox', { name: 'Global search' })
  await expect(async () => {
    await page.keyboard.press('Control+k')
    await expect(search).toBeFocused()
  }).toPass()
  await page.keyboard.press('Escape')
}

for (const path of ['/calendar', '/events']) {
  test(`${path}: no sidebar, and main keeps ${MIN_MAIN_WIDTH_PX}px`, async ({ page }) => {
    await page.goto(path)
    const main = page.locator('main')
    await expect(main).toBeVisible()
    await waitForHydration(page)
    await expect(page.locator(SIDEBAR)).toBeHidden()
    await expect
      .poll(async () => (await main.boundingBox())?.width ?? 0)
      .toBeGreaterThanOrEqual(MIN_MAIN_WIDTH_PX)
  })
}

test('the tab bar is 4rem tall and sits at the bottom of the viewport', async ({ page }) => {
  await page.goto('/calendar')
  const bar = page.locator(TAB_BAR)
  await expect(bar).toBeVisible()
  // Layout settles after first paint (fonts, hydration): poll the geometry.
  await expect
    .poll(async () => (await bar.boundingBox())?.height ?? 0)
    .toBeGreaterThanOrEqual(TAB_BAR_HEIGHT_PX)
  await expect.poll(async () => (await bar.boundingBox())?.width ?? 0).toBe(PHONE_VIEWPORT.width)
  await expect
    .poll(async () => {
      const box = await bar.boundingBox()
      return (box?.y ?? 0) + (box?.height ?? 0)
    })
    .toBeGreaterThanOrEqual(PHONE_VIEWPORT.height - EDGE_TOLERANCE_PX)
  // Main ends above the bar rather than running underneath it.
  await expect
    .poll(async () => {
      const main = await page.locator('main').boundingBox()
      const box = await bar.boundingBox()
      return (main?.y ?? 0) + (main?.height ?? 0) - (box?.y ?? 0)
    })
    .toBeLessThanOrEqual(EDGE_TOLERANCE_PX)
})

test('five tabs, each at least 44px square', async ({ page }) => {
  await page.goto('/calendar')
  const links = page.locator(TAB_BAR).getByRole('link')
  await expect(links).toHaveCount(TAB_COUNT)
  await expect(links).toHaveText(TAB_LABELS)
  for (let index = 0; index < TAB_COUNT; index += 1) {
    await expect
      .poll(async () => (await links.nth(index).boundingBox())?.width ?? 0)
      .toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX - SUBPIXEL_PX)
    await expect
      .poll(async () => (await links.nth(index).boundingBox())?.height ?? 0)
      .toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX - SUBPIXEL_PX)
  }
})

test('a phone has no floating Cy button, and the Chat tab opens Reflections', async ({ page }) => {
  await page.goto('/calendar')
  await waitForHydration(page)
  await expect(page.getByRole('button', { name: 'Open Cy' })).toBeHidden()
  await page.locator(TAB_BAR).getByRole('link', { name: 'Chat' }).click()
  await expect(page).toHaveURL(/\/reflections$/, { timeout: NAVIGATION_TIMEOUT_MS })
})

test('the Chat tab opens Reflections and stays lit there and in a chat', async ({ page }) => {
  await page.goto('/calendar')
  await waitForHydration(page)
  const chatTab = page.locator(TAB_BAR).getByRole('link', { name: 'Chat' })
  await chatTab.click()
  // Reflections, never a chat (owner ruling): see cy-tab.spec.ts.
  await expect(page).toHaveURL(/\/reflections$/, { timeout: NAVIGATION_TIMEOUT_MS })
  await expect(page.getByRole('textbox', { name: 'Message Cy' })).toHaveCount(0)
  await expect(chatTab).toHaveAttribute('aria-current', 'page')
  await page.goto(`/chat/${CHAT_FIXTURE_ID}`)
  await expect(page.getByRole('textbox', { name: 'Message Cy' })).toBeVisible({
    timeout: NAVIGATION_TIMEOUT_MS,
  })
  await expect(chatTab).toHaveAttribute('aria-current', 'page')
  await waitForHydrated(page, 'button[aria-label="Back to reflections"]')
  await page.getByRole('button', { name: 'Back to reflections' }).click()
  await expect(page).toHaveURL(/\/reflections$/, { timeout: NAVIGATION_TIMEOUT_MS })
  await expect(chatTab).toHaveAttribute('aria-current', 'page')
})

test('Sign out is reachable through the Me tab, signs the user out and clears kept chat data', async ({
  page,
}) => {
  await page.goto('/calendar')
  await waitForHydration(page)
  await page.locator(TAB_BAR).getByRole('link', { name: 'Me' }).click()
  await expect(page).toHaveURL(/\/me$/, { timeout: NAVIGATION_TIMEOUT_MS })
  // Next's dev-only indicator badge can sit over the viewport corner; it does
  // not exist in a production build, so take it out of the hit test.
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' })
  // The press is lost on a button React has not wired yet: wait for that state.
  await waitForHydrated(page, 'main form button[type="submit"]')
  const other = 'e2e-not-chat'
  await page.evaluate(
    (keys) => keys.forEach((key) => window.sessionStorage.setItem(key, 'kept')),
    [...KEPT_CHAT_PREFIXES.map((prefix) => `${prefix}conv-1`), other],
  )
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login/, { timeout: NAVIGATION_TIMEOUT_MS })
  const left = await page.evaluate(() => Object.keys(window.sessionStorage))
  expect(left).toContain(other)
  expect(left.filter((key) => key.startsWith('chat-'))).toEqual([])
})

for (const path of OVERFLOW_ROUTES) {
  test(`${path}: no horizontal page overflow at ${PHONE_VIEWPORT.width}px`, async ({ page }) => {
    await page.goto(path)
    await expect(page.locator('main')).toBeVisible()
    await waitForHydration(page)
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(0)
    await expect
      .poll(() => page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(0)
  })
}

// Track 1b area 7: offers are compact rows on phones, one 44px button each,
// not a card stack.
const OFFER_ROW_MAX_HEIGHT_PX = 90

test('/tokens: offers are compact rows with 44px buttons', async ({ page }) => {
  await page.goto('/tokens')
  await expect(page.locator('main')).toBeVisible()
  const rows = page.locator('main section ul > li')
  await expect(rows).toHaveCount(6)
  for (const row of await rows.all()) {
    const box = await row.boundingBox()
    expect(box?.height ?? Infinity).toBeLessThanOrEqual(OFFER_ROW_MAX_HEIGHT_PX)
    const button = await row.getByRole('button').boundingBox()
    expect(button?.height ?? 0).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX - SUBPIXEL_PX)
  }
})

// The table scrolls inside its own wrapper, so the page overflow sweep above
// passes even when a column is cut off.
test('/tokens: a token history row shows its type, amount and date', async ({ page }) => {
  await seedTokenHistory()
  await page.goto('/tokens')
  const history = page.getByRole('region', { name: 'Token history' })
  const cells = history
    .getByRole('row', { name: /Cy chat/ })
    .first()
    .getByRole('cell')
  await expect(cells).toHaveCount(3)
  await cells.first().scrollIntoViewIfNeeded()
  await expect(cells.nth(0)).toHaveText('Cy chat')
  await expect(cells.nth(1)).toHaveText(/^-\d+$/)
  // The server formats the date in its own locale, so only the day and year are fixed.
  await expect(cells.nth(2)).toHaveText(/\b\d{1,2}\b.*\b\d{4}$/)
  for (const cell of await cells.all()) {
    await expect(cell).toBeInViewport({ ratio: 1 })
  }
})

const LARGE_TEXT_VIEWPORT = { width: 390, height: 844 }
const LARGE_TEXT_PX = [24, 32]
const LARGE_TEXT_ROUTES = [...OVERFLOW_ROUTES, '/check-in', '/goals']

for (const path of new Set(LARGE_TEXT_ROUTES)) {
  test(`${path}: large text does not scroll the page sideways`, async ({ page }) => {
    await page.setViewportSize(LARGE_TEXT_VIEWPORT)
    const cdp = await page.context().newCDPSession(page)
    await page.goto(path)
    await waitForHydration(page)
    for (const size of LARGE_TEXT_PX) {
      await cdp.send('Page.setFontSizes', { fontSizes: { standard: size, fixed: size } })
      await expect
        .poll(() => page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(0)
    }
  })
}
