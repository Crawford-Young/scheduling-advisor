import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { CHAT_FIXTURE_ID, CHAT_FIXTURE_TITLE, seedChatFixtures } from '../support/database'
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

test.beforeAll(async () => {
  // A conversation exists, so an auto-resume would have somewhere to go.
  if (SIGNED_IN_ENABLED) await seedChatFixtures()
})

const recentList = (page: Page): Locator =>
  page.getByRole('navigation', { name: 'Recent conversations' })

/** The general page: a new chat, the list under it, and no past conversation open. */
async function expectGeneralPage(page: Page): Promise<void> {
  await expect(page).toHaveURL(GENERAL_PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New chat')
  await expect(recentList(page).getByRole('link', { name: CHAT_FIXTURE_TITLE })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Message Cy' })).toBeVisible()
  // The fixture's history is not on screen: nothing was resumed.
  await expect(page.getByText('Can you look at my week?')).toHaveCount(0)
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
})
