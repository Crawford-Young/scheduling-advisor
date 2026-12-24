import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { waitForHydration } from '../support/hydration'
import { countPushSubscriptions, createPushSubscription } from '../support/push-subscriptions'

// The plain press through the Me tab is in phone-sidebar.spec.ts.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
// Room for a cold dev compile of /login while other workers load the server.
const NAVIGATION_TIMEOUT_MS = 30_000

test.use({ viewport: PHONE_VIEWPORT })

/** Opens /me on a device subscribed to push; returns its endpoint. */
async function openMeSubscribed(page: Page): Promise<string> {
  const endpoint = `https://push.example.com/${randomUUID()}`
  await createPushSubscription(endpoint)
  // A dev server registers no worker, so the browser's half is stood in for.
  await page.addInitScript((subscribed) => {
    const subscription = { endpoint: subscribed, unsubscribe: async () => true }
    const registration = { pushManager: { getSubscription: async () => subscription } }
    Object.defineProperty(navigator, 'serviceWorker', {
      value: { ready: Promise.resolve(registration), getRegistration: async () => registration },
    })
  }, endpoint)
  await page.goto('/me')
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' })
  await waitForHydration(page, 'main form button[type="submit"]')
  return endpoint
}

/** Holds the removal of `endpoint`, and every server action queued behind it, until released. */
async function holdRemoval(page: Page, endpoint: string): Promise<() => void> {
  let release = (): void => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/me', async (route) => {
    if (route.request().postData()?.includes(endpoint)) await released
    await route.fallback()
  })
  return release
}

/** Fails unless the session is over: signed in, /calendar opens. */
async function expectSignedOut(page: Page): Promise<void> {
  await page.goto('/calendar')
  await expect(page).toHaveURL(/\/login/)
}

test('Sign out takes this device off push first', async ({ page }) => {
  const endpoint = await openMeSubscribed(page)
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login/, { timeout: NAVIGATION_TIMEOUT_MS })
  expect(await countPushSubscriptions(endpoint)).toBe(0)
})

test('Sign out goes through while the removal hangs', async ({ page }) => {
  const release = await holdRemoval(page, await openMeSubscribed(page))
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/, { timeout: NAVIGATION_TIMEOUT_MS })
  release()
  await expectSignedOut(page)
})

test('Sign out that fails every way stays on the page and says so', async ({ page }) => {
  // The sign-out action waits behind the removal, and Auth.js's endpoint refuses
  // a sign-out with no CSRF token (it answers /login?error=MissingCSRF).
  const release = await holdRemoval(page, await openMeSubscribed(page))
  await page.route('**/api/auth/csrf', (route) => route.abort('connectionreset'))
  const signOut = page.getByRole('button', { name: 'Sign out' })
  await signOut.click()
  await expect(signOut).toHaveAttribute('aria-disabled', 'true')

  await expect(page.getByText('Could not sign you out.')).toBeVisible({
    timeout: NAVIGATION_TIMEOUT_MS,
  })
  await expect(page).toHaveURL(/\/me$/)
  await expect(signOut).not.toHaveAttribute('aria-disabled')

  // Once the removal ends, the sign-out waiting behind it runs, and is a real one.
  release()
  await expect(page).toHaveURL(/\/login$/, { timeout: NAVIGATION_TIMEOUT_MS })
  await expectSignedOut(page)
})

test.describe('without JavaScript', () => {
  // The sidebar, not /me: it is in the first HTML, outside any streamed part.
  test.use({ javaScriptEnabled: false, viewport: DESKTOP_VIEWPORT })

  test('Sign out still signs the user out', async ({ page }) => {
    await page.goto('/calendar')
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(/\/login/, { timeout: NAVIGATION_TIMEOUT_MS })
  })
})
