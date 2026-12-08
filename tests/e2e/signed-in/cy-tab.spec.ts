import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { CHAT_FIXTURE_ID, CHAT_FIXTURE_TITLE, seedChatFixtures } from '../support/database'
import { E2E_TIMEZONE, SIGNED_IN_ENABLED } from '../support/e2e-config'

// Owner ruling: "cy nav should send to reflections not to chat". The Cy tab
// (tab bar and sidebar) always lands on /reflections, today's check-in above
// the conversation list, whatever conversations exist and wherever it is
// tapped from, and it reads as current there and in every chat. It never opens
// a conversation by itself (the earlier owner bug: the tab resumed the most
// recent one). Reflections is the one home for Cy: the bare /chat index
// redirects there, a row opens its own /chat/<id>, and "New conversation"
// opens /chat/new, which creates its row on the first message (#251).
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const TAB_BAR = 'nav[aria-label="Main"]'
const SIDEBAR = 'aside[aria-label="Main sidebar"]'
const NEW_CHAT_PAGE = /\/chat\/new$/
const REFLECTIONS_PAGE = /\/reflections$/
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const THEMES = ['light', 'dark'] as const
// Axe reads colours mid-fade until the page's reveal settles.
const SETTLE_TIMEOUT_MS = 10_000
const CY_REPLY = 'Happy to help with that.'

// The check-in card is "today" in the viewer's zone: pin it to the seed's.
test.use({ timezoneId: E2E_TIMEZONE })

test.beforeAll(async () => {
  // A conversation exists, so an auto-resume would have somewhere to go.
  if (SIGNED_IN_ENABLED) await seedChatFixtures()
})

const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message Cy' })

/**
 * Reflections: today's check-in above the conversation list holding `listed`,
 * and no chat on screen, new or resumed.
 */
async function expectReflections(page: Page, listed: string = CHAT_FIXTURE_TITLE): Promise<void> {
  await expect(page).toHaveURL(REFLECTIONS_PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Reflections')
  const checkIn = page.getByRole('heading', { level: 2, name: /^Today · / })
  const conversation = page.getByRole('main').getByRole('link', { name: listed })
  await expect(checkIn).toBeVisible()
  await expect(conversation).toBeVisible()
  const checkInBox = await checkIn.boundingBox()
  const conversationBox = await conversation.boundingBox()
  expect(checkInBox?.y ?? Infinity).toBeLessThan(conversationBox?.y ?? -Infinity)
  // No chat is open, new or resumed (the table's Preview column may quote a message).
  await expect(composer(page)).toHaveCount(0)
}

/** The new chat page: a fresh chat, no list of its own, and no past conversation open. */
async function expectNewChat(page: Page): Promise<void> {
  await expect(page).toHaveURL(NEW_CHAT_PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New chat')
  await expect(composer(page)).toBeVisible()
  // The conversation list lives on Reflections only.
  await expect(page.getByRole('link', { name: CHAT_FIXTURE_TITLE })).toHaveCount(0)
  // The fixture's history is not on screen: nothing was resumed.
  await expect(page.getByText('Can you look at my week?')).toHaveCount(0)
}

/** "New conversation" on Reflections: the one in-app way to a new chat. */
async function openNewChat(page: Page): Promise<void> {
  await page.goto('/reflections')
  await page.getByRole('main').getByRole('link', { name: 'New conversation' }).click()
  await expectNewChat(page)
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
 * Starts a new chat from Reflections and waits for its first exchange to title it.
 * Returns that title (the first message), unique per call.
 */
async function startChat(page: Page): Promise<string> {
  await fakeTextReply(page)
  await openNewChat(page)
  const message = `Cy tab probe ${Date.now()}`
  let pressed = false
  await expect(async () => {
    // An Enter that beats hydration is dropped and leaves the text in the
    // composer; a send that went through has cleared it and is never repeated.
    if (!pressed || (await composer(page).inputValue()) !== '') {
      await composer(page).fill(message)
      await composer(page).press('Enter')
      pressed = true
    }
    await expect(page.getByText(CY_REPLY)).toBeVisible({ timeout: 1_000 })
  }).toPass()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(message)
  return message
}

/** After the Cy tab: the started chat is gone from the screen and listed on Reflections. */
async function expectListedAfter(page: Page, started: string): Promise<void> {
  await expectReflections(page)
  await expect(page.getByText(CY_REPLY)).toHaveCount(0)
  // No reload: the action that saves the title after the reply revalidates
  // this list, so the row drops "Untitled" on its own (#251).
  await expect(page.getByRole('main').getByRole('link', { name: started })).toBeVisible()
}

async function shot(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
}

test.describe('phone', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('the Cy tab lands on Reflections, not a chat or the latest conversation', async ({
    page,
  }) => {
    await page.goto('/calendar')
    const tabs = page.locator(TAB_BAR).getByRole('link')
    const cyTab = page.locator(TAB_BAR).getByRole('link', { name: 'Cy' })
    await cyTab.click()
    await expectReflections(page)
    await expect(cyTab).toHaveAttribute('aria-current', 'page')
    await expect(tabs.and(page.locator('[aria-current]'))).toHaveCount(1)
    await shot(page, 'cy-tab-375')
  })

  test('the bare /chat index redirects to Reflections', async ({ page }) => {
    await page.goto('/chat')
    await expectReflections(page)
  })

  test('New conversation opens a new chat that keeps the Cy tab lit and resumes nothing', async ({
    page,
  }) => {
    await openNewChat(page)
    const tabs = page.locator(TAB_BAR).getByRole('link')
    await expect(tabs.and(page.locator('[aria-current]'))).toHaveText(['Cy'])
  })

  test('from inside a conversation the Cy tab is lit and goes to Reflections', async ({ page }) => {
    await page.goto('/reflections')
    await page.getByRole('main').getByRole('link', { name: CHAT_FIXTURE_TITLE }).click()
    await expect(page).toHaveURL(new RegExp(`/chat/${CHAT_FIXTURE_ID}$`))
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(CHAT_FIXTURE_TITLE)
    const cyTab = page.locator(TAB_BAR).getByRole('link', { name: 'Cy' })
    await expect(cyTab).toHaveAttribute('aria-current', 'page')
    await cyTab.click()
    await expectReflections(page)
  })

  test('after a new chat starts, the Cy tab leaves it for Reflections', async ({ page }) => {
    const started = await startChat(page)
    await page.locator(TAB_BAR).getByRole('link', { name: 'Cy' }).click()
    await expectListedAfter(page, started)
  })

  test('a second New conversation opens an empty chat, not the one just started', async ({
    page,
  }) => {
    const started = await startChat(page)
    await openNewChat(page)
    await expect(page.getByText(started)).toHaveCount(0)
    await expect(page.getByText(CY_REPLY)).toHaveCount(0)
    await expect(composer(page)).toHaveValue('')
  })

  for (const theme of THEMES) {
    test(`the new chat page has no axe violations (${theme})`, async ({ page }) => {
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto('/chat/new')
      await expectNewChat(page)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})

test.describe('desktop', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('the sidebar Cy link lands on Reflections too', async ({ page }) => {
    await page.goto('/calendar')
    await page.locator(SIDEBAR).getByRole('link', { name: 'Cy' }).click()
    await expectReflections(page)
  })

  test('after a new chat starts, the sidebar Cy link leaves it for Reflections', async ({
    page,
  }) => {
    const started = await startChat(page)
    await page.locator(SIDEBAR).getByRole('link', { name: 'Cy' }).click()
    await expectListedAfter(page, started)
  })
})
