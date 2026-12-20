import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { createSession, deleteSession, deleteUser, seedGoalsUser } from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// #804: the daily check-in and Settings are pages of their own. The sidebar
// lists both (Daily check-in after Goals, Settings last) and lights each on
// its page; phones reach them through Me, whose tab stays lit there. Each page
// leads with a back link: to where a link said it came from (`?from=`), else
// to its parent (Settings -> Me, check-in -> Calendar). Each test signs in as
// its OWN fresh user with no events (seedGoalsUser), so the calendar shows its
// empty cue and no shared row changes.
const test = base.extend<{ readonly navUser: { readonly id: string } }>({
  timezoneId: E2E_TIMEZONE,
  navUser: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedGoalsUser()
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(user)
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

const PHONE = { width: 375, height: 812 } as const
const DESKTOP = { width: 1280, height: 800 } as const
const SIDEBAR = 'aside[aria-label="Main sidebar"]'
const TAB_BAR = 'nav[aria-label="Main"]'
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const CHECK_IN_HEADING = 'Daily check-in'
const SETTINGS_HEADING = 'Settings'
const TOUCH_TARGET_PX = 44
// A 44px box can measure 43.9999 after fractional layout; that is not a smaller target.
const LAYOUT_ROUNDING_PX = 0.01

test.beforeEach(() => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
})

function backLink(page: Page, label: string): Locator {
  return page.getByRole('main').getByRole('link', { name: label, exact: true })
}

async function expectPage(page: Page, path: RegExp, heading: string): Promise<void> {
  await expect(page).toHaveURL(path, { timeout: SETTLE_TIMEOUT_MS })
  // Attached, not visible: some pages' h1 is sr-only.
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeAttached()
}

/** Clicks a link until the page it leads to shows: a click before hydration can be lost. */
async function follow(page: Page, link: Locator, path: RegExp, heading: string): Promise<void> {
  await expect(async () => {
    if (!path.test(page.url())) {
      // A click is lost until React has wired the link (its __reactProps appear on hydration).
      await expect
        .poll(
          () =>
            link.evaluate((el) => Object.keys(el).some((key) => key.startsWith('__reactProps'))),
          { timeout: SETTLE_TIMEOUT_MS },
        )
        .toBe(true)
      await link.click({ timeout: 2_000 })
    }
    await expectPage(page, path, heading)
  }).toPass()
}

test.describe('the sidebar, 1280px', () => {
  test.use({ viewport: DESKTOP })

  test('lists Daily check-in after Goals and Settings last, each lit on its own page', async ({
    page,
  }) => {
    await page.goto('/calendar')
    const sidebar = page.locator(SIDEBAR)
    const labels = await sidebar.getByRole('link').allTextContents()
    const at = (label: string): number => labels.findIndex((text) => text.trim() === label)
    expect(at('Daily check-in')).toBe(at('Goals') + 1)
    expect(at('Settings')).toBe(labels.length - 1)

    await follow(
      page,
      sidebar.getByRole('link', { name: 'Daily check-in', exact: true }),
      /\/check-in$/,
      CHECK_IN_HEADING,
    )
    const current = sidebar.locator('[aria-current="page"]')
    await expect(current).toHaveCount(1)
    await expect(current).toHaveText('Daily check-in')
    // A direct visit has no origin: the check-in goes back to the Calendar.
    await expect(backLink(page, 'Calendar')).toHaveAttribute('href', '/calendar')

    await follow(
      page,
      sidebar.getByRole('link', { name: 'Settings', exact: true }),
      /\/settings$/,
      SETTINGS_HEADING,
    )
    await expect(current).toHaveCount(1)
    await expect(current).toHaveText('Settings')
    await follow(page, backLink(page, 'Me'), /\/me$/, 'Me')
  })

  test('the empty calendar cue opens Settings at Integrations, whose back link returns to the Calendar', async ({
    page,
  }) => {
    await page.goto('/calendar')
    const cue = page.getByTestId('calendar-empty-cue')
    await follow(
      page,
      cue.getByRole('link', { name: 'Settings', exact: true }),
      /\/settings\?from=calendar#integrations$/,
      SETTINGS_HEADING,
    )
    await follow(page, backLink(page, 'Calendar'), /\/calendar/, 'Calendar')
  })

  test('an unknown origin falls back to the parent page', async ({ page }) => {
    await page.goto('/settings?from=https%3A%2F%2Fexample.test')
    await expectPage(page, /\/settings/, SETTINGS_HEADING)
    await expect(backLink(page, 'Me')).toHaveAttribute('href', '/me')
  })
})

test.describe('phones, 375px', () => {
  test.use({ viewport: PHONE })

  test('Me reaches the check-in and Settings, keeps its tab lit there, and each back link returns to Me', async ({
    page,
  }) => {
    await page.goto('/me')
    const account = page.getByRole('navigation', { name: 'Account' })
    const meTab = page.locator(TAB_BAR).getByRole('link', { name: 'Me' })

    await follow(
      page,
      account.getByRole('link', { name: 'Daily check-in' }),
      /\/check-in\?from=me$/,
      CHECK_IN_HEADING,
    )
    await expect(meTab).toHaveAttribute('aria-current', 'page')
    await follow(page, backLink(page, 'Me'), /\/me$/, 'Me')

    await follow(
      page,
      account.getByRole('link', { name: 'Settings', exact: true }),
      /\/settings$/,
      SETTINGS_HEADING,
    )
    await expect(meTab).toHaveAttribute('aria-current', 'page')
    const back = backLink(page, 'Me')
    // A touch target on phones.
    expect((await back.boundingBox())?.height).toBeGreaterThanOrEqual(
      TOUCH_TARGET_PX - LAYOUT_ROUNDING_PX,
    )
    await follow(page, back, /\/me$/, 'Me')
  })
})
