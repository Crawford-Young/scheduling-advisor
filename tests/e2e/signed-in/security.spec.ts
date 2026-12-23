import { ageLastProof, openSessionsOf } from '../support/database'
import { addPasskey, plugInDevice } from '../support/passkey-device'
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

// cybond-specs#63: passkeys, the authenticator app and recovery codes, end to
// end. The passkeys are real ones, made and used by Chromium's own virtual
// authenticator, so the browser's half and the server's half are both checked.
const THEMES = ['light', 'dark'] as const
const PHONE = { width: 375, height: 812 } as const
const NOTHING_YET = /Nothing has changed yet/
const CODE_COUNT = 10
const WRONG_CODE = '000000'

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
