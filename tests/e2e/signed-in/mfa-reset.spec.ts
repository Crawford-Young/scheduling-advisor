import type { Page } from '@playwright/test'
import { endResetWait, openSessionsOf, proveEmail } from '../support/database'
import { emailsTo, refuseEmails } from '../support/emails'
import {
  codeNow,
  codesSaved,
  enterCode,
  expect,
  expectNoAxeViolations,
  expectNoSidewaysScroll,
  openSecurity,
  SETTLE_TIMEOUT_MS,
  setUpAuthenticator,
  signIn,
  test,
} from '../support/second-step'
import { settle } from '../support/settle'

// cybond-specs#63: getting back in after losing the second step, and stopping
// someone else who tries. Emails go to the fake provider (support/fake-resend.mjs).
const THEMES = ['light', 'dark'] as const
const PHONE = { width: 375, height: 812 } as const
const CODE_SUBJECT = 'Your Cybond code'
const WARNING_SUBJECT = 'Your Cybond second step is being reset'
const CANCELLED_SUBJECT = 'Your Cybond reset was cancelled'

const addressOf = (userId: string): string => `${userId}@example.test`

/** The newest email of a kind, once it has arrived. */
async function newest(userId: string, subject: string): Promise<string> {
  let text: string | undefined
  await expect(async () => {
    const emails = await emailsTo(addressOf(userId))
    text = emails.findLast((email) => email.subject === subject)?.text
    expect(text).toBeDefined()
  }).toPass({ timeout: SETTLE_TIMEOUT_MS })
  return text ?? ''
}

/** Turns the second step on, and hands back this device's cookies and the app's key. */
async function secure(page: Page, userId: string): Promise<{ readonly secret: string }> {
  await proveEmail(userId)
  await signIn(page, userId)
  await openSecurity(page)
  const { secret } = await setUpAuthenticator(page)
  await codesSaved(page)
  return { secret }
}

/** Signs in again without the second step, and opens the reset from there. */
async function openReset(page: Page, userId: string): Promise<void> {
  await signIn(page, userId)
  await page.goto('/login/verify')
  await page.getByRole('link', { name: 'Lost your device and your codes?' }).click()
  await expect(page).toHaveURL('/login/reset')
  await page.waitForLoadState('networkidle')
}

/** Asks for a code and types the one that arrives; the press that spends it is the caller's. */
async function typeEmailedCode(page: Page, userId: string): Promise<void> {
  const before = (await emailsTo(addressOf(userId))).length
  await page.getByRole('button', { name: 'Email me a code' }).click()
  const field = page.getByLabel('Code from your email')
  await expect(field).toBeFocused({ timeout: SETTLE_TIMEOUT_MS })
  expect(await emailsTo(addressOf(userId))).toHaveLength(before + 1)
  await field.fill(/\b\d{6}\b/.exec(await newest(userId, CODE_SUBJECT))?.[0] ?? '')
}

/** The set-up page after a reset: the account's email first. */
async function answerSetUpCode(page: Page, userId: string): Promise<void> {
  await typeEmailedCode(page, userId)
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('button', { name: 'Add a passkey' })).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  await page.waitForLoadState('networkidle')
}

async function startReset(page: Page, userId: string): Promise<void> {
  await openReset(page, userId)
  await typeEmailedCode(page, userId)
  await page.getByRole('button', { name: 'Start the reset' }).click()
  await expect(page.getByRole('heading', { name: 'Your reset has started' })).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
}

test('a lost second step is reset after the wait, and a new one set up', async ({
  page,
  userId,
}) => {
  await secure(page, userId)
  await startReset(page, userId)
  await expect(page.getByRole('button', { name: 'Email me a code' })).toHaveCount(0)
  await page.goto('/goals')
  await expect(page).toHaveURL('/login/verify?callbackUrl=%2Fgoals')

  expect(await endResetWait(userId)).toBe(1)
  await page.goto('/login/reset')
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('heading', { name: 'Finish your reset' })).toBeVisible()
  await typeEmailedCode(page, userId)
  await page.getByRole('button', { name: 'Finish the reset' }).click()
  await expect(page.getByRole('link', { name: 'Sign in again' })).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  expect(await openSessionsOf(userId)).toBe(0)

  // Nothing opens but the set-up page, until there is a second step again.
  await signIn(page, userId)
  await page.goto('/goals')
  await expect(page).toHaveURL('/login/setup?callbackUrl=%2Fgoals')
  expect((await page.request.post('/api/chat', { data: {} })).status()).toBe(401)
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('button', { name: 'Add a passkey' })).toHaveCount(0)
  await answerSetUpCode(page, userId)
  await setUpAuthenticator(page)
  await codesSaved(page)
  await page.getByRole('link', { name: 'Continue' }).click()
  await expect(page).toHaveURL(/\/goals$/, { timeout: SETTLE_TIMEOUT_MS })
})

test('no reset starts when its warning email is refused', async ({ page, userId }) => {
  await secure(page, userId)
  await refuseEmails(addressOf(userId), WARNING_SUBJECT)
  await openReset(page, userId)
  await typeEmailedCode(page, userId)
  await page.getByRole('button', { name: 'Start the reset' }).click()
  await expect(page.getByRole('main').getByRole('alert')).toHaveText(
    'The email could not be sent. Try again in a few minutes.',
    { timeout: SETTLE_TIMEOUT_MS },
  )
  expect(await endResetWait(userId)).toBe(0)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Reset your second step' })).toBeVisible()
})

test('a signed-in device is warned, and cancels it', async ({ page, userId, browser }) => {
  await secure(page, userId)
  const thief = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  await startReset(await thief.newPage(), userId)

  await page.goto('/goals')
  const notice = page.getByRole('region', { name: 'Security warning' })
  await expect(notice).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await page.waitForLoadState('networkidle')
  await notice.getByRole('button', { name: 'Cancel the reset' }).click()
  await expect(notice).toHaveCount(0, { timeout: SETTLE_TIMEOUT_MS })
  await expect(page.getByText('The reset is cancelled.')).toBeVisible()
  expect(await newest(userId, CANCELLED_SUBJECT)).toMatch(/from a signed-in device: .*Chrome/)
  expect(await endResetWait(userId)).toBe(0)
  await thief.close()
})

test('the emailed link cancels it without signing in, on a press', async ({ page, userId }) => {
  await secure(page, userId)
  await startReset(page, userId)
  const link = /https?:\/\/\S+/.exec(await newest(userId, WARNING_SUBJECT))?.[0] ?? ''
  await page.context().clearCookies()
  await page.goto(link)
  await page.waitForLoadState('networkidle')
  await page.getByRole('button', { name: 'Cancel the reset' }).click()
  await expect(page.getByRole('main').getByText('The reset is cancelled.')).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  })
  await expect(page.getByRole('link', { name: 'Open Cybond' })).toBeFocused()
  expect(await newest(userId, CANCELLED_SUBJECT)).toContain('with the link we emailed you')
  expect(await endResetWait(userId)).toBe(0)
})

test('finding the device after all cancels it', async ({ page, userId }) => {
  const { secret } = await secure(page, userId)
  await startReset(page, userId)
  await page.goto('/login/verify')
  await page.waitForLoadState('networkidle')
  await enterCode(page.getByLabel('Code from your authenticator app'), codeNow(secret, 1))
  await expect(page).not.toHaveURL(/login/, { timeout: SETTLE_TIMEOUT_MS })
  await newest(userId, CANCELLED_SUBJECT)
  expect(await endResetWait(userId)).toBe(0)
})

for (const theme of THEMES) {
  test(`no axe violations and nothing wider than a phone in the ${theme} theme`, async ({
    page,
    userId,
    browser,
  }) => {
    const check = async (on: Page, name: string): Promise<void> => {
      await settle(on)
      const shots = process.env.E2E_SHOTS_DIR
      if (shots) await on.screenshot({ path: `${shots}/${name}-${theme}.png`, fullPage: true })
      await expectNoAxeViolations(on)
      await expectNoSidewaysScroll(on)
    }
    await page.setViewportSize(PHONE)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await secure(page, userId)
    const other = await browser.newContext({
      baseURL: test.info().project.use.baseURL,
      viewport: PHONE,
    })
    await other.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    const lost = await other.newPage()

    await openReset(lost, userId)
    await check(lost, 'reset')
    await typeEmailedCode(lost, userId)
    await check(lost, 'reset-code')
    await lost.getByRole('button', { name: 'Start the reset' }).click()
    await expect(lost.getByRole('heading', { name: 'Your reset has started' })).toBeVisible({
      timeout: SETTLE_TIMEOUT_MS,
    })
    await check(lost, 'reset-started')
    await lost.goto('/login/cancel-reset')
    await check(lost, 'cancel-reset')

    await page.goto('/goals')
    await expect(page.getByRole('region', { name: 'Security warning' })).toBeVisible({
      timeout: SETTLE_TIMEOUT_MS,
    })
    await check(page, 'notice')

    await endResetWait(userId)
    await lost.goto('/login/reset')
    await lost.waitForLoadState('networkidle')
    await typeEmailedCode(lost, userId)
    await lost.getByRole('button', { name: 'Finish the reset' }).click()
    await expect(lost.getByRole('link', { name: 'Sign in again' })).toBeVisible({
      timeout: SETTLE_TIMEOUT_MS,
    })
    await check(lost, 'reset-finished')
    await signIn(lost, userId)
    await lost.goto('/login/setup')
    await lost.waitForLoadState('networkidle')
    await check(lost, 'setup-email')
    await answerSetUpCode(lost, userId)
    await check(lost, 'setup')
    await setUpAuthenticator(lost)
    await codesSaved(lost)
    await check(lost, 'setup-done')
    await other.close()
  })
}
