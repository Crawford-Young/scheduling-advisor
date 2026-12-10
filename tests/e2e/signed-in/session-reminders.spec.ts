import { test as base, expect } from '@playwright/test'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { axeViolations } from '../support/axe'
import {
  REMINDER_EVENT_TITLE,
  createSession,
  deleteSession,
  deleteUser,
  seedReminderUser,
} from '../support/database'
import {
  E2E_TIMEZONE,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from '../support/e2e-config'

// cybond-specs#5 phase A: the in-app session reminder in the app shell. Each
// test signs in as its OWN fresh user (seedReminderUser: Reminders on, one
// event starting in 5 minutes with a 10-minute lead), so the reminder never
// shows on the shared seeded user's pages. Time-sensitive: the zone is pinned.
const test = base.extend<{ readonly reminderUser: { readonly eventId: string } }>({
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
const DISMISS_NAME = `Dismiss reminder: ${REMINDER_EVENT_TITLE}`
const OPEN_NAME = `Open session: ${REMINDER_EVENT_TITLE}`
const MIN_TARGET_PX = 44
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR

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
      await expect(reminders.getByText(REMINDER_EVENT_TITLE)).toBeVisible()
      await expect(reminders).toHaveAttribute('aria-live', 'polite')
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

      // Retried: a click before hydration does nothing.
      await expect(async () => {
        await dismiss.click()
        await expect(reminders.getByText(REMINDER_EVENT_TITLE)).toBeHidden({ timeout: 1_000 })
      }).toPass()

      // Remembered on this device: a reload and a focus refetch keep it hidden.
      await page.reload()
      await expect(page.locator('html')).toHaveClass(new RegExp(`\\b${theme}\\b`))
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await page.waitForLoadState('networkidle')
      await expect(reminders.getByText(REMINDER_EVENT_TITLE)).toBeHidden()
    })
  }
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
