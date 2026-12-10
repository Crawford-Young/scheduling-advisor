import { test, expect } from '../support/signed-in'
import {
  CHAT_FIXTURE_ID,
  CHAT_FIXTURE_TITLE,
  deleteSession,
  seedChatFixtures,
} from '../support/database'
import { SIGNED_IN_ENABLED } from '../support/e2e-config'

// #461: a session that ends while the chat is open. The next message is
// answered 401 (by the proxy, or by the route's own auth()), the row offers
// sign-in instead of Retry, and sign-in is asked to come back to this chat.
const CHAT_PATH = `/chat/${CHAT_FIXTURE_ID}`
const COLD_ROUTE_TIMEOUT_MS = 90_000

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedChatFixtures()
})

test('an expired session sends the chat to /login and back to this chat', async ({
  page,
  sessionToken,
}) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await page.goto(CHAT_PATH)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(CHAT_FIXTURE_TITLE)

  await deleteSession(sessionToken)
  const composer = page.getByRole('textbox', { name: 'Message Cy' })
  await composer.fill('Are you there?')
  await composer.press('Enter')

  // Scoped to main: Next's route announcer is a second, empty alert.
  await expect(page.getByRole('main').getByRole('alert')).toHaveText('You are signed out.')
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Sign in again' }).click()

  // /login is not a warmed route, so its first compile can outlast the default wait.
  await expect(page).toHaveURL(/\/login\?callbackUrl=/, { timeout: COLD_ROUTE_TIMEOUT_MS })
  await expect(page.locator('input[name="callbackUrl"]')).toHaveValue(CHAT_PATH)
})
