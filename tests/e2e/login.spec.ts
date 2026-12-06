import { test, expect } from '@playwright/test'
import { axeViolations } from './support/axe'

// cybond-specs#16: /login says what Cybond is before it asks for anything, at
// phone width, with no axe violations in either theme.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const THEMES = ['light', 'dark'] as const
const MIN_TAP_PX = 44
const SETTLE_TIMEOUT_MS = 10_000

test('the login page explains the product before the Google button', async ({ page }) => {
  await page.setViewportSize(PHONE_VIEWPORT)
  await page.goto('/login')

  await expect(page.getByRole('heading', { level: 1, name: 'Cybond' })).toBeVisible()
  await expect(page.getByText('A calendar that plans around you.')).toBeVisible()
  const features = page.getByRole('list', { name: 'What Cybond does' }).getByRole('listitem')
  await expect(features).toHaveText([
    'Plans your week around your fixed events',
    'Habits with weekly targets; friends see only what you share',
    'Reminders on your phone',
  ])
  await expect(
    page.getByText(/Google asks about your calendar only if you connect it/),
  ).toBeVisible()

  const button = page.getByRole('button', { name: 'Continue with Google' })
  const listBox = await page.getByRole('list', { name: 'What Cybond does' }).boundingBox()
  const buttonBox = await button.boundingBox()
  // Read top to bottom: the explanation sits above the button.
  expect(listBox!.y + listBox!.height).toBeLessThanOrEqual(buttonBox!.y)
  expect(buttonBox!.height).toBeGreaterThanOrEqual(MIN_TAP_PX)

  // Nothing overflows sideways at 375px.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBe(0)
})

for (const theme of THEMES) {
  test(`/login has no WCAG AA axe violations at 375px in the ${theme} theme`, async ({ page }) => {
    await page.setViewportSize(PHONE_VIEWPORT)
    await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
    await page.goto('/login')
    await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible()
    await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
  })
}
