import { test as base, expect } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { REPLY_POLL_INTERVAL_MS } from '@/lib/chat/reply-pending'
import {
  createSession,
  deleteSession,
  deleteUser,
  grantCredits,
  recordChatReply,
  seedGoalsUser,
  seedUnansweredTurn,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'
import { holdChatTurnLock, releaseChatTurnLock } from '../support/turn-lock'

// #899, #872: a page loaded while Cy's reply is still being generated on the
// server (a reload mid-reply, cybond-specs#48) opens the popup on that turn:
// "Cy is still replying…", no second turn can start, and the reply shows once
// it lands. The turn is staged, so no model runs: the question is stored, the
// user's turn lock is held in the fake Upstash, and landing it stores the reply
// and frees the lock, as `/api/chat` does. Each test signs in as its OWN fresh
// user, so the lock and rows are its own.
interface Owner {
  readonly id: string
  readonly conversationId: string
}

const QUESTION = 'Where can a long run fit this week?'
const REPLY = 'Saturday morning has a free two-hour window.'

const test = base.extend<{ readonly owner: Owner }>({
  timezoneId: E2E_TIMEZONE,
  owner: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedGoalsUser()
      // An empty balance swaps the composer for a top-up card.
      await grantCredits(user.id)
      const conversationId = await seedUnansweredTurn(user.id, QUESTION)
      await holdChatTurnLock(user.id, conversationId)
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use({ id: user.id, conversationId })
      await releaseChatTurnLock(user.id)
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

const DESKTOP = { width: 1280, height: 800 } as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
// A few polls: the popup reads again every REPLY_POLL_INTERVAL_MS.
const LANDED_TIMEOUT_MS = REPLY_POLL_INTERVAL_MS * 4
// Long enough for a poll or two to have run while the turn is still pending.
const STILL_PENDING_MS = REPLY_POLL_INTERVAL_MS + 1_000
// How long one click on the fab gets to open the panel before it is retried
// (a click before hydration has no handler yet).
const OPEN_ATTEMPT_MS = 1_000

test('the popup waits for a reply still being generated, then shows it', async ({
  page,
  owner,
}) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS + LANDED_TIMEOUT_MS * 2)
  await page.setViewportSize(DESKTOP)
  const chatPosts: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/chat') {
      chatPosts.push(request.url())
    }
  })
  await page.goto('/calendar', { timeout: COLD_ROUTE_TIMEOUT_MS })

  const panel = page.getByRole('dialog', { name: 'Cy assistant' })
  // Clicks again only while the panel is still shut: once it opens the fab
  // unmounts, and a click on it would wait out the test.
  await expect(async () => {
    if (!(await panel.isVisible())) await page.getByRole('button', { name: 'Open Cy' }).click()
    await expect(panel).toBeVisible({ timeout: OPEN_ATTEMPT_MS })
  }).toPass({ timeout: COLD_ROUTE_TIMEOUT_MS })

  const composer = panel.getByRole('textbox', { name: 'Message Cy' })
  const send = panel.getByRole('button', { name: 'Send', exact: true })
  await expect(panel.getByText(QUESTION)).toBeVisible()
  await expect(panel.getByText('Cy is still replying…')).toBeVisible()
  // No second turn: Send stays disabled with text typed, and Enter sends nothing.
  await composer.fill('And a swim?')
  await expect(send).toBeDisabled()
  await composer.press('Enter')
  await page.waitForTimeout(STILL_PENDING_MS)
  await expect(panel.getByText('Cy is still replying…')).toBeVisible()
  expect(chatPosts).toEqual([])

  await recordChatReply(owner.conversationId, REPLY)
  await releaseChatTurnLock(owner.id)

  await expect(panel.getByText(REPLY)).toBeVisible({ timeout: LANDED_TIMEOUT_MS })
  await expect(panel.getByText('Cy is still replying…')).toBeHidden()
  await expect(composer).toHaveValue('And a swim?')
  await expect(send).toBeEnabled()
  expect(chatPosts).toEqual([])
})
