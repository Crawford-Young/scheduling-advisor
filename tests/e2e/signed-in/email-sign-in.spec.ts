import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import {
  ageSignIn,
  deleteUser,
  forgetGoogleSignIn,
  openSessionsOf,
  oweSetUp,
  proveEmail,
  userIdByEmail,
} from '../support/database'
import { emailsTo, refuseEmails } from '../support/emails'
import {
  enterCode,
  expect,
  expectNoAxeViolations,
  expectNoSidewaysScroll,
  SETTLE_TIMEOUT_MS,
  test,
} from '../support/second-step'
import { settle } from '../support/settle'

// cybond-specs#63: signing in and signing up with an emailed code. Emails go to
// the fake provider (support/fake-resend.mjs).
const THEMES = ['light', 'dark'] as const
const SIZES = [
  { width: 375, height: 812 },
  { width: 1280, height: 900 },
] as const
const SUBJECT = 'Your Cybond sign-in code'
// The first visit to a page also compiles it here.
const OPEN_TIMEOUT_MS = 60_000

const addressOf = (userId: string): string => `${userId}@example.test`
const newAddress = (): string => `e2e-new-${randomUUID()}@example.test`

async function newestCode(address: string): Promise<string> {
  const emails = await emailsTo(address)
  const text = emails.findLast((email) => email.subject === SUBJECT)?.text ?? ''
  return /\b\d{6}\b/.exec(text)?.[0] ?? ''
}

/** Presses the button of the address form on the page in view. */
async function sendCode(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Email me a code' }).click()
  await expect(page).toHaveURL('/login/code', { timeout: OPEN_TIMEOUT_MS })
  await page.waitForLoadState('networkidle')
}

async function askFromLogin(page: Page, address: string): Promise<void> {
  await page.goto('/login?callbackUrl=%2Fgoals')
  await page.waitForLoadState('networkidle')
  await page.getByLabel('Email address').fill(address)
  await sendCode(page)
}

const typeCode = async (page: Page, code: string): Promise<void> =>
  enterCode(page.getByLabel('Code from your email'), code)

test('a new address gets a code, and an account once it is typed', async ({ page }) => {
  const address = newAddress()
  try {
    await askFromLogin(page, address.toUpperCase())
    await expect(page.getByText(`We sent a code to ${address}.`)).toBeVisible()
    expect(await userIdByEmail(address)).toBeNull()
    await typeCode(page, await newestCode(address))
    await expect(page).toHaveURL(/\/goals$/, { timeout: OPEN_TIMEOUT_MS })
    const userId = await userIdByEmail(address)
    expect(userId).not.toBeNull()
    expect(await openSessionsOf(userId ?? '')).toBe(1)
  } finally {
    const userId = await userIdByEmail(address)
    if (userId !== null) await deleteUser(userId)
  }
})

test('someone with an account signs in to it, after a wrong code', async ({ page, userId }) => {
  await proveEmail(userId)
  await askFromLogin(page, addressOf(userId))
  const code = await newestCode(addressOf(userId))
  await typeCode(page, code === '000000' ? '111111' : '000000')
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'That code did not work. Type the newest one, or ask for another.',
    { timeout: SETTLE_TIMEOUT_MS },
  )
  expect(await openSessionsOf(userId)).toBe(0)
  await typeCode(page, code)
  await expect(page).toHaveURL(/\/goals$/, { timeout: OPEN_TIMEOUT_MS })
  expect(await openSessionsOf(userId)).toBe(1)
})

test('an account whose address was never proven is sent to Google', async ({ page, userId }) => {
  await askFromLogin(page, addressOf(userId))
  await typeCode(page, await newestCode(addressOf(userId)))
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  await expect(page.getByText(/^This address belongs to an account that signs in/)).toBeFocused()
  await expect(page.getByLabel('Code from your email')).toHaveCount(0)
  await expectNoAxeViolations(page)
  expect(await openSessionsOf(userId)).toBe(0)
  await page.goto('/goals')
  await expect(page).toHaveURL('/login?callbackUrl=%2Fgoals')
})

test('an email the provider refuses is said so, and no code is asked for', async ({ page }) => {
  const address = newAddress()
  await refuseEmails(address, SUBJECT)
  await page.goto('/login')
  await page.waitForLoadState('networkidle')
  await page.getByLabel('Email address').fill(address)
  await page.getByRole('button', { name: 'Email me a code' }).click()
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'The email could not be sent. Try again in a few minutes.',
    { timeout: SETTLE_TIMEOUT_MS },
  )
  await expect(page).toHaveURL('/login')
  expect(await emailsTo(address)).toHaveLength(0)
  await page.goto('/login/code')
  await expect(page).toHaveURL('/login')
})

for (const theme of THEMES) {
  test(`no axe violations and nothing wider than the screen in the ${theme} theme`, async ({
    page,
    userId,
  }) => {
    const check = async (name: string): Promise<void> => {
      await page.waitForLoadState('networkidle')
      for (const size of SIZES) {
        await page.setViewportSize(size)
        await settle(page)
        const shots = process.env.E2E_SHOTS_DIR
        const path = `${shots}/${name}-${size.width}-${theme}.png`
        if (shots) await page.screenshot({ path, fullPage: true })
        await expectNoAxeViolations(page)
        await expectNoSidewaysScroll(page)
      }
    }
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await proveEmail(userId)
    await oweSetUp(userId, true)

    await page.goto('/login')
    await expect(page.getByLabel('Email address')).toBeVisible()
    await check('login')
    await askFromLogin(page, addressOf(userId))
    await check('code')

    // Signed in by email while the account has Google: only Google goes further.
    await typeCode(page, await newestCode(addressOf(userId)))
    await expect(page).toHaveURL('/login/setup?callbackUrl=%2Fgoals', { timeout: OPEN_TIMEOUT_MS })
    await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible()
    await check('setup-google')

    // The same account with no Google sign-in: a code by email will do.
    await forgetGoogleSignIn(userId)
    await page.reload()
    await expect(page.getByRole('button', { name: 'Email me a code' })).toBeVisible()
    await expect(page.getByLabel('Email address')).toHaveCount(0)
    await check('setup-code')

    await ageSignIn(userId)
    await page.reload()
    await expect(page.getByLabel('Email address')).toHaveValue(addressOf(userId))
    await check('setup-address')

    await oweSetUp(userId, false)
    await page.goto('/login/verify?callbackUrl=%2Fgoals')
    await expect(page.getByLabel('Email address')).toHaveValue(addressOf(userId))
    await expect(page.getByRole('button', { name: /Google/ })).toHaveCount(0)
    await check('verify')
    await sendCode(page)
    await typeCode(page, await newestCode(addressOf(userId)))
    await expect(page).toHaveURL(/\/goals$/, { timeout: OPEN_TIMEOUT_MS })
  })
}
