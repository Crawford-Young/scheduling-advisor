import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'

// The Settings install hint (cybond-specs#5). A real install needs a real
// phone; this pins what a browser can show: the iOS steps, the Install button
// once the browser's prompt arrives, and axe with the row showing.
const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000

test.describe('on an iPhone', () => {
  test.use({ userAgent: IPHONE_SAFARI })

  for (const theme of THEMES) {
    test(`Settings shows the Share-sheet steps in the Integrations section, axe clean in the ${theme} theme`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto('/settings')
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      const integrations = page.locator('#integrations')
      await expect(integrations.getByText('Install Cybond')).toBeVisible()
      await expect(integrations.getByText('Tap Share, then Add to Home Screen.')).toBeVisible()
      await expect(integrations.getByRole('button', { name: 'Install' })).toHaveCount(0)
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})

test("an Install button appears when the browser offers its prompt, and opens the browser's dialog", async ({
  page,
}) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await page.goto('/settings')
  await expect(page.getByText('Show intro animation', { exact: true })).toBeVisible()
  const install = page.locator('#integrations').getByRole('button', { name: 'Install' })
  // Retried: the shell starts listening only once it has hydrated.
  await expect(async () => {
    await page.evaluate(() => {
      const event = new Event('beforeinstallprompt', { cancelable: true })
      Object.assign(event, {
        prompt: async () => {
          ;(window as unknown as { promptShown: boolean }).promptShown = true
        },
        userChoice: Promise.resolve({ outcome: 'dismissed', platform: 'web' }),
      })
      window.dispatchEvent(event)
    })
    await expect(install).toBeVisible({ timeout: 1_000 })
  }).toPass()
  await install.click()
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { promptShown?: boolean }).promptShown))
    .toBe(true)
  // The prompt is single-use, so the button goes once it is shown.
  await expect(install).toHaveCount(0)
})
