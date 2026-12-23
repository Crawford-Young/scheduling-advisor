import { test, expect, type BrowserContext, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { friendPreviewHref, profileShareUrl } from '@/lib/profile-preview'
import { axeViolations } from '../support/axe'
import {
  ME_PROFILE_EVENT_TITLES,
  ME_PROFILE_USER,
  createSession,
  deleteSession,
  readCalendarPrefs,
  resetMeProfileSharing,
  seedMeProfileUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#17: the Me tab's profile card, "What friends see" and the
// friend preview, against the real database. Signs in as ME_PROFILE_USER, not
// the seeded user, because the controls write sharing defaults other specs
// would otherwise read; so it carries its own session, cookie and intro setup.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const MIN_TAP_TARGET_PX = 44
// Sub-pixel layout reads 44px as 43.99998.
const EDGE_TOLERANCE_PX = 1
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const PROFILE_HEADING = { level: 2, name: ME_PROFILE_USER.name } as const
const PREVIEW_PATH = friendPreviewHref(ME_PROFILE_USER.username)

test.use({ timezoneId: E2E_TIMEZONE })

let sessionToken: string | null = null

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedMeProfileUser()
})

test.beforeEach(async ({ context, baseURL }) => {
  test.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  sessionToken = await signIn(context, baseURL)
})

test.afterEach(async () => {
  if (sessionToken !== null) await deleteSession(sessionToken)
  sessionToken = null
})

async function signIn(context: BrowserContext, baseURL: string | undefined): Promise<string> {
  const token = await createSession(ME_PROFILE_USER.id)
  await context.addCookies([
    { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
    INTRO_STORAGE_KEY,
  ] as const)
  return token
}

async function openMe(page: Page): Promise<void> {
  await page.goto('/me')
  await expect(page.getByRole('heading', PROFILE_HEADING)).toBeVisible()
  // The controls are a client component: a live trigger means hydration is done.
  await expect(page.getByRole('combobox', { name: 'Calendar events' })).toBeEnabled()
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth)
  const mainOverflow = await page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(mainOverflow).toBeLessThanOrEqual(0)
}

async function expectTapTargets(page: Page): Promise<void> {
  // Within main: from md the sidebar has its own Sign out.
  const main = page.getByRole('main')
  const targets = [
    main.getByRole('link', { name: 'Edit profile' }),
    main.getByRole('button', { name: 'Copy link' }),
    main.getByRole('link', { name: 'Preview as a friend sees it' }),
    main.getByRole('combobox', { name: 'Calendar events' }),
    main.getByRole('combobox', { name: 'Event and habit details' }),
    main.getByRole('link', { name: /^Friends \d+$/ }),
    main.getByRole('link', { name: /^Requests \d+$/ }),
    main.getByRole('radio', { name: 'System' }),
    main.getByRole('radio', { name: 'Dark' }),
    main.getByRole('radio', { name: 'Light' }),
    main.getByRole('link', { name: 'Settings' }),
    main.getByRole('link', { name: 'Integrations' }),
    main.getByRole('link', { name: /^Tokens/ }),
    main.getByRole('button', { name: 'Sign out' }),
  ]
  for (const target of targets) {
    const box = await target.boundingBox()
    expect(box?.height ?? 0, String(target)).toBeGreaterThanOrEqual(
      MIN_TAP_TARGET_PX - EDGE_TOLERANCE_PX,
    )
  }
}

for (const viewport of [PHONE_VIEWPORT, DESKTOP_VIEWPORT]) {
  test.describe(`at ${viewport.width}px`, () => {
    test.use({ viewport })

    test('the card fits the width and every target is 44px tall', async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openMe(page)
      await expect(page.getByText(`@${ME_PROFILE_USER.username}`)).toBeVisible()
      await expect(page.getByText(ME_PROFILE_USER.bio)).toBeVisible()
      await expectNoHorizontalOverflow(page)
      await expectTapTargets(page)
    })
  })
}

test.describe('at 375px', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('Copy link puts the canonical profile URL on the clipboard', async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL })
    await openMe(page)
    await page.getByRole('button', { name: 'Copy link' }).click()
    await expect(page.getByText('Profile link copied.')).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      profileShareUrl(ME_PROFILE_USER.username),
    )
  })

  test('the theme applies at once, survives a reload and shows the same in Settings', async ({
    page,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await openMe(page)
    await page.getByRole('radio', { name: 'Light' }).click()
    await expect(page.locator('html')).toHaveClass(/\blight\b/)
    await page.reload()
    await expect(page.locator('html')).toHaveClass(/\blight\b/)
    await expect(page.getByRole('radio', { name: 'Light' })).toBeChecked()

    await page.goto('/settings')
    await expect(page.getByRole('radio', { name: 'Light' })).toBeChecked()
    await expectNoHorizontalOverflow(page)
    await page.getByRole('radio', { name: 'Dark' }).click()
    await expect(page.locator('html')).toHaveClass(/\bdark\b/)
  })

  test('"What friends see" saves each default the moment it changes', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await resetMeProfileSharing()
    await openMe(page)

    await page.getByRole('combobox', { name: 'Calendar events' }).click()
    await page.getByRole('option', { name: 'Friends' }).click()
    await expect
      .poll(async () => (await readCalendarPrefs(ME_PROFILE_USER.id))?.defaultVisibility)
      .toBe('friends')

    await page.getByRole('combobox', { name: 'Event and habit details' }).click()
    await page.getByRole('option', { name: 'Shared' }).click()
    await expect
      .poll(async () => (await readCalendarPrefs(ME_PROFILE_USER.id))?.shareDetailsByDefault)
      .toBe(true)

    // The page reads them back after a reload.
    await page.reload()
    await expect(page.getByRole('combobox', { name: 'Calendar events' })).toHaveText('Friends')
    await expect(page.getByRole('combobox', { name: 'Event and habit details' })).toHaveText(
      'Shared',
    )
  })

  for (const theme of THEMES) {
    for (const path of ['/me', PREVIEW_PATH]) {
      test(`${path} has no WCAG AA axe violations in the ${theme} theme`, async ({ page }) => {
        test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
        await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
        if (path === '/me') {
          await openMe(page)
        } else {
          await page.goto(path)
          await expect(page.getByRole('region', { name: 'Friend preview' })).toBeVisible()
          await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible()
        }
        await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
        // Retried briefly: an element still mid reveal-fade reads as low contrast.
        await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
          timeout: SETTLE_TIMEOUT_MS,
        })
      })
    }
  }
})

test.describe('at 1280px', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('the preview shows the week as a friend sees it', async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    // The owner's own view has all three, so their absence below is the preview's doing.
    await page.goto(`/u/${ME_PROFILE_USER.username}`)
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible()
    await expect(page.getByText(ME_PROFILE_EVENT_TITLES.private).first()).toBeVisible()

    await openMe(page)
    await page.getByRole('link', { name: 'Preview as a friend sees it' }).click()
    await expect(page).toHaveURL(new RegExp(`${PREVIEW_PATH.replace('?', '\\?')}$`))
    await expect(page.getByRole('region', { name: 'Friend preview' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible()

    await expect(page.getByText(ME_PROFILE_EVENT_TITLES.friends).first()).toBeVisible()
    await expect(page.getByText('Busy', { exact: true }).first()).toBeVisible()
    await expect(page.getByText(ME_PROFILE_EVENT_TITLES.busy)).toHaveCount(0)
    await expect(page.getByText(ME_PROFILE_EVENT_TITLES.private)).toHaveCount(0)

    await page.getByRole('link', { name: 'Done' }).click()
    await expect(page).toHaveURL(/\/me$/)
  })
})
