import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import {
  CHAT_FIXTURE_ID,
  CHAT_FIXTURE_TITLE,
  seedChatFixtures,
  touchConversation,
} from '../support/database'
import { SIGNED_IN_ENABLED } from '../support/e2e-config'

// Owner bug: the Cy tab opened the most recent conversation. It must always
// land on the general /chat page: a new chat with the recent conversations
// listed under it, whatever conversations exist and wherever it is tapped from.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const TAB_BAR = 'nav[aria-label="Main"]'
const SIDEBAR = 'aside[aria-label="Main sidebar"]'
const GENERAL_PAGE = /\/chat$/
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const THEMES = ['light', 'dark'] as const
// Axe reads colours mid-fade until the page's reveal settles.
const SETTLE_TIMEOUT_MS = 10_000
const CY_REPLY = 'Happy to help with that.'

test.beforeAll(async () => {
  // A conversation exists, so an auto-resume would have somewhere to go.
  if (SIGNED_IN_ENABLED) await seedChatFixtures()
})

test.beforeEach(async () => {
  // The list holds only the 5 most recent: make the fixture one of them, whatever
  // other specs (or this one's new chats) created since the seed.
  if (SIGNED_IN_ENABLED) await touchConversation(CHAT_FIXTURE_ID)
})

const recentList = (page: Page): Locator =>
  page.getByRole('navigation', { name: 'Recent conversations' })

const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message Cy' })

/** The general page: a new chat, `listed` in the list under it, and no past conversation open. */
async function expectGeneralPage(page: Page, listed: string = CHAT_FIXTURE_TITLE): Promise<void> {
  await expect(page).toHaveURL(GENERAL_PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New chat')
  await expect(recentList(page).getByRole('link', { name: listed })).toBeVisible()
  await expect(composer(page)).toBeVisible()
  // The fixture's history is not on screen: nothing was resumed.
  await expect(page.getByText('Can you look at my week?')).toHaveCount(0)
}

/** Answers every /api/chat call with one short text reply (a UI-message stream). */
async function fakeTextReply(page: Page): Promise<void> {
  const chunks = [
    { type: 'start' },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: CY_REPLY },
    { type: 'text-end', id: 't1' },
    { type: 'finish' },
  ]
  await page.route('**/api/chat', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
      body: [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join(''),
    }),
  )
}

/**
 * Starts a new chat on /chat and waits for its first exchange to title it.
 * Returns that title (the first message), unique per call.
 */
async function startChat(page: Page): Promise<string> {
  await fakeTextReply(page)
  await page.goto('/chat')
  const message = `Cy tab probe ${Date.now()}`
  await expect(async () => {
    await composer(page).fill(message)
    await composer(page).press('Enter')
    await expect(page.getByText(CY_REPLY)).toBeVisible({ timeout: 1_000 })
  }).toPass()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(message)
  return message
}

/** After the Cy tab: the started chat is gone from the screen and listed instead. */
async function expectFreshAfter(page: Page, started: string): Promise<void> {
  await expectGeneralPage(page, started)
  await expect(page.getByText(CY_REPLY)).toHaveCount(0)
  await expect(composer(page)).toHaveValue('')
}

async function shot(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
}

test.describe('phone', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('the Cy tab lands on the general page, not the latest conversation', async ({ page }) => {
    await page.goto('/calendar')
    const cyTab = page.locator(TAB_BAR).getByRole('link', { name: 'Cy' })
    await cyTab.click()
    await expectGeneralPage(page)
    await expect(cyTab).toHaveAttribute('aria-current', 'page')
    await shot(page, 'cy-tab-375')
  })

  test('from inside a conversation the Cy tab still goes back to the general page', async ({
    page,
  }) => {
    await page.goto('/chat')
    await recentList(page).getByRole('link', { name: CHAT_FIXTURE_TITLE }).click()
    await expect(page).toHaveURL(new RegExp(`/chat/${CHAT_FIXTURE_ID}$`))
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(CHAT_FIXTURE_TITLE)
    await page.locator(TAB_BAR).getByRole('link', { name: 'Cy' }).click()
    await expectGeneralPage(page)
  })

  test('after a new chat starts on /chat, the Cy tab opens another new chat', async ({ page }) => {
    const started = await startChat(page)
    await page.locator(TAB_BAR).getByRole('link', { name: 'Cy' }).click()
    await expectFreshAfter(page, started)
  })

  for (const theme of THEMES) {
    test(`the general page has no axe violations (${theme})`, async ({ page }) => {
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto('/chat')
      await expectGeneralPage(page)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})

test.describe('desktop', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('the sidebar Cy link lands on the general page too', async ({ page }) => {
    await page.goto('/calendar')
    await page.locator(SIDEBAR).getByRole('link', { name: 'Cy' }).click()
    await expectGeneralPage(page)
  })

  test('after a new chat starts on /chat, the sidebar Cy link opens another new chat', async ({
    page,
  }) => {
    const started = await startChat(page)
    await page.locator(SIDEBAR).getByRole('link', { name: 'Cy' }).click()
    await expectFreshAfter(page, started)
  })
})
