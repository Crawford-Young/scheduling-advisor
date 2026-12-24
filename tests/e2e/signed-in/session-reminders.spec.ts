import type { Locator, Page, Response } from '@playwright/test'
import { test as base, expect } from '../support/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import { coveredBy } from '../support/fab-overlap'
import {
  REMINDER_EVENT_TITLE,
  REMINDER_SECOND_TITLE,
  createSession,
  deleteSession,
  deleteUser,
  seedLongConversation,
  seedReminderUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

interface ReminderUser {
  readonly id: string
  readonly eventId: string
}

// cybond-specs#5 phase A: the in-app session reminder in the app shell. Each
// test signs in as its OWN fresh user (seedReminderUser: Reminders on, two
// events starting in 5 and 8 minutes with a 10-minute lead), so the reminder never
// shows on the shared seeded user's pages. Time-sensitive: the zone is pinned.
const test = base.extend<{ readonly reminderUser: ReminderUser }>({
  timezoneId: E2E_TIMEZONE,
  reminderUser: [
    async ({ context, baseURL }, use, testInfo) => {
      testInfo.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
      const user = await seedReminderUser()
      const token = await createSession(user.id)
      await context.addCookies([
        { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
      ])
      await context.addInitScript(([key]) => window.localStorage.setItem(key, 'off'), [
        INTRO_STORAGE_KEY,
      ] as const)
      await use(user)
      await deleteSession(token)
      await deleteUser(user.id)
    },
    { auto: true },
  ],
})

test.use({ deviceScaleFactor: 2 })

const VIEWPORTS = [
  { name: 'phone', width: 375, height: 812 },
  { name: 'desktop', width: 1280, height: 800 },
] as const
const THEMES = ['light', 'dark'] as const
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const FIRST_FETCH_TIMEOUT_MS = 30_000
const DISMISS_NAME = `Dismiss reminder: ${REMINDER_EVENT_TITLE}`
const OPEN_NAME = `Open session: ${REMINDER_EVENT_TITLE}`
const MIN_TARGET_PX = 44
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR
const CARD = 'section[aria-label="Session reminders"]'
// What the card must never cover: the top bar, the quote line, the calendar's
// view-header row (the row holding its Previous step), the phone tab bar, the
// Cy fab and the session page's action bar.
const CHROME = [
  'header',
  '[data-quote-line]',
  'main div:has(> div > button[aria-label^="Previous "])',
  'nav[aria-label="Main"]',
  '[data-testid="chat-fab-wrapper"]',
  '[role="group"][aria-label="Session actions"]',
] as const

/** The app shell's due reminders read: a plain GET, off the server-action queue (#822). */
function isDueRead(response: Response): boolean {
  return new URL(response.url()).pathname === '/api/reminders/due'
}

for (const theme of THEMES) {
  for (const viewport of VIEWPORTS) {
    test(`a due reminder shows, passes axe and dismisses for good (${viewport.name}, ${theme})`, async ({
      page,
    }) => {
      test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.addInitScript((value) => window.localStorage.setItem('theme', value), theme)
      await page.goto('/calendar')
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))

      const reminders = page.getByRole('region', { name: 'Session reminders' })
      // The first due read may wait on a cold dev compile of its route.
      await expect(reminders.getByText(REMINDER_EVENT_TITLE)).toBeVisible({
        timeout: FIRST_FETCH_TIMEOUT_MS,
      })
      await expect(reminders.locator('xpath=..')).toHaveAttribute('aria-live', 'polite')
      const dismiss = reminders.getByRole('button', { name: DISMISS_NAME })
      const box = await dismiss.boundingBox()
      expect(box?.width).toBeGreaterThanOrEqual(MIN_TARGET_PX)
      expect(box?.height).toBeGreaterThanOrEqual(MIN_TARGET_PX)
      await expect(async () => expect(await axeViolations(page)).toEqual([])).toPass({
        timeout: SETTLE_TIMEOUT_MS,
      })
      if (SCREENSHOT_DIR) {
        await page.waitForLoadState('networkidle')
        await page.screenshot({
          path: `${SCREENSHOT_DIR}/reminder-${viewport.width}-${theme}.png`,
          caret: 'initial',
        })
      }

      // One card at a time: the earliest, with the other counted.
      await expect(reminders.getByText(REMINDER_SECOND_TITLE)).toBeHidden()
      await expect(reminders.getByText('+1 more')).toBeVisible()

      // Retried: a click before hydration does nothing. Dismiss moves on to
      // the next card and hands it focus.
      await expect(async () => {
        await dismiss.click()
        await expect(reminders.getByText(REMINDER_EVENT_TITLE)).toBeHidden({ timeout: 1_000 })
      }).toPass()
      const next = reminders.getByRole('button', {
        name: `Dismiss reminder: ${REMINDER_SECOND_TITLE}`,
      })
      await expect(next).toBeFocused()
      await expect(reminders.getByText('+1 more')).toBeHidden()
      await next.click()
      await expect(reminders).toBeHidden()
      await expect(page.locator('main')).toBeFocused()

      // Remembered on this device: after a reload, wait for the due read's
      // answer (still naming both events: dismissals never reach the server),
      // let React render it, then nothing shows.
      const answered = page.waitForResponse(
        async (response) =>
          isDueRead(response) && (await response.text()).includes(REMINDER_SECOND_TITLE),
      )
      await page.reload()
      await answered
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      )
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await expect(page.getByRole('region', { name: 'Session reminders' })).toHaveCount(0)
    })
  }
}

const today = (): string => new Date().toISOString().slice(0, 10)
const calendarRoute = (): string => `/calendar?view=week&date=${today()}`
const sessionRoute = (user: ReminderUser): string => `/sessions/${user.eventId}`
const CLEARANCE_CASES = [
  { viewport: VIEWPORTS[0], name: 'calendar', route: calendarRoute },
  { viewport: VIEWPORTS[0], name: 'session', route: sessionRoute },
  { viewport: VIEWPORTS[1], name: 'calendar', route: calendarRoute },
  { viewport: VIEWPORTS[1], name: 'session', route: sessionRoute },
] as const

for (const { viewport, name, route } of CLEARANCE_CASES) {
  test(`the card covers no page chrome (${viewport.name}, ${name})`, async ({
    page,
    reminderUser,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await page.goto(await route(reminderUser))
    await expect(page.locator(CARD).getByText(REMINDER_EVENT_TITLE)).toBeVisible({
      timeout: FIRST_FETCH_TIMEOUT_MS,
    })
    // Measured once the route's reveal and the page's own bars have settled.
    await expect(async () => expect(await coveredBy(page, CARD, CHROME)).toEqual([])).toPass({
      timeout: SETTLE_TIMEOUT_MS,
    })
    if (SCREENSHOT_DIR) {
      await page.waitForLoadState('networkidle')
      await page.screenshot({
        path: `${SCREENSHOT_DIR}/clearance-${viewport.width}-${name}.png`,
        caret: 'initial',
      })
    }
  })
}

// The chat layout marks data-no-fab: its composer or token prompt fills the
// strip the card docks in, so the card hides there and is back on the next page.
for (const viewport of VIEWPORTS) {
  test(`no card on a conversation, and back on the calendar (${viewport.name})`, async ({
    page,
    reminderUser,
  }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    const conversationId = await seedLongConversation(reminderUser.id)
    const answered = page.waitForResponse(
      async (response) =>
        isDueRead(response) && (await response.text()).includes(REMINDER_EVENT_TITLE),
      { timeout: FIRST_FETCH_TIMEOUT_MS },
    )
    await page.goto(`/chat/${conversationId}`)
    await answered
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    )
    // Rendered (the due read answered) but not shown.
    await expect(page.locator(CARD)).toHaveCount(1)
    await expect(page.locator(CARD)).toBeHidden()

    // By keyboard: at 375 the dev server's Next indicator sits over the
    // Calendar tab and takes the pointer.
    await page
      .getByRole('link', { name: 'Calendar', exact: true })
      .filter({ visible: true })
      .focus()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/calendar/)
    await expect(page.locator(CARD).getByText(REMINDER_EVENT_TITLE)).toBeVisible({
      timeout: FIRST_FETCH_TIMEOUT_MS,
    })
  })
}

test('opening a reminder goes to its session and hides it', async ({ page, reminderUser }) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  await page.goto('/events')
  const reminders = page.getByRole('region', { name: 'Session reminders' })
  const open = reminders.getByRole('link', { name: OPEN_NAME })
  await expect(open).toHaveAttribute('href', `/sessions/${reminderUser.eventId}`)
  await expect(async () => {
    await open.click()
    await expect(page).toHaveURL(new RegExp(`/sessions/${reminderUser.eventId}$`), {
      timeout: 2_000,
    })
  }).toPass()
  await expect(reminders.getByText(REMINDER_EVENT_TITLE)).toBeHidden()
})

const TOAST = '[data-sonner-toast]'
// The 0.5rem between the card and a toast, less a pixel of layout rounding.
const MIN_TOAST_GAP_PX = 7

interface Edges {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

function readEdges(locator: Locator): Promise<Edges[]> {
  return locator.evaluateAll((elements) =>
    elements.map((element) => {
      const box = element.getBoundingClientRect()
      return {
        left: Math.round(box.left),
        top: Math.round(box.top),
        right: Math.round(box.right),
        bottom: Math.round(box.bottom),
      }
    }),
  )
}

/** The toasts' boxes once two reads a transition apart agree (they slide in and fan out). */
async function restingToasts(page: Page): Promise<Edges[]> {
  let previous = ''
  let toasts: Edges[] = []
  await expect(async () => {
    const before = previous
    toasts = await readEdges(page.locator(TOAST))
    previous = JSON.stringify(toasts)
    expect(previous).toBe(before)
  }).toPass({ intervals: [500], timeout: SETTLE_TIMEOUT_MS })
  return toasts
}

/**
 * Sonner stops its 4 s toast timers while the document is hidden, so a page that
 * reports itself hidden keeps every toast up however slow the run is.
 */
async function holdToasts(page: Page): Promise<void> {
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
}

const show = (box: Edges): string => `[${box.left},${box.top},${box.right},${box.bottom}]`

/** Soft, so one run reports every moment a toast meets the card, with both boxes. */
async function expectToastsClearOfCard(page: Page, count: number, when: string): Promise<void> {
  const toasts = await restingToasts(page)
  const [card] = await readEdges(page.locator(CARD))
  expect(toasts, `${when}: toasts on screen`).toHaveLength(count)
  if (!card) throw new Error(`${when}: no reminder card`)
  const overlaps = toasts
    .filter(
      (toast) =>
        toast.left < card.right &&
        toast.right > card.left &&
        toast.top < card.bottom &&
        toast.bottom > card.top,
    )
    .map((toast) => `toast ${show(toast)} over card ${show(card)}`)
  expect.soft(overlaps, `${when}: overlapping boxes`).toEqual([])
  const lowest = Math.max(...toasts.map((toast) => toast.bottom))
  expect
    .soft(
      card.top - lowest,
      `${when}: gap under the toasts (card ${show(card)}, toasts ${toasts.map(show).join(' ')})`,
    )
    .toBeGreaterThanOrEqual(MIN_TOAST_GAP_PX)
}

// Saving Settings is a toast on demand, on a page that also has a sticky action
// bar (up while there are unsaved changes) lifting the card. 700px is past
// Sonner's 600px phone switch but still under the card's md dock.
for (const viewport of [VIEWPORTS[1], { name: 'narrow window', width: 700, height: 800 }]) {
  test(`toasts rise above the reminder card (${viewport.name})`, async ({ page }) => {
    test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
    await page.setViewportSize({ width: viewport.width, height: viewport.height })
    await page.goto('/settings')
    await expect(page.locator(CARD).getByText(REMINDER_EVENT_TITLE)).toBeVisible({
      timeout: FIRST_FETCH_TIMEOUT_MS,
    })
    const bio = page.getByLabel('Bio')
    const save = page.getByRole('group', { name: 'Unsaved changes' }).getByRole('button', {
      name: 'Save',
    })
    const edit = async (text: string): Promise<void> => {
      // Retried: a fill before hydration is overwritten by the client render.
      await expect(async () => {
        await bio.fill(text)
        await expect(save).toBeEnabled({ timeout: 1_000 })
      }).toPass()
    }
    const saved = page.locator(TOAST).filter({ hasText: 'Settings saved.' })

    await holdToasts(page)
    await edit('First edit')
    await save.click()
    await expect(saved).toHaveCount(1)
    await expect(save).toBeHidden()
    await expectToastsClearOfCard(page, 1, 'one toast')

    // The second toast stacks on the first; the pointer over them fans them out.
    await edit('Second edit')
    await save.click()
    await expect(saved).toHaveCount(2)
    await expect(save).toBeHidden()
    // Sonner lists the newest first: it is the front one, so it takes the pointer.
    await saved.first().hover()
    await expect(page.locator(`${TOAST}[data-expanded="true"]`)).toHaveCount(2)
    await expectToastsClearOfCard(page, 2, 'two toasts, expanded')
  })
}
