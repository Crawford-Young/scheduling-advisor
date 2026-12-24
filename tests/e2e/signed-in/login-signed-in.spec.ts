import { SEEDED_USER } from '../support/e2e-config'
import { axeViolations } from '../support/axe'
import { expect, test } from '../support/signed-in'

// One Google account per person at sign-in (docs/agents/auth-and-google.md):
// /login for someone already signed in offers Continue and Sign out, never the
// Google button, at phone width and with no axe violations in either theme;
// after a refused calendar connect it says only to connect the sign-in account.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const WIDE_PHONE_VIEWPORT = { width: 390, height: 844 }
const THEMES = ['light', 'dark'] as const
const SETTLE_TIMEOUT_MS = 10_000
/** Both signed-in states: the plain one and the one after a refused calendar connect. */
const LOGIN_URLS = ['/login', '/login?google=connect'] as const
const signedInAs = (name: string): string =>
  `You're signed in as ${name}. Sign out first to use another Google account.`
const SIGNED_IN_AS = signedInAs(SEEDED_USER.name)
/** A Google name can be one word this long. */
const LONGEST_ONE_WORD_NAME = 'M'.repeat(50)

test('/login signed in offers Continue to the page it was sent from, and no Google button', async ({
  page,
}) => {
  await page.setViewportSize(PHONE_VIEWPORT)
  await page.goto('/login?callbackUrl=%2Fevents')

  await expect(page.getByText(SIGNED_IN_AS)).toBeVisible()
  await expect(page.getByText(SEEDED_USER.email)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(0)
  const continueLink = page.getByRole('link', { name: 'Continue' })
  await expect(continueLink).toHaveAttribute('href', '/events')

  await continueLink.click()
  await expect(page).toHaveURL(/\/events$/)
})

test('/login signed in breaks a one-word 50-character name at 390px', async ({ page }) => {
  await page.setViewportSize(WIDE_PHONE_VIEWPORT)
  await page.goto('/login')
  const line = page.getByText(SIGNED_IN_AS)
  await expect(line).toBeVisible()

  // The shared seeded person keeps their short name: the served line gets the long one.
  await line.evaluate((element, text) => {
    element.textContent = text
  }, signedInAs(LONGEST_ONE_WORD_NAME))

  const longLine = page.getByText(signedInAs(LONGEST_ONE_WORD_NAME))
  const widths = await longLine.evaluate((element) => ({
    content: element.scrollWidth,
    box: element.clientWidth,
    page: document.documentElement.scrollWidth,
  }))
  expect(widths.content).toBeLessThanOrEqual(widths.box)
  expect(widths.page).toBeLessThanOrEqual(WIDE_PHONE_VIEWPORT.width)
})

test('/login after a refused calendar connect says only to connect the sign-in account', async ({
  page,
}) => {
  await page.goto('/login?google=connect&callbackUrl=%2Fevents')

  // By its text, not the status role: the dev server's own indicator is a status too.
  await expect(
    page.getByText('Connect the Google account you sign in with.', { exact: true }),
  ).toBeVisible()
  await expect(page.getByText(/Sign out first/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  const continueLink = page.getByRole('link', { name: 'Continue' })
  await expect(continueLink).toHaveAttribute('href', '/settings')

  await continueLink.click()
  await expect(page).toHaveURL(/\/settings$/)
})

test('Sign out on /login signs out and offers Google again', async ({ page }) => {
  await page.goto('/login')

  await page.getByRole('button', { name: 'Sign out' }).click()

  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible()
  await expect(page.getByText(SIGNED_IN_AS)).toHaveCount(0)
  await expect(page).toHaveURL(/\/login$/)
})

for (const theme of THEMES) {
  test(`/login signed in has no WCAG AA axe violations at 375px in the ${theme} theme`, async ({
    page,
  }) => {
    await page.setViewportSize(PHONE_VIEWPORT)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    for (const url of LOGIN_URLS) {
      await page.goto(url)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    }
  })
}
