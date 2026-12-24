import type { Locator, Page } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { fakeToolReply } from '../support/cy-stream'
import {
  createSession,
  deleteSession,
  deleteUser,
  grantCredits,
  seedGoalsUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// The Cy popup with nothing in it yet: starter prompts that fill the composer
// and never send, 44px tap areas that do not overlap, and contrast on its
// raised fills. `/api/chat` is answered here, so no model runs. Each test signs
// in as its OWN fresh user, who has no conversation.
const test = base.extend<{ readonly owner: void }>({
  timezoneId: E2E_TIMEZONE,
  owner: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedGoalsUser()
      // An empty balance swaps the composer for a top-up card.
      await grantCredits(user.id)
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use()
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

const VIEWPORTS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'desktop', width: 1280, height: 800 },
] as const
const THEMES = ['light', 'dark'] as const
const STARTERS = ['Plan my week', 'Find time for a workout', "What's on tomorrow?"] as const
const HEADER_CONTROLS = ['Chat options', 'Expand to full chat', 'Close panel'] as const
const PROPOSED_TITLE = 'Lunch swim'
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
// How long one `open-chat` dispatch gets to open the panel before it is resent.
const OPEN_ATTEMPT_MS = 1_000
const TAP_PX = 44
// Just inside a 44px area centred on the control: 22px out is its very edge.
const PROBE_PX = TAP_PX / 2 - 1

async function openPopup(
  page: Page,
  { width, height }: { readonly width: number; readonly height: number },
  theme: (typeof THEMES)[number] = 'dark',
): Promise<Locator> {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await page.setViewportSize({ width, height })
  await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
  await page.goto('/events')
  await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
  const panel = page.getByRole('dialog', { name: 'Cy assistant' })
  // An event sent before hydration has no listener yet: resend until it opens.
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('open-chat')))
    await expect(panel).toBeVisible({ timeout: OPEN_ATTEMPT_MS })
  }).toPass()
  await expect(panel.getByRole('textbox', { name: 'Message Cy' })).toBeVisible()
  return panel
}

/** Whether the control takes the pointer at all eight edges and corners of a centred 44px box. */
async function ownsTapArea(control: Locator): Promise<boolean> {
  return control.evaluate((element, probe) => {
    const box = element.getBoundingClientRect()
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
    const steps = [-probe, 0, probe]
    return steps.every((dx) =>
      steps.every((dy) => element.contains(document.elementFromPoint(x + dx, y + dy))),
    )
  }, PROBE_PX)
}

async function sidewaysOverflow(page: Page): Promise<number> {
  return page
    .getByTestId('chat-popup-panel')
    .evaluate((panel) =>
      Math.max(
        ...[panel, ...panel.querySelectorAll('[data-testid="chat-scroll"]')].map(
          (el) => el.scrollWidth - el.clientWidth,
        ),
      ),
    )
}

for (const viewport of VIEWPORTS) {
  test(`a starter prompt fills the composer on a ${viewport.name} and sends nothing`, async ({
    page,
  }) => {
    const chatPosts: string[] = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/chat') chatPosts.push(request.url())
    })
    const panel = await openPopup(page, viewport)
    const composer = panel.getByRole('textbox', { name: 'Message Cy' })
    const log = panel.getByTestId('chat-scroll')
    for (const name of STARTERS) {
      const box = await panel.getByRole('button', { name, exact: true }).boundingBox()
      expect(box?.height, `${name} is 44px tall`).toBeGreaterThanOrEqual(TAP_PX)
    }
    expect(
      await log.evaluate((el) => el.scrollHeight - el.clientHeight),
      'the empty chat needs no scrolling',
    ).toBeLessThanOrEqual(0)
    expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0)

    await panel.getByRole('button', { name: STARTERS[1], exact: true }).click()
    await expect(composer).toHaveValue(STARTERS[1])
    await expect(composer).toBeFocused()
    // The caret waits after the prompt, so the person can go on from it.
    await page.keyboard.type(' on Friday')
    await expect(composer).toHaveValue(`${STARTERS[1]} on Friday`)
    await expect(panel.getByRole('button', { name: STARTERS[0], exact: true })).toHaveCount(0)
    await expect(panel.getByTestId('chat-popup-title')).toHaveText('Untitled')
    expect(chatPosts).toEqual([])
  })

  test(`the popup's small controls have 44px tap areas that do not overlap on a ${viewport.name}`, async ({
    page,
  }) => {
    const panel = await openPopup(page, viewport)
    const names = viewport.name === 'phone' ? HEADER_CONTROLS : ['New chat', ...HEADER_CONTROLS]
    for (const name of names) {
      const control = panel.getByRole('button', { name, exact: true })
      expect(await ownsTapArea(control), `${name} owns its 44px`).toBe(true)
    }

    await fakeToolReply(page, 'proposeEvent', {
      title: PROPOSED_TITLE,
      date: new Date().toISOString().slice(0, 10),
      start: '12:00',
      end: '13:00',
    })
    const composer = panel.getByRole('textbox', { name: 'Message Cy' })
    await composer.fill('Find me a slot for a swim')
    await composer.press('Enter')
    for (const name of [`Confirm: ${PROPOSED_TITLE}`, `Deny: ${PROPOSED_TITLE}`]) {
      const control = panel.getByRole('button', { name })
      await expect(control).toBeInViewport({ ratio: 1 })
      await expect(async () => expect(await ownsTapArea(control)).toBe(true)).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    }
    expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0)
  })

  for (const theme of THEMES) {
    test(`the popup has no axe violations, empty or with a proposal, on a ${viewport.name} in the ${theme} theme`, async ({
      page,
    }) => {
      const panel = await openPopup(page, viewport, theme)
      await expect(panel.getByRole('button', { name: STARTERS[0], exact: true })).toBeVisible()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })

      await fakeToolReply(
        page,
        'proposeEvent',
        {
          title: PROPOSED_TITLE,
          date: new Date().toISOString().slice(0, 10),
          start: '12:00',
          end: '13:00',
        },
        'How about a swim over lunch?',
      )
      const composer = panel.getByRole('textbox', { name: 'Message Cy' })
      await composer.fill('Find me a slot for a swim')
      await composer.press('Enter')
      await expect(panel.getByRole('button', { name: `Confirm: ${PROPOSED_TITLE}` })).toBeVisible()
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
    })
  }
}
