import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { settle } from '../support/settle'
import {
  CHAT_FIXTURE_ID,
  CHAT_FIXTURE_TITLE,
  recordChatExchange,
  seedChatFixtures,
} from '../support/database'
import { E2E_TIMEZONE, SIGNED_IN_ENABLED } from '../support/e2e-config'

// Owner ruling: "cy nav should send to reflections not to chat". The Chat tab
// (tab bar and sidebar) always lands on /reflections, the conversation list
// (the day check-in has its own page since #804), whatever conversations exist and wherever it is
// tapped from, and it reads as current there and in every chat. It never opens
// a conversation by itself (the earlier owner bug: the tab resumed the most
// recent one). Reflections is the one home for Cy: the bare /chat index
// redirects there, a row opens its own /chat/<id>, and "New conversation"
// opens the user's unused chat (or a new one) at its own /chat/<id>, so a
// reload keeps it and repeated taps add no rows (#251).
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const TAB_BAR = 'nav[aria-label="Main"]'
const SIDEBAR = 'aside[aria-label="Main sidebar"]'
const CHAT_PAGE = /\/chat\/([0-9a-f-]{36})$/
const REFLECTIONS_PAGE = /\/reflections$/
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const THEMES = ['light', 'dark'] as const
// Axe reads colours mid-fade until the page's reveal settles.
const SETTLE_TIMEOUT_MS = 10_000
const CY_REPLY = 'Happy to help with that.'

// One worker, in order: every test here is the same user, whose one unused
// chat "New conversation" reopens, so parallel tests would share it.
test.describe.configure({ mode: 'default' })

// Dates on the page follow the viewer's zone: pin it to the seed's.
test.use({ timezoneId: E2E_TIMEZONE })

test.beforeAll(async () => {
  // A conversation exists, so an auto-resume would have somewhere to go.
  if (SIGNED_IN_ENABLED) await seedChatFixtures()
})

const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message Cy' })

/**
 * Reflections: the conversation list holding `listed`, no day check-in (its
 * own page since #804), and no chat on screen, new or resumed.
 */
async function expectReflections(page: Page, listed: string = CHAT_FIXTURE_TITLE): Promise<void> {
  await expect(page).toHaveURL(REFLECTIONS_PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Reflections')
  await expect(page.getByRole('main').getByRole('link', { name: listed })).toBeVisible()
  await expect(page.getByRole('heading', { level: 2, name: /^Today · / })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Your days' })).toHaveCount(0)
  // No chat is open, new or resumed (the table's Preview column may quote a message).
  await expect(composer(page)).toHaveCount(0)
}

/** The id in a conversation page's URL. */
function conversationIdOf(page: Page): string {
  const id = CHAT_PAGE.exec(page.url())?.[1]
  if (id === undefined) throw new Error(`not a conversation page: ${page.url()}`)
  return id
}

/** A new chat at its own address: empty, no list of its own, no past conversation open. */
async function expectNewChat(page: Page): Promise<void> {
  await expect(page).toHaveURL(CHAT_PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New chat')
  await expect(composer(page)).toBeVisible()
  await expect(composer(page)).toHaveValue('')
  // #801: the conversation list beside the chat leads with this new chat, current.
  await expect(
    page.locator('nav[aria-label="Conversations"] a[aria-current="page"]').first(),
  ).toHaveText('New chat')
  // The fixture's history is not on screen: nothing was resumed.
  await expect(page.getByText('Can you look at my week?')).toHaveCount(0)
  await expect(page.getByText(CY_REPLY)).toHaveCount(0)
}

/**
 * "New conversation" on Reflections: the one in-app way to a new chat.
 * Returns the id of the conversation it opened.
 */
async function openNewChat(page: Page): Promise<string> {
  await page.goto('/reflections')
  const button = page.getByRole('main').getByRole('button', { name: 'New conversation' })
  await expect(async () => {
    // A press that beats hydration is dropped; a repeated one opens the same chat.
    if (!CHAT_PAGE.test(page.url())) await button.click({ timeout: 1_000 })
    await expect(page).toHaveURL(CHAT_PAGE, { timeout: 2_000 })
  }).toPass()
  await expectNewChat(page)
  return conversationIdOf(page)
}

interface ChatRequestBody {
  readonly conversationId: string
}

/**
 * Answers every /api/chat call with one short text reply (a UI-message
 * stream), after storing the exchange as the real route would have.
 */
async function fakeTextReply(page: Page, message: string): Promise<void> {
  const chunks = [
    { type: 'start' },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: CY_REPLY },
    { type: 'text-end', id: 't1' },
    { type: 'finish' },
  ]
  await page.route('**/api/chat', async (route) => {
    const { conversationId } = route.request().postDataJSON() as ChatRequestBody
    await recordChatExchange(conversationId, message, CY_REPLY)
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'x-vercel-ai-ui-message-stream': 'v1' },
      body: [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), 'data: [DONE]\n\n'].join(''),
    })
  })
}

interface StartedChat {
  readonly id: string
  /** The first message, which titles the chat; unique per call. */
  readonly title: string
}

/** Starts a new chat from Reflections and waits for its first exchange to title it. */
async function startChat(page: Page): Promise<StartedChat> {
  const message = `Chat tab probe ${Date.now()}`
  await fakeTextReply(page, message)
  const id = await openNewChat(page)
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
  // The first send leaves the address alone: it was the chat's own from the start.
  expect(conversationIdOf(page)).toBe(id)
  return { id, title: message }
}

/**
 * After the Chat tab: the started chat is closed (`expectReflections` finds no
 * composer; the Preview column may quote its reply) and listed on Reflections.
 */
async function expectListedAfter(page: Page, started: string): Promise<void> {
  await expectReflections(page)
  // No reload: the action that saves the title after the reply revalidates
  // this list, so the row drops "Untitled" on its own (#251).
  await expect(page.getByRole('main').getByRole('link', { name: started })).toBeVisible()
}

async function shot(page: Page, name: string): Promise<void> {
  if (SCREENSHOT_DIR === undefined) return
  await settle(page)
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png`, caret: 'initial' })
}

test.describe('phone', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('the Chat tab lands on Reflections, not a chat or the latest conversation', async ({
    page,
  }) => {
    await page.goto('/calendar')
    const tabs = page.locator(TAB_BAR).getByRole('link')
    const chatTab = page.locator(TAB_BAR).getByRole('link', { name: 'Chat' })
    await chatTab.click()
    await expectReflections(page)
    await expect(chatTab).toHaveAttribute('aria-current', 'page')
    await expect(tabs.and(page.locator('[aria-current]'))).toHaveCount(1)
    await shot(page, 'cy-tab-375')
  })

  test('the bare /chat index redirects to Reflections', async ({ page }) => {
    await page.goto('/chat')
    await expectReflections(page)
  })

  test('New conversation opens a new chat that keeps the Chat tab lit and resumes nothing', async ({
    page,
  }) => {
    await openNewChat(page)
    const tabs = page.locator(TAB_BAR).getByRole('link')
    await expect(tabs.and(page.locator('[aria-current]'))).toHaveText(['Chat'])
  })

  test('from inside a conversation the Chat tab is lit and goes to Reflections', async ({
    page,
  }) => {
    await page.goto('/reflections')
    await page.getByRole('main').getByRole('link', { name: CHAT_FIXTURE_TITLE }).click()
    await expect(page).toHaveURL(new RegExp(`/chat/${CHAT_FIXTURE_ID}$`))
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(CHAT_FIXTURE_TITLE)
    const chatTab = page.locator(TAB_BAR).getByRole('link', { name: 'Chat' })
    await expect(chatTab).toHaveAttribute('aria-current', 'page')
    await chatTab.click()
    await expectReflections(page)
  })

  test('after a new chat starts, the Chat tab leaves it for Reflections', async ({ page }) => {
    const started = await startChat(page)
    await page.locator(TAB_BAR).getByRole('link', { name: 'Chat' }).click()
    await expectListedAfter(page, started.title)
  })

  test('a reload keeps the chat just started: same address, its messages on screen', async ({
    page,
  }) => {
    const started = await startChat(page)
    await page.reload()
    expect(conversationIdOf(page)).toBe(started.id)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(started.title)
    await expect(page.getByRole('main').getByText(started.title).last()).toBeVisible()
    await expect(page.getByText(CY_REPLY)).toBeVisible()
  })

  test('Back and Forward keep the chat just started: same address, its messages on screen', async ({
    page,
  }) => {
    const started = await startChat(page)
    await page.locator(TAB_BAR).getByRole('link', { name: 'Chat' }).click()
    await expectListedAfter(page, started.title)

    const expectChatOnScreen = async (): Promise<void> => {
      await expect(page).toHaveURL(CHAT_PAGE)
      expect(conversationIdOf(page)).toBe(started.id)
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(started.title)
      await expect(page.getByRole('main').getByText(started.title).last()).toBeVisible()
      await expect(page.getByText(CY_REPLY)).toBeVisible()
    }

    await page.goBack()
    await expectChatOnScreen()
    await page.goForward()
    await expectReflections(page)
    await page.goBack()
    await expectChatOnScreen()
  })

  test('New conversation after a send opens a different, empty chat', async ({ page }) => {
    const started = await startChat(page)
    const next = await openNewChat(page)
    expect(next).not.toBe(started.id)
    // Its messages are gone; its row stays in the conversation list, a closed sheet here.
    await expect(page.getByText(started.title).filter({ visible: true })).toHaveCount(0)
  })

  test('New conversation twice with nothing sent opens the same chat and lists no empty row', async ({
    page,
  }) => {
    const first = await openNewChat(page)
    const second = await openNewChat(page)
    expect(second).toBe(first)
    await page.goto('/reflections')
    await expectReflections(page)
    // The fixture's row is there (`expectReflections`); the unused chat's is not.
    await expect(page.getByRole('main').locator(`a[href="/chat/${first}"]`)).toHaveCount(0)
  })

  for (const theme of THEMES) {
    test(`the new chat page has no axe violations (${theme})`, async ({ page }) => {
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await openNewChat(page)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})

test.describe('desktop', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('the sidebar Chat link lands on Reflections too', async ({ page }) => {
    await page.goto('/calendar')
    await page.locator(SIDEBAR).getByRole('link', { name: 'Chat' }).click()
    await expectReflections(page)
  })

  test('after a new chat starts, the sidebar Chat link leaves it for Reflections', async ({
    page,
  }) => {
    const started = await startChat(page)
    await page.locator(SIDEBAR).getByRole('link', { name: 'Chat' }).click()
    await expectListedAfter(page, started.title)
  })
})
