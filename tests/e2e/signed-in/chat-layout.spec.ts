import type { Page } from '@playwright/test'
import { test, expect } from '../support/signed-in'
import { axeViolations } from '../support/axe'
import { CHAT_FIXTURE_ID, CHAT_FIXTURE_TITLE, seedChatFixtures } from '../support/database'
import { SIGNED_IN_ENABLED } from '../support/e2e-config'

// company-ops#31 track 1b, area 9: the /chat/[id] header keeps the title on a
// phone, the composer is a 44px row that grows, and the schedule column only
// exists once Cy has shown a week.
const PHONE_VIEWPORT = { width: 375, height: 812 }
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const CHAT_PATH = `/chat/${CHAT_FIXTURE_ID}`
const MIN_TAP_TARGET_PX = 44
const COMPOSER_PX = 44
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const THEMES = ['light', 'dark'] as const
// The schedule column should open near its 40% default, never as a sliver.
/** With no schedule column the chat spans the full main width; 60% is a loose floor that a column squeezing it to 40% or less would miss. */
const MIN_CHAT_SHARE_WITHOUT_SCHEDULE = 0.6
const MIN_SCHEDULE_SHARE = 0.3
const MAX_SCHEDULE_SHARE = 0.5
const DAY_MS = 24 * 60 * 60 * 1000

test.beforeAll(async () => {
  if (SIGNED_IN_ENABLED) await seedChatFixtures()
})

const composer = (page: Page): ReturnType<Page['getByRole']> =>
  page.getByRole('textbox', { name: 'Message Cy' })

async function openChat(page: Page, theme: (typeof THEMES)[number] = 'dark'): Promise<void> {
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto(CHAT_PATH)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(CHAT_FIXTURE_TITLE)
  await expect(composer(page)).toBeVisible()
}

/** Answers the next /api/chat call with Cy showing a week (a UI-message stream). */
async function fakeWeekCalendarReply(page: Page): Promise<void> {
  const start = new Date(Date.now() + DAY_MS)
  const toolCallId = 'call-week'
  const weekStart = start.toISOString().slice(0, 10)
  const chunks = [
    { type: 'start' },
    { type: 'tool-input-available', toolCallId, toolName: 'showWeekCalendar', input: {} },
    {
      type: 'tool-output-available',
      toolCallId,
      output: {
        weekStart,
        events: [
          {
            id: 'e1',
            title: 'Fake focus block',
            start: `${weekStart}T10:00:00.000Z`,
            end: `${weekStart}T11:00:00.000Z`,
            type: 'calendar',
          },
        ],
      },
    },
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

test.describe('phone', () => {
  test.use({ viewport: PHONE_VIEWPORT })

  test('the title is not truncated, the picker lives in a 44px menu', async ({ page }) => {
    await openChat(page)
    const title = page.getByRole('heading', { level: 1 })
    await expect
      .poll(() => title.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(0)
    await expect(page.getByRole('combobox', { name: 'Model' })).toBeHidden()
    const menu = page.getByRole('button', { name: 'Chat options' })
    const box = await menu.boundingBox()
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(MIN_TAP_TARGET_PX)
  })

  test('the composer is one 44px row and grows with its text', async ({ page }) => {
    await openChat(page)
    const box = composer(page)
    await expect
      .poll(async () => (await box.boundingBox())?.height ?? 0)
      .toBeGreaterThanOrEqual(COMPOSER_PX)
    const before = (await box.boundingBox())?.height ?? 0
    expect(before).toBeLessThan(COMPOSER_PX + 2)
    await box.fill(Array.from({ length: 4 }, (_, i) => `line ${i}`).join('\n'))
    await expect.poll(async () => (await box.boundingBox())?.height ?? 0).toBeGreaterThan(before)
  })

  for (const theme of THEMES) {
    test(`/chat/[id] has no axe violations at 375px in the ${theme} theme`, async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openChat(page, theme)
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})

test.describe('desktop', () => {
  test.use({ viewport: DESKTOP_VIEWPORT })

  test('no empty schedule preview: the chat has the full width', async ({ page }) => {
    await openChat(page)
    await expect(page.getByText('Schedule preview')).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: 'Model' })).toBeVisible()
    const main = (await page.locator('main').boundingBox())?.width ?? 0
    const chat = (await composer(page).boundingBox())?.width ?? 0
    expect(chat).toBeGreaterThan(main * MIN_CHAT_SHARE_WITHOUT_SCHEDULE)
  })

  test('the schedule column opens near 40% once Cy shows a week', async ({ page }) => {
    await fakeWeekCalendarReply(page)
    await openChat(page)
    await composer(page).fill('Show me my week')
    await composer(page).press('Enter')
    const calendar = page.locator('[data-panel][id="schedule-panel"]')
    await expect(calendar).toBeVisible()
    const main = (await page.locator('main').boundingBox())?.width ?? 0
    const share = ((await calendar.boundingBox())?.width ?? 0) / main
    expect(share).toBeGreaterThan(MIN_SCHEDULE_SHARE)
    expect(share).toBeLessThan(MAX_SCHEDULE_SHARE)
  })

  for (const theme of THEMES) {
    test(`/chat/[id] has no axe violations at 1280px in the ${theme} theme`, async ({ page }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await openChat(page, theme)
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
})
