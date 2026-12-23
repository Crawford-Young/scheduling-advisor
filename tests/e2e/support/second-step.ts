import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { codeAt, STEP_MS } from '@/server/mfa/totp'
import { axeViolations } from './axe'
import { createSession, deleteUser, seedGoogleImportUser } from './database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from './e2e-config'
import { settle } from './settle'

// What the second-step specs share: a fresh user of their own, its sign-ins,
// and the authenticator app.
export { expect }

export const SETTLE_TIMEOUT_MS = 15_000
const TEST_TIMEOUT_MS = 180_000

export const test = base.extend<{ readonly userId: string }>({
  timezoneId: E2E_TIMEZONE,
  viewport: { width: 1280, height: 900 },
  userId: [
    async ({ context }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      testInfo.setTimeout(TEST_TIMEOUT_MS)
      const id = await seedGoogleImportUser({ scope: 'openid email profile', refreshToken: null })
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(id)
      await deleteUser(id)
    },
    { auto: true },
  ],
})

/** A sign-in that has passed only its first step, as Google's callback leaves it. */
export async function signIn(page: Page, userId: string): Promise<void> {
  const value = await createSession(userId)
  const url = test.info().project.use.baseURL
  await page
    .context()
    .addCookies([{ name: SESSION_COOKIE, value, url, httpOnly: true, sameSite: 'Lax' }])
}

export async function openSecurity(page: Page): Promise<void> {
  await page.goto('/settings/security')
  await expect(page.getByRole('heading', { level: 1, name: 'Security' })).toBeVisible()
  await page.waitForLoadState('networkidle')
  await settle(page)
}

/** Adds the authenticator app; returns its key and the recovery codes. */
export async function setUpAuthenticator(
  page: Page,
): Promise<{ readonly secret: string; readonly codes: readonly string[] }> {
  await page.getByRole('button', { name: 'Set up an app' }).click()
  const dialog = page.getByRole('dialog', { name: 'Set up an authenticator app' })
  const secret = (await dialog.locator('code').innerText()).replace(/\s/g, '')
  await dialog.getByLabel('Code from the app').fill(codeNow(secret))
  await dialog.getByRole('button', { name: 'Turn on' }).click()
  const shown = page.getByRole('alertdialog', { name: 'Save your recovery codes' })
  await expect(shown).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  return { secret, codes: await shown.getByRole('listitem').allInnerTexts() }
}

export const codesSaved = (page: Page): Promise<void> =>
  page.getByRole('button', { name: 'I saved them' }).click()

export const codeNow = (secret: string, ahead = 0): string =>
  codeAt(secret, Math.floor(Date.now() / STEP_MS) + ahead)

export async function enterCode(field: Locator, code: string): Promise<void> {
  await field.fill(code)
  await field.press('Enter')
}

export async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

export async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
}
