import type { BrowserContext } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import {
  createSession,
  deleteSession,
  deleteUser,
  grantCredits,
  readCalendarPrefs,
  seedUnansweredUser,
} from '../support/database'
import { SESSION_COOKIE } from '../support/e2e-config'

// The one-time sharing setup step, end to end: each answer closes the dialog
// and saves prefs; an unreachable rate limiter fails open here and closed for Cy. Each test signs in
// as its OWN fresh user (no prefs row), so the seeded user other specs read is
// never touched. The fake Upstash fails the limiter for ids carrying
// LIMITER_DOWN_MARKER (support/fake-upstash.mjs).
const LIMITER_DOWN_MARKER = 'e2e-limiter-down'
const DIALOG_NAME = 'Share with friends?'
const UNAVAILABLE_TEXT = 'Service unavailable, try again'

interface Answer {
  readonly button: string
  readonly shareDetailsByDefault: boolean
  readonly defaultVisibility: 'friends' | 'private'
}

const ANSWERS: readonly Answer[] = [
  { button: 'Share with friends', shareDetailsByDefault: true, defaultVisibility: 'friends' },
  { button: 'Keep private', shareDetailsByDefault: false, defaultVisibility: 'private' },
]

async function signInAsFreshUser(
  context: BrowserContext,
  baseURL: string | undefined,
  idPrefix: string,
): Promise<{ readonly userId: string; readonly token: string }> {
  const userId = await seedUnansweredUser(idPrefix)
  const token = await createSession(userId)
  // Same cookie name and url as the fixture's: this replaces it.
  await context.addCookies([
    { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
  ])
  return { userId, token }
}

for (const answer of ANSWERS) {
  test(`"${answer.button}" closes the dialog and saves the prefs`, async ({
    page,
    context,
    baseURL,
  }) => {
    const { userId, token } = await signInAsFreshUser(context, baseURL, 'e2e-sharing')
    try {
      await page.goto('/settings')
      const dialog = page.getByRole('dialog', { name: DIALOG_NAME })
      await dialog.getByRole('button', { name: answer.button }).click()
      await expect(dialog).toBeHidden()

      await expect
        .poll(async () => (await readCalendarPrefs(userId))?.sharingSetupAt != null)
        .toBe(true)
      const prefs = await readCalendarPrefs(userId)
      expect(prefs?.shareDetailsByDefault).toBe(answer.shareDetailsByDefault)
      expect(prefs?.defaultVisibility).toBe(answer.defaultVisibility)

      // Answered for good: a reload does not ask again.
      await page.reload()
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await expect(page.getByRole('dialog', { name: DIALOG_NAME })).toHaveCount(0)
    } finally {
      await deleteSession(token)
      await deleteUser(userId)
    }
  })
}

// The limiter (Upstash) being unreachable must not stop a person saving their
// own answer: the shared guard fails OPEN (src/lib/rate-limit-guard.ts).
test('an unreachable rate limiter still saves the answer and closes the dialog', async ({
  page,
  context,
  baseURL,
}) => {
  const { userId, token } = await signInAsFreshUser(context, baseURL, LIMITER_DOWN_MARKER)
  try {
    await page.goto('/settings')
    const dialog = page.getByRole('dialog', { name: DIALOG_NAME })
    await dialog.getByRole('button', { name: 'Share with friends' }).click()
    await expect(dialog).toBeHidden()
    await expect
      .poll(async () => (await readCalendarPrefs(userId))?.shareDetailsByDefault)
      .toBe(true)
  } finally {
    await deleteSession(token)
    await deleteUser(userId)
  }
})

// Cy spends model credits, so its route fails CLOSED while the limiter is down.
test('Cy chat refuses with the unavailable message while the limiter is unreachable', async ({
  context,
  baseURL,
}) => {
  const { userId, token } = await signInAsFreshUser(context, baseURL, LIMITER_DOWN_MARKER)
  try {
    await grantCredits(userId)
    const response = await context.request.post('/api/chat', {
      data: {
        messages: [{ role: 'user', content: 'hi' }],
        conversationId: '123e4567-e89b-12d3-a456-426614174000',
      },
    })
    expect(response.status()).toBe(503)
    expect(await response.json()).toEqual({ error: UNAVAILABLE_TEXT })
  } finally {
    await deleteSession(token)
    await deleteUser(userId)
  }
})
