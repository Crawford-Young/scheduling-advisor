import { randomUUID } from 'node:crypto'
import { test as base, expect, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { deleteUser, googleSignInsOf, openSessionsOf, userIdByEmail } from '../support/database'
import {
  E2E_TIMEZONE,
  FAKE_GOOGLE_API_ROOT,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import {
  FAKE_GOOGLE_ACCOUNT_COOKIE,
  FAKE_GOOGLE_UNVERIFIED_MARK,
  fakeGoogleEmailOf,
} from '../support/fake-google.mjs'

// cybond-specs#63: the whole trip through the login page's button. The browser's
// visit to Google's consent page goes to the fake Google, and so does the
// server's exchange of the code (support/neon-fetch-redirect.mjs); the rest is real.
const GOOGLE_CONSENT = 'https://accounts.google.com/o/oauth2/v2/auth**'
const THEMES = ['light', 'dark'] as const
const SETTLE_TIMEOUT_MS = 15_000
const TEST_TIMEOUT_MS = 120_000
const UNVERIFIED = /^Google has not verified this email address yet\./

/** `account` is the Google account the browser is signed in to; its user is removed afterwards. */
const test = base.extend<{ readonly mark: string; readonly account: string }>({
  timezoneId: E2E_TIMEZONE,
  viewport: { width: 1280, height: 900 },
  mark: ['verified', { option: true }],
  account: [
    async ({ context, mark }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const account = `e2e-${mark}-${randomUUID()}`
      await context.addCookies([
        { name: FAKE_GOOGLE_ACCOUNT_COOKIE, value: account, url: FAKE_GOOGLE_API_ROOT },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await context.route(GOOGLE_CONSENT, (route) => {
        const consent = new URL('authorize', FAKE_GOOGLE_API_ROOT)
        consent.search = new URL(route.request().url()).search
        return route.fulfill({ status: 302, headers: { location: consent.href } })
      })
      await use(account)
      const userId = await userIdByEmail(fakeGoogleEmailOf(account))
      if (userId !== null) await deleteUser(userId)
    },
    { auto: true },
  ],
})

async function continueWithGoogle(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Continue with Google' }).click()
}

test('signs up, signs out for good, and comes back to the same account', async ({
  page,
  context,
  baseURL,
  account,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS)
  const email = fakeGoogleEmailOf(account)

  // Sent to /login from a page, and back to that page once signed in.
  await page.goto('/me')
  await expect(page).toHaveURL(/\/login\?callbackUrl=/)
  await continueWithGoogle(page)
  await expect(page).toHaveURL(/\/me$/, { timeout: SETTLE_TIMEOUT_MS })
  const userId = await userIdByEmail(email)
  if (userId === null) throw new Error('no account was made')
  expect(await openSessionsOf(userId)).toBe(1)

  const cookie = (await context.cookies(baseURL)).find(({ name }) => name === SESSION_COOKIE)
  if (cookie === undefined) throw new Error('no session cookie was set')
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax' })

  await page.getByRole('main').getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/, { timeout: SETTLE_TIMEOUT_MS })
  expect(await openSessionsOf(userId)).toBe(0)

  // The cookie is gone from the browser, and a kept copy of it opens nothing.
  expect((await context.cookies(baseURL)).map(({ name }) => name)).not.toContain(SESSION_COOKIE)
  await context.addCookies([cookie])
  await page.goto('/me')
  await expect(page).toHaveURL(/\/login\?callbackUrl=/)

  await continueWithGoogle(page)
  await expect(page).toHaveURL(/\/me$/, { timeout: SETTLE_TIMEOUT_MS })
  expect(await userIdByEmail(email)).toBe(userId)
  expect(await openSessionsOf(userId)).toBe(1)
})

test('signing in with a second Google account while signed in opens its own account', async ({
  page,
  context,
  account,
}) => {
  test.setTimeout(TEST_TIMEOUT_MS)
  await page.goto('/login?callbackUrl=%2Fme')
  await continueWithGoogle(page)
  await expect(page).toHaveURL(/\/me$/, { timeout: SETTLE_TIMEOUT_MS })
  const first = await userIdByEmail(fakeGoogleEmailOf(account))
  if (first === null) throw new Error('no account was made')

  const secondAccount = `${account}-second`
  await context.addCookies([
    { name: FAKE_GOOGLE_ACCOUNT_COOKIE, value: secondAccount, url: FAKE_GOOGLE_API_ROOT },
  ])
  await page.goto('/login?callbackUrl=%2Fme')
  await continueWithGoogle(page)
  await expect(page).toHaveURL(/\/me$/, { timeout: SETTLE_TIMEOUT_MS })
  const second = await userIdByEmail(fakeGoogleEmailOf(secondAccount))
  if (second === null) throw new Error('the second Google account opened no account of its own')
  try {
    expect(second).not.toBe(first)
    expect(await googleSignInsOf(first)).toEqual([account])
    expect(await googleSignInsOf(second)).toEqual([secondAccount])
    expect(await openSessionsOf(second)).toBe(1)
  } finally {
    await deleteUser(second)
  }
})

test.describe('with an address Google has not verified', () => {
  test.use({ mark: FAKE_GOOGLE_UNVERIFIED_MARK })

  for (const theme of THEMES) {
    test(`the login page says why, and makes no account, in the ${theme} theme`, async ({
      page,
      account,
    }) => {
      test.setTimeout(TEST_TIMEOUT_MS)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto('/login')
      await continueWithGoogle(page)

      await expect(page.getByRole('alert').filter({ hasText: UNVERIFIED })).toBeVisible({
        timeout: SETTLE_TIMEOUT_MS,
      })
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      expect(await userIdByEmail(fakeGoogleEmailOf(account))).toBeNull()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})
