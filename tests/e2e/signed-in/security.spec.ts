import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { codeAt, STEP_MS } from '@/server/mfa/totp'
import { axeViolations } from '../support/axe'
import {
  ageLastProof,
  createSession,
  deleteUser,
  openSessionsOf,
  seedGoogleImportUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { addPasskey, plugInDevice } from '../support/passkey-device'
import { settle } from '../support/settle'

// cybond-specs#63: passkeys, the authenticator app and recovery codes, end to
// end. The passkeys are real ones, made and used by Chromium's own virtual
// authenticator, so the browser's half and the server's half are both checked.
const THEMES = ['light', 'dark'] as const
const SETTLE_TIMEOUT_MS = 15_000
const TEST_TIMEOUT_MS = 180_000
const PHONE = { width: 375, height: 812 } as const
const NOTHING_YET = /Nothing has changed yet/
const CODE_COUNT = 10
const WRONG_CODE = '000000'

const test = base.extend<{ readonly userId: string }>({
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
async function signIn(page: Page, userId: string): Promise<void> {
  const value = await createSession(userId)
  const url = test.info().project.use.baseURL
  await page
    .context()
    .addCookies([{ name: SESSION_COOKIE, value, url, httpOnly: true, sameSite: 'Lax' }])
}

async function openSecurity(page: Page): Promise<void> {
  await page.goto('/settings/security')
  await expect(page.getByRole('heading', { level: 1, name: 'Security' })).toBeVisible()
  await page.waitForLoadState('networkidle')
  await settle(page)
}

/** Adds the authenticator app; returns its key and the recovery codes. */
async function setUpAuthenticator(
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

const codesSaved = (page: Page): Promise<void> =>
  page.getByRole('button', { name: 'I saved them' }).click()

const codeNow = (secret: string, ahead = 0): string =>
  codeAt(secret, Math.floor(Date.now() / STEP_MS) + ahead)

async function enterCode(field: Locator, code: string): Promise<void> {
  await field.fill(code)
  await field.press('Enter')
}

async function expectNoAxeViolations(page: Page): Promise<void> {
  await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

test('an authenticator app is asked for at the next sign-in, and a recovery code stands in for it', async ({
  page,
  userId,
}) => {
  await signIn(page, userId)
  await page.goto('/settings')
  await page.getByRole('link', { name: 'Passkeys, authenticator app and devices' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Security' })).toBeVisible()
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('heading', { name: 'Recovery codes' })).toHaveCount(0)

  const { secret, codes } = await setUpAuthenticator(page)
  expect(new Set(codes).size).toBe(CODE_COUNT)
  await page.keyboard.press('Escape')
  await codesSaved(page)
  await expect(page.getByText(`${CODE_COUNT} codes left`)).toBeVisible()
  // The device that turned it on has just proved itself, so it is not asked again.
  await page.goto('/goals')
  await expect(page).toHaveURL(/\/goals$/)

  // The next sign-in opens nothing until the second step: no page, no API.
  await signIn(page, userId)
  await page.goto('/goals')
  await expect(page).toHaveURL('/login/verify?callbackUrl=%2Fgoals')
  expect((await page.request.post('/api/chat', { data: {} })).status()).toBe(401)

  await page.waitForLoadState('networkidle')
  const code = page.getByLabel('Code from your authenticator app')
  await enterCode(code, WRONG_CODE)
  await expect(page.getByRole('main').getByRole('alert')).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  await enterCode(code, codeNow(secret, 1))
  await expect(page).toHaveURL(/\/goals$/, { timeout: SETTLE_TIMEOUT_MS })

  // Without the phone: one recovery code, once.
  const [first = ''] = codes
  await signIn(page, userId)
  await page.goto('/login')
  await expect(page).toHaveURL('/login/verify')
  await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: 'Use a recovery code' }).click()
  await enterCode(page.getByLabel('Recovery code'), first)
  await expect(page).not.toHaveURL(/login/, { timeout: SETTLE_TIMEOUT_MS })
  await openSecurity(page)
  await expect(page.getByText(`${CODE_COUNT - 1} codes left`)).toBeVisible()

  // Three sign-ins, so three devices; ending them all ends this one too.
  expect(await openSessionsOf(userId)).toBe(3)
  await page.getByRole('button', { name: 'Sign out everywhere' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out everywhere' }).click()
  await expect(page).toHaveURL(/\/login/, { timeout: SETTLE_TIMEOUT_MS })
  expect(await openSessionsOf(userId)).toBe(0)
})

test('a passkey signs in by itself, and removing it takes a recent proof', async ({
  page,
  userId,
}) => {
  await plugInDevice(page)
  await signIn(page, userId)
  await openSecurity(page)
  await addPasskey(page)
  await codesSaved(page)

  // No Google, no code: the passkey alone.
  await page.context().clearCookies()
  await page.goto('/login?callbackUrl=%2Fsettings%2Fsecurity')
  await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
  await expect(page).toHaveURL(/\/settings\/security$/, { timeout: SETTLE_TIMEOUT_MS })
  await page.waitForLoadState('networkidle')

  await ageLastProof(userId)
  const remove = page.getByRole('button', { name: /^Remove passkey / })
  await remove.click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await expect(page).toHaveURL('/login/verify?callbackUrl=%2Fsettings%2Fsecurity%3Fconfirmed%3D1', {
    timeout: SETTLE_TIMEOUT_MS,
  })
  await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: 'Use your passkey' }).click()
  await expect(page.getByText(NOTHING_YET)).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await expect(page).toHaveURL(/\/settings\/security$/)
  await page.waitForLoadState('networkidle')
  await remove.click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
  await expect(remove).toHaveCount(0, { timeout: SETTLE_TIMEOUT_MS })
  // The pressed button went with its row, so focus moves to one that stayed.
  await expect(page.getByRole('button', { name: 'Add a passkey' })).toBeFocused()
  await expect(page.getByRole('heading', { name: 'Recovery codes' })).toHaveCount(0)
})

test('connecting a calendar takes a recent proof, and comes back to Settings', async ({
  page,
  userId,
}) => {
  await plugInDevice(page)
  await signIn(page, userId)
  await openSecurity(page)
  await addPasskey(page)
  await codesSaved(page)
  await ageLastProof(userId)

  const integrations = page.getByRole('region', { name: 'Integrations' })
  await page.goto('/settings')
  await page.waitForLoadState('networkidle')
  await integrations.getByRole('button', { name: 'Connect' }).click()
  await expect(page).toHaveURL('/login/verify?callbackUrl=%2Fsettings%3Fconfirmed%3D1', {
    timeout: SETTLE_TIMEOUT_MS,
  })
  await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: 'Use your passkey' }).click()
  await expect(page.getByText(NOTHING_YET)).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await expect(page).toHaveURL(/\/settings$/)
  await page.waitForLoadState('networkidle')
  await integrations.getByRole('button', { name: 'Connect' }).click()
  await expect(integrations.getByText(/^Connected\./)).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
})

for (const theme of THEMES) {
  test(`no axe violations and nothing wider than a phone in the ${theme} theme`, async ({
    page,
    userId,
  }) => {
    await page.setViewportSize(PHONE)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await plugInDevice(page)
    await signIn(page, userId)
    await openSecurity(page)
    await expectNoAxeViolations(page)

    await page.getByRole('button', { name: 'Set up an app' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await settle(page)
    await expectNoAxeViolations(page)
    await page.getByRole('button', { name: 'Cancel' }).click()

    await setUpAuthenticator(page)
    await settle(page)
    await expectNoAxeViolations(page)
    await codesSaved(page)
    await addPasskey(page)
    await settle(page)
    await expectNoAxeViolations(page)
    await expectNoSidewaysScroll(page)

    await signIn(page, userId)
    await page.goto('/login/verify')
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('button', { name: 'Use your passkey' })).toBeVisible()
    await expectNoAxeViolations(page)
    await expectNoSidewaysScroll(page)
  })
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
}
