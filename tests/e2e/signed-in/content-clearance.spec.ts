import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import {
  LONG_CONVERSATION_TITLE,
  createSession,
  deleteSession,
  deleteUser,
  seedEventsTableUser,
  seedLongConversation,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { fabOverlaps } from '../support/fab-overlap'

// Owner phone QA: "can scroll under the bottom navigation". The (app) shell's
// content padding must follow a long page's content, so its last element ends
// a full gutter above the phone tab bar (or the desktop Cy fab) once `main` is
// scrolled to the end, while the surfaces that fill the shell (chat, Month)
// still end exactly one gutter above `main`'s bottom. Each test signs in as
// its own fresh user (`seedEventsTableUser`, 24 rows: /events has a pager).
const AD_NETWORK = /googlesyndication\.com|doubleclick\.net|googletagservices\.com/
const test = base.extend<{ readonly userId: string }>({
  timezoneId: E2E_TIMEZONE,
  userId: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      // A blocked ad leaves no box (#129); a live one holds an invisible,
      // network-timed box at the page's end that would stand in for padding.
      await context.route(AD_NETWORK, (route) => route.abort())
      const user = await seedEventsTableUser()
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(user.id)
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

const PHONE = { width: 375, height: 667 } as const
const DESKTOP = { width: 1280, height: 800 } as const
// A short desktop window: more of every page sits below the fold (#215).
const SHORT_DESKTOP = { width: 1280, height: 600 } as const
// Inside the band (md to 1088px) where the fab overlaps a page's last row.
const TABLET = { width: 900, height: 800 } as const
// The gap every long page keeps under its last element: the phone gutter.
const MIN_CLEARANCE_PX = 16
// The shell's gutters: `p-4` on phones, `p-6` from sm.
const PHONE_GUTTER_PX = 16
const DESKTOP_GUTTER_PX = 24
// Layout rounds edges to fractions of a pixel.
const SUBPIXEL_PX = 0.5
const COLD_ROUTE_TIMEOUT_MS = 90_000
// One try at a pre-hydration pick before retrying it.
const HYDRATION_ATTEMPT_TIMEOUT_MS = 1_000
// Titles must not carry the date: a run that crosses midnight UTC would give
// each worker a different title, and Playwright then finds no such test.
const MONTH_ROUTE = '/calendar?view=month'
const LONG_ROUTES = ['/events', '/settings', MONTH_ROUTE] as const
const TAB_BAR = 'nav[aria-label="Main"]'
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR

interface Clearance {
  /** How far main can scroll; above zero means the page is longer than the screen. */
  readonly scrollRange: number
  /** The lowest bottom edge of any visible box in the page, scrolled to the end. */
  readonly contentBottom: number
  readonly mainBottom: number
}

/** Scrolls `main` to its end and finds where the page's visible content stops. */
function measureClearance(page: Page): Promise<Clearance> {
  return page.evaluate(() => {
    const main = document.querySelector('main')!
    // Instant: the app scrolls smoothly, which would leave scrollTop at 0 here.
    main.scrollTo({ top: main.scrollHeight, behavior: 'instant' })
    let contentBottom = -Infinity
    for (const el of main.querySelectorAll('*')) {
      const style = getComputedStyle(el)
      // In-flow boxes only: an absolute box (sr-only text, a Select's hidden
      // native select) may hang off a containing block outside the scroller.
      if (style.visibility !== 'visible' || ['absolute', 'fixed'].includes(style.position)) {
        continue
      }
      // What the eye sees: leaves, and boxes that paint a background or a
      // bottom border. A plain container's bottom padding is empty space.
      const paints =
        el.childElementCount === 0 ||
        style.backgroundColor !== 'rgba(0, 0, 0, 0)' ||
        style.backgroundImage !== 'none' ||
        parseFloat(style.borderBottomWidth) > 0
      if (!paints) continue
      const box = el.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) continue
      contentBottom = Math.max(contentBottom, box.bottom)
    }
    return {
      scrollRange: main.scrollHeight - main.clientHeight,
      contentBottom,
      mainBottom: main.getBoundingClientRect().bottom,
    }
  })
}

async function settle(page: Page): Promise<void> {
  // The route's reveal is a view transition; measure once it has finished.
  await page.waitForFunction(
    () => !(document as Document & { activeViewTransition?: unknown }).activeViewTransition,
  )
}

async function capture(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
}

/** The URL to open for a route; Month is pinned to today, read at run time. */
function urlFor(route: string): string {
  if (route !== MONTH_ROUTE) return route
  return `${MONTH_ROUTE}&date=${new Date().toISOString().slice(0, 10)}`
}

function slug(route: string): string {
  return route.split('?')[0]!.replace(/\W+/g, '-').replace(/^-|-$/g, '')
}

test.describe('phone 375x667', () => {
  test.use({ viewport: PHONE })

  for (const route of LONG_ROUTES) {
    test(`${route}: scrolled to the end, the last element sits a gutter above the tab bar`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.goto(urlFor(route))
      const tabBar = page.locator(TAB_BAR)
      await expect(tabBar).toBeVisible()
      await settle(page)
      const navTop = (await tabBar.boundingBox())!.y

      // Polled: staggered reveals start translated, which moves boxes until they settle.
      await expect
        .poll(async () => {
          const { contentBottom } = await measureClearance(page)
          return navTop - contentBottom
        })
        .toBeGreaterThanOrEqual(MIN_CLEARANCE_PX - SUBPIXEL_PX)
      const clearance = await measureClearance(page)
      // Only a page longer than the screen can show the bug.
      expect(clearance.scrollRange).toBeGreaterThan(0)
      await capture(page, `content-clearance-375-${slug(route)}`)
    })
  }

  test('chat with a long history fills the shell instead of growing it', async ({
    page,
    userId,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const conversationId = await seedLongConversation(userId)
    await page.goto(`/chat/${conversationId}`)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(LONG_CONVERSATION_TITLE)
    await settle(page)
    await expectChatFills(page, PHONE_GUTTER_PX)
    await capture(page, 'content-clearance-375-chat')
  })
})

for (const viewport of [DESKTOP, SHORT_DESKTOP]) {
  test.describe(`desktop ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport })

    for (const [label, route] of [
      ['/events', '/events'],
      ['Month', MONTH_ROUTE],
    ] as const) {
      test(`${label}: scrolled to the end, the Cy fab covers nothing`, async ({ page }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await page.goto(urlFor(route))
        const fab = page.getByRole('button', { name: 'Open Cy' })
        await expect(fab).toBeVisible()
        await settle(page)
        const fabTop = (await fab.boundingBox())!.y

        await expect
          .poll(async () => {
            const { contentBottom } = await measureClearance(page)
            return fabTop - contentBottom
          })
          .toBeGreaterThanOrEqual(MIN_CLEARANCE_PX - SUBPIXEL_PX)
        // Only a page longer than the screen can show the bug.
        expect((await measureClearance(page)).scrollRange).toBeGreaterThan(0)
        expect(await fabOverlaps(page)).toEqual([])
        await capture(page, `content-clearance-${viewport.width}x${viewport.height}-${slug(route)}`)
      })
    }
  })
}

test.describe('desktop 1280x800', () => {
  test.use({ viewport: DESKTOP })

  test('chat with a long history fills the shell, with no fab clearance under it', async ({
    page,
    userId,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    const conversationId = await seedLongConversation(userId)
    await page.goto(`/chat/${conversationId}`)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(LONG_CONVERSATION_TITLE)
    await settle(page)
    // The fab is hidden on /chat, so chat keeps the plain gutter.
    await expectChatFills(page, DESKTOP_GUTTER_PX)
    await capture(page, 'content-clearance-1280-chat')
  })
})

// From md to the 1088px the sidebar and centred content leave, the fab sits
// over a page's last row; a sticky action bar lifts the fab by its own height,
// so Settings keeps the fab clearance above its bar, and so does the session
// page (#215, pinned in session.spec.ts with the seeded plan).
test.describe('tablet 900x800, with a sticky action bar', () => {
  test.use({ viewport: TABLET })

  test('/settings, dirty: the lifted fab covers neither the last row nor Save and Discard', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.goto('/settings')
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
    await addDayAfterHydration(page, 'Wednesday')
    await settle(page)
    await expectBarClearsFab(page, 'Unsaved changes', ['Save', 'Discard'])
    await capture(page, 'content-clearance-900-settings')
  })
})

/**
 * Adds a day override until the save bar appears: a pick before hydration
 * does nothing, so the first bar is also the hydration proof.
 */
async function addDayAfterHydration(page: Page, day: string): Promise<void> {
  const overrides = page.getByRole('list', { name: 'Day overrides' })
  const saveBar = page.getByRole('group', { name: 'Unsaved changes' })
  await expect(async () => {
    if ((await overrides.getByText(day, { exact: true }).count()) === 0) {
      await page.getByRole('combobox', { name: 'Add a day' }).click()
      await page.getByRole('option', { name: day }).click({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
    }
    await expect(saveBar).toBeVisible({ timeout: HYDRATION_ATTEMPT_TIMEOUT_MS })
  }).toPass()
}

/**
 * Scrolls `main` to its end, then checks the fab (lifted above the named bar)
 * keeps a gutter above the content before the bar and covers none of its buttons.
 */
async function expectBarClearsFab(
  page: Page,
  barLabel: string,
  buttons: readonly string[],
): Promise<void> {
  const fab = page.getByRole('button', { name: 'Open Cy' })
  await expect(fab).toBeVisible()
  const bar = page.getByRole('group', { name: barLabel })
  // The fixed shell around main clips, but stays scrollable by script: an
  // absolute box (an empty sr-only live region) escaping main would let a
  // scroll-into-view shift the whole shell, bar and all, up the viewport.
  expect(
    await page.evaluate(() => {
      const overflowing: string[] = []
      for (let el = document.querySelector('main')!.parentElement; el; el = el.parentElement) {
        if (el.scrollHeight > el.clientHeight) overflowing.push(el.tagName)
      }
      return overflowing
    }),
  ).toEqual([])
  // The fab's lift lands from the bar's effect; wait until it rests on the bar.
  await expect
    .poll(async () => (await bar.boundingBox())!.y - (await boxBottom(fab)))
    .toBeGreaterThanOrEqual(0)

  // Polled: staggered reveals start translated, which moves boxes until they settle.
  await expect
    .poll(async () => {
      const { scrollRange, contentBottom } = await bar.evaluate((el) => {
        const main = document.querySelector('main')!
        // Instant: the app scrolls smoothly, which would leave scrollTop at 0 here.
        main.scrollTo({ top: main.scrollHeight, behavior: 'instant' })
        let bottom = -Infinity
        // What the eye sees before the bar: leaves and boxes that paint.
        for (const node of el.previousElementSibling!.querySelectorAll('*')) {
          const style = getComputedStyle(node)
          if (style.visibility !== 'visible' || ['absolute', 'fixed'].includes(style.position)) {
            continue
          }
          const paints =
            node.childElementCount === 0 ||
            style.backgroundColor !== 'rgba(0, 0, 0, 0)' ||
            parseFloat(style.borderBottomWidth) > 0
          const box = node.getBoundingClientRect()
          if (!paints || box.width === 0 || box.height === 0) continue
          bottom = Math.max(bottom, box.bottom)
        }
        return { scrollRange: main.scrollHeight - main.clientHeight, contentBottom: bottom }
      })
      // Only a page longer than the screen can show the bug.
      expect(scrollRange).toBeGreaterThan(0)
      return (await fab.boundingBox())!.y - contentBottom
    })
    .toBeGreaterThanOrEqual(MIN_CLEARANCE_PX - SUBPIXEL_PX)

  for (const name of buttons) {
    const box = (await bar.getByRole('button', { name, exact: true }).boundingBox())!
    const hit = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.textContent?.trim() ?? null,
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    )
    expect(hit).toBe(name)
  }
}

async function boxBottom(locator: Locator): Promise<number> {
  const box = (await locator.boundingBox())!
  return box.y + box.height
}

/**
 * The chat surface (the shell wrapper's one child) ends one gutter above
 * main's bottom and main has nothing to scroll: the history scrolls inside.
 */
async function expectChatFills(page: Page, gutterPx: number): Promise<void> {
  const layout = await page.evaluate(() => {
    const main = document.querySelector('main')!
    const surface = main.firstElementChild!.firstElementChild!
    return {
      scrollRange: main.scrollHeight - main.clientHeight,
      gap: main.getBoundingClientRect().bottom - surface.getBoundingClientRect().bottom,
    }
  })
  expect(layout.scrollRange).toBeLessThanOrEqual(SUBPIXEL_PX)
  expect(Math.abs(layout.gap - gutterPx)).toBeLessThanOrEqual(SUBPIXEL_PX)
}
