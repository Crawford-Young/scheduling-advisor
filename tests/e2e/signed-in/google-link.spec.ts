import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import {
  ageLastProof,
  forgetGoogleSignIn,
  googleSignInsOf,
  openSessionsOf,
  proveEmail,
  userIdByEmail,
} from '../support/database'
import { newestSignInCode } from '../support/emails'
import { FAKE_GOOGLE_UNVERIFIED_MARK, fakeGoogleEmailOf } from '../support/fake-google.mjs'
import { useGoogleAccount, visitFakeGoogle } from '../support/google-consent'
import {
  enterCode,
  expect,
  expectNoAxeViolations,
  expectNoSidewaysScroll,
  openSecurity,
  signIn,
  test,
} from '../support/second-step'
import { settle } from '../support/settle'

// cybond-specs#63: Google added to an account as a way to sign in, and taken
// away again, against the fake Google and the fake email provider.
const THEMES = ['light', 'dark'] as const
const SIZES = [
  { width: 375, height: 812 },
  { width: 1280, height: 900 },
] as const
const FAILED = 'Something went wrong'
const FAILED_KEY = 'e2e-failed-toast'
// The first visit to a page also compiles it here.
const OPEN_TIMEOUT_MS = 60_000

const addressOf = (userId: string): string => `${userId}@example.test`
const section = (page: Page): Locator => page.getByRole('region', { name: 'Google sign-in' })

async function signOut(page: Page): Promise<void> {
  await page.goto('/me')
  await page.waitForLoadState('networkidle')
  await page.getByRole('main').getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/, { timeout: OPEN_TIMEOUT_MS })
  await page.goto('/login?callbackUrl=%2Fsettings%2Fsecurity')
  await page.waitForLoadState('networkidle')
}

async function backOnSecurity(page: Page, says: string): Promise<void> {
  await expect(section(page).getByText(says)).toBeVisible({ timeout: OPEN_TIMEOUT_MS })
  await page.waitForLoadState('networkidle')
}

async function unlink(page: Page): Promise<void> {
  await section(page).getByRole('button', { name: 'Unlink Google' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Unlink Google' }).click()
}

test.beforeEach(async ({ context, userId }) => {
  await visitFakeGoogle(context)
  await proveEmail(userId)
  await forgetGoogleSignIn(userId)
})

test('Google is linked, signs in, is unlinked, and a code by email signs in instead', async ({
  page,
  context,
  userId,
}) => {
  const account = `e2e-linked-${randomUUID()}`
  await useGoogleAccount(context, account)
  // The page is left at once, so what it says on the way is written down.
  await page.addInitScript(
    ([failed, key]) => {
      new MutationObserver(() => {
        if (document.body?.textContent.includes(failed)) window.localStorage.setItem(key, 'shown')
      }).observe(document, { childList: true, subtree: true })
    },
    [FAILED, FAILED_KEY] as const,
  )

  await signIn(page, userId)
  await openSecurity(page)
  await section(page).getByRole('button', { name: 'Link Google' }).click()
  await backOnSecurity(page, 'Google is linked.')
  await expect(page).toHaveURL('/settings/security')
  expect(await page.evaluate((key) => window.localStorage.getItem(key), FAILED_KEY)).toBeNull()
  expect(await googleSignInsOf(userId)).toEqual([account])
  expect(await userIdByEmail(addressOf(userId))).toBe(userId)

  await signOut(page)
  await page.getByRole('button', { name: 'Continue with Google' }).click()
  await backOnSecurity(page, 'Google is linked.')
  expect(await openSessionsOf(userId)).toBe(1)
  expect(await userIdByEmail(fakeGoogleEmailOf(account))).toBeNull()

  await unlink(page)
  await backOnSecurity(page, 'Google is not linked.')
  // The pressed button is gone, so focus moves to the one in its place.
  await expect(section(page).getByRole('button', { name: 'Link Google' })).toBeFocused()
  expect(await googleSignInsOf(userId)).toEqual([])
  expect(await openSessionsOf(userId)).toBe(1)

  await signOut(page)
  await page.getByLabel('Email address').fill(addressOf(userId))
  await page.getByRole('button', { name: 'Email me a code' }).click()
  await expect(page).toHaveURL('/login/code', { timeout: OPEN_TIMEOUT_MS })
  await page.waitForLoadState('networkidle')
  const code = await newestSignInCode(addressOf(userId))
  await enterCode(page.getByLabel('Code from your email'), code)
  await expect(page).toHaveURL('/settings/security', { timeout: OPEN_TIMEOUT_MS })
  await backOnSecurity(page, 'Google is not linked.')
})

test('linking takes a recent proof first', async ({ page, userId }) => {
  await signIn(page, userId)
  await openSecurity(page)
  await ageLastProof(userId)
  await section(page).getByRole('button', { name: 'Link Google' }).click()
  await expect(page).toHaveURL('/login/verify?callbackUrl=%2Fsettings%2Fsecurity%3Fconfirmed%3D1', {
    timeout: OPEN_TIMEOUT_MS,
  })
  expect(await googleSignInsOf(userId)).toEqual([])
})

for (const theme of THEMES) {
  test(`no axe violations and nothing wider than the screen in the ${theme} theme`, async ({
    page,
    context,
    userId,
  }) => {
    const check = async (name: string): Promise<void> => {
      for (const size of SIZES) {
        await page.setViewportSize(size)
        await settle(page)
        const shots = process.env.E2E_SHOTS_DIR
        const path = `${shots}/google-link-${name}-${size.width}-${theme}.png`
        if (shots) await page.screenshot({ path })
        await expectNoAxeViolations(page)
        await expectNoSidewaysScroll(page)
      }
    }
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await signIn(page, userId)
    await openSecurity(page)
    await check('not-linked')

    // Google has not verified this one's address, so nothing is linked.
    await useGoogleAccount(context, `e2e-${FAKE_GOOGLE_UNVERIFIED_MARK}-${randomUUID()}`)
    await section(page).getByRole('button', { name: 'Link Google' }).click()
    await expect(section(page).getByRole('alert')).toHaveText(
      /^Google has not verified the email address of that account yet\./,
      { timeout: OPEN_TIMEOUT_MS },
    )
    await page.waitForLoadState('networkidle')
    expect(await googleSignInsOf(userId)).toEqual([])
    await check('refused')

    await useGoogleAccount(context, `e2e-linked-${randomUUID()}`)
    await section(page).getByRole('button', { name: 'Link Google' }).click()
    await backOnSecurity(page, 'Google is linked.')
    await expect(section(page).getByRole('alert')).toHaveCount(0)
    await check('linked')
    await section(page).getByRole('button', { name: 'Unlink Google' }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await check('unlink')
    await page.getByRole('button', { name: 'Cancel' }).click()

    await proveEmail(userId, false)
    await page.reload()
    await backOnSecurity(page, 'You cannot unlink it now.')
    await expect(section(page).getByRole('button')).toHaveCount(0)
    await check('held')
  })
}
